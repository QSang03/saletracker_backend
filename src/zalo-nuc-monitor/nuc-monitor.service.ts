import {
  BadRequestException, Body, Controller, Headers, HttpCode, Injectable,
  Logger, NotFoundException, OnModuleInit, Param, Post, UnauthorizedException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { WorkingDaysService } from '../customer-kpi/working-days.service';
import { DepartmentService } from '../departments/department.service';
import {
  applySignal, canCheckNuc, initialState, loginFailures, MONITOR_TIME_ZONE, nextDueMessage,
  parseWorkingHours, REMINDER_MS,
  type LoginOutcome, type Signal,
} from './monitor-state';
import { NucMonitor } from './nuc-monitor.entity';
import { groupDepartmentsByNuc, type RegisteredNuc } from './nuc-roster';

const PROBE_INTERVAL_MS = 5 * 60_000;
const PROBE_ATTEMPTS = 3;
const PROBE_RETRY_INTERVAL_MS = 3_000;
const ROSTER_RETRY_INTERVAL_MS = 60_000;
const ROSTER_REFRESH_INTERVAL_MS = 15 * 60_000;

@Injectable()
export class NucMonitorService implements OnModuleInit {
  private readonly logger = new Logger(NucMonitorService.name);
  private machines = new Map<string, RegisteredNuc>();
  private readonly signalTokenHashes = new Map<string, Buffer>();
  private enabled = false;
  private workingHours = parseWorkingHours();
  private telegramToken?: string;
  private telegramChat?: string;
  private ticking = false;
  private nextProbeAt = 0;
  private nextRosterRefreshAt = 0;

  onModuleInit() {
    if (process.env.ZALO_NUC_MONITOR_ENABLED !== 'true') return;
    try {
      this.workingHours = parseWorkingHours(
        process.env.ZALO_NUC_WORK_START,
        process.env.ZALO_NUC_WORK_END,
      );
      this.configureTelegram();
      this.configureLegacySignalTokens();
      this.enabled = true;
    } catch {
      this.logger.error('Không bật được giám sát NUC: kiểm tra ZALO_NUC_WORK_START/END và cấu hình Telegram');
    }
  }

  private configureTelegram() {
    this.telegramToken = process.env.ZALO_NUC_TELEGRAM_BOT_TOKEN;
    this.telegramChat = process.env.ZALO_NUC_TELEGRAM_CHAT_ID;
    if (this.telegramToken || this.telegramChat) {
      if (!this.telegramToken || !/^\d+:[A-Za-z0-9_-]+$/.test(this.telegramToken) ||
          !this.telegramChat || !/^-?\d+$/.test(this.telegramChat)) {
        throw new Error('Telegram requires a bot token and a numeric chat ID');
      }
    } else {
      this.logger.log('Giám sát NUC chỉ ghi nhận trạng thái; chưa cấu hình gửi Telegram');
    }
  }

  private configureLegacySignalTokens() {
    // Optional backward compatibility. This env var never selects poll targets.
    try {
      const configured: Record<string, { tokenSha256?: string }> =
        JSON.parse(process.env.ZALO_NUC_MACHINES || '{}');
      for (const [id, machine] of Object.entries(configured)) {
        const hash = machine?.tokenSha256;
        if (typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash)) {
          this.signalTokenHashes.set(id, Buffer.from(hash, 'hex'));
        }
      }
    } catch {
      this.logger.warn('Bỏ qua cấu hình khóa NUC cũ không hợp lệ; vẫn đọc danh sách NUC từ DB');
    }
  }

  constructor(
    private readonly dataSource: DataSource,
    private readonly departmentService: DepartmentService,
    private readonly workingDays: WorkingDaysService,
  ) {}

  async receive(id: string, authorization: string | undefined, body: unknown) {
    if (!this.machines.has(id)) throw new NotFoundException();
    const tokenHash = this.signalTokenHashes.get(id);
    const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
    if (!tokenHash || !token || !timingSafeEqual(
      createHash('sha256').update(token).digest(),
      tokenHash,
    )) throw new UnauthorizedException();
    const signal = this.parseSignal(body);
    if (signal.kind === 'heartbeat') {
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
      // Older records must not report an outage based on heartbeat age alone.
      record.state.usesHealthProbes = true;
      applySignal(record.state, signal, now, this.workingHours);
      if (machine) await this.deliver(id, machine, record.state, now);
      await repository.save(record);
    });
  }

  private async probeHealth(host: string): Promise<Signal> {
    for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
      if (!canCheckNuc(Date.now(), this.workingHours)) return { kind: 'tick' };
      const startedAt = performance.now();
      if (await this.checkHealth(host)) {
        return { kind: 'health-probe', healthy: true };
      }
      if (attempt < PROBE_ATTEMPTS) {
        await delay(PROBE_RETRY_INTERVAL_MS - (performance.now() - startedAt));
      }
    }
    return { kind: 'health-probe', healthy: false };
  }

  private async checkHealth(host: string): Promise<boolean> {
    try {
      const response = await fetch(`http://${host}:3000/health`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel();
      return response.status === 200;
    } catch {
      return false;
    }
  }

  @Interval(5_000)
  async monitor() {
    if (this.ticking || !this.enabled) return;
    this.ticking = true;
    const now = Date.now();
    const rosterRefreshDue = now >= this.nextRosterRefreshAt;
    try {
      if (rosterRefreshDue) {
        try {
          const departments = await this.departmentService.findAllActiveWithServerIp();
          this.machines = groupDepartmentsByNuc(departments);
          this.nextRosterRefreshAt = now + ROSTER_REFRESH_INTERVAL_MS;
        } catch {
          // Don't poll or send against an outdated roster after a failed refresh.
          this.machines.clear();
          this.nextRosterRefreshAt = now + ROSTER_RETRY_INTERVAL_MS;
          this.logger.error('Không đọc được danh sách NUC từ bảng phòng ban');
          return;
        }
      }
      try {
        this.workingHours.holidayDates = await this.workingDays.getHolidayDates();
      } catch {
        this.logger.error('Không đọc được lịch nghỉ hệ thống; bỏ qua lần giám sát NUC này');
        return;
      }
      const probeNow = Date.now();
      const inCheckWindow = canCheckNuc(probeNow, this.workingHours);
      if (!inCheckWindow) this.nextProbeAt = 0;
      const probeDue = inCheckWindow && this.machines.size > 0 && probeNow >= this.nextProbeAt;
      if (probeDue) this.nextProbeAt = probeNow + PROBE_INTERVAL_MS;
      await Promise.all([...this.machines].map(async ([id, machine]) => {
        try {
          const signal = probeDue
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
    const kind = nextDueMessage(state, now, this.workingHours);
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
