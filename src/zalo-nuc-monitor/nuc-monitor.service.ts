import {
  BadRequestException, Body, Controller, Headers, HttpCode, Injectable,
  Logger, NotFoundException, OnModuleInit, Param, Post, UnauthorizedException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { DataSource } from 'typeorm';
import {
  applySignal, initialState, loginFailures, MONITOR_TIME_ZONE, nextDueMessage, REMINDER_MS,
  type LoginOutcome, type Signal,
} from './monitor-state';
import { NucMonitor } from './nuc-monitor.entity';

interface RegisteredNuc {
  department: string;
  tokenHash: Buffer;
  healthHost?: string;
}

const PROBE_INTERVAL_MS = 60_000;

@Injectable()
export class NucMonitorService implements OnModuleInit {
  private readonly logger = new Logger(NucMonitorService.name);
  private readonly machines = new Map<string, RegisteredNuc>();
  private telegramToken?: string;
  private telegramChat?: string;
  private ticking = false;
  private nextProbeAt = 0;

  onModuleInit() {
    if (process.env.ZALO_NUC_MONITOR_ENABLED !== 'true') return;
    try {
      this.configure();
    } catch {
      this.machines.clear();
      this.logger.error('Không bật được giám sát NUC: kiểm tra cấu hình danh sách máy và Telegram');
    }
  }

  private configure() {
    const configured: unknown = JSON.parse(process.env.ZALO_NUC_MACHINES || '{}');
    if (!configured || typeof configured !== 'object' || Array.isArray(configured)) {
      throw new Error('ZALO_NUC_MACHINES must be an object keyed by machine ID');
    }
    const ids = new Set<string>();
    for (const [id, machine] of Object.entries(configured)) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !machine ||
          typeof machine.department !== 'string' || !machine.department.trim() ||
          machine.department.length > 100 ||
          typeof machine.tokenSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(machine.tokenSha256)) {
        throw new Error('Invalid ZALO_NUC_MACHINES entry');
      }
      if (ids.has(id.toLowerCase())) throw new Error('Duplicate NUC ID (case-insensitive)');
      ids.add(id.toLowerCase());
      const healthHost: unknown = machine.healthHost;
      if (healthHost !== undefined && (
        typeof healthHost !== 'string' || isIP(healthHost) !== 4 || !healthHost.startsWith('192.168.117.')
      )) {
        throw new Error('NUC healthHost must be an IPv4 address on the NUC LAN');
      }
      this.machines.set(id, {
        department: machine.department.trim(),
        tokenHash: Buffer.from(machine.tokenSha256, 'hex'),
        healthHost,
      });
    }
    this.telegramToken = process.env.ZALO_NUC_TELEGRAM_BOT_TOKEN;
    this.telegramChat = process.env.ZALO_NUC_TELEGRAM_CHAT_ID;
    if (!this.machines.size) throw new Error('NUC monitor requires at least one machine');
    if (this.telegramToken || this.telegramChat) {
      if (!this.telegramToken || !/^\d+:[A-Za-z0-9_-]+$/.test(this.telegramToken) ||
          !this.telegramChat || !/^-?\d+$/.test(this.telegramChat)) {
        throw new Error('Telegram requires a bot token and a numeric chat ID');
      }
    } else {
      this.logger.log('Giám sát NUC chỉ ghi nhận trạng thái; chưa cấu hình gửi Telegram');
    }
  }

  constructor(private readonly dataSource: DataSource) {}

  async receive(id: string, authorization: string | undefined, body: unknown) {
    const machine = this.machines.get(id);
    if (!machine) throw new NotFoundException();
    const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
    if (!token || !timingSafeEqual(
      createHash('sha256').update(token).digest(),
      machine.tokenHash,
    )) throw new UnauthorizedException();
    const signal = this.parseSignal(body);
    if (machine.healthHost && signal.kind === 'heartbeat') {
      // Central polling is authoritative for availability. Legacy agents may
      // still report public IP without double-counting health checks.
      if (signal.ip !== undefined) await this.update(id, { kind: 'ip', ip: signal.ip });
      return;
    }
    await this.update(id, signal);
  }

  private parseSignal(body: unknown): Signal {
    if (!body || typeof body !== 'object') throw new BadRequestException();
    const data = body as Record<string, unknown>;
    if (data.kind === 'heartbeat' && typeof data.loginHealthy === 'boolean' &&
        (data.ip === undefined || data.ip === null ||
         (typeof data.ip === 'string' && data.ip.length <= 45 && isIP(data.ip)))) {
      return { kind: 'heartbeat', loginHealthy: data.loginHealthy, ip: data.ip };
    }
    if (data.kind === 'login' && typeof data.attemptAt === 'number' &&
        Number.isSafeInteger(data.attemptAt) &&
        Math.abs(Date.now() - data.attemptAt) < 15 * 60_000 &&
        typeof data.outcome === 'string' &&
        (data.outcome === 'success' || Object.hasOwn(loginFailures, data.outcome))) {
      return { kind: 'login', outcome: data.outcome as LoginOutcome, attemptAt: data.attemptAt };
    }
    throw new BadRequestException('Invalid NUC monitor signal');
  }

  private async update(id: string, signal: Signal, machine?: RegisteredNuc) {
    await this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(NucMonitor);
      await repository.createQueryBuilder().insert()
        .values({ id, state: initialState(Date.now()) }).orUpdate(['id'], ['id']).execute();
      const record = await repository.findOneOrFail({
        where: { id }, lock: { mode: 'pessimistic_write' },
      });
      const now = Date.now();
      applySignal(record.state, signal, now);
      if (machine) await this.deliver(id, machine, record.state, now);
      await repository.save(record);
    });
  }

  private async probeHealth(host: string): Promise<Signal> {
    try {
      const response = await fetch(`http://${host}:3000/health`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel();
      if (response.status === 200) return { kind: 'heartbeat', loginHealthy: true };
    } catch {
      // An unsuccessful LAN check must not refresh the last healthy time.
    }
    return { kind: 'tick' };
  }

  @Interval(5_000)
  async monitor() {
    if (this.ticking || !this.machines.size) return;
    this.ticking = true;
    const now = Date.now();
    const probeDue = now >= this.nextProbeAt;
    if (probeDue) this.nextProbeAt = now + PROBE_INTERVAL_MS;
    try {
      await Promise.all([...this.machines].map(async ([id, machine]) => {
        try {
          const signal = probeDue && machine.healthHost
            ? await this.probeHealth(machine.healthHost)
            : { kind: 'tick' } as const;
          await this.update(id, signal, machine);
        } catch {
          this.logger.error(`Không cập nhật được giám sát NUC ${id}`);
        }
      }));
    } finally {
      this.ticking = false;
    }
  }

  private async deliver(id: string, machine: RegisteredNuc, state: NucMonitor['state'], now: number) {
    if (!this.telegramToken || !this.telegramChat) return;
    const kind = nextDueMessage(state, now);
    if (!kind) return;
    const pending = state.pending[kind]!;
    const time = new Date(now).toLocaleString('vi-VN', { timeZone: MONITOR_TIME_ZONE });
    let retryDelay = 60_000;
    try {
      // Bounded I/O while holding this NUC's row lock prevents concurrent sends
      // and keeps recovery from racing with a stale queued alert.
      const response = await fetch(`https://api.telegram.org/bot${this.telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.telegramChat,
          text: `${machine.department} · ${id}\n${pending.text}\n${time}`,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(4_000),
      });
      const result = await response.json() as { ok?: boolean; parameters?: { retry_after?: number } };
      if (response.ok && result.ok) {
        delete state.pending[kind];
        if (kind === 'incident') state.nextReminderAt = now + REMINDER_MS;
        return;
      }
      const retryAfter = result.parameters?.retry_after;
      if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
        retryDelay = Math.max(retryDelay, retryAfter * 1_000);
      }
    } catch {
      // Neither the network error nor its URL should expose the bot token.
    }
    pending.dueAt = now + retryDelay;
    this.logger.warn(`Telegram chưa nhận được cảnh báo NUC ${id}; sẽ thử lại`);
  }
}

@Controller('internal/zalo-nuc-monitor')
export class NucMonitorController {
  constructor(private readonly monitor: NucMonitorService) {}

  @Post(':id/signals')
  @HttpCode(204)
  receive(
    @Param('id') id: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ) {
    return this.monitor.receive(id, authorization, body);
  }
}
