import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SyncErrorLog } from './sync-error-log.entity';

export interface SyncAlertContext {
  source?: string;
  jobKey: string;
  jobName?: string;
  refKey?: string | null;
  detail?: Record<string, unknown> | null;
  /** Ghi đè thời gian chống spam Telegram cho riêng lần gọi này (phút). */
  throttleMinutes?: number;
}

export interface SyncAlertQuery {
  source?: string;
  jobKey?: string;
  status?: string;
  from?: string;
  to?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

const MAX_MESSAGE_CHARS = 1000;
const MAX_STACK_CHARS = 12000;
const MAX_TELEGRAM_CHARS = 3800;

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function sanitizeText(value: string): string {
  return value
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>')
    .replace(/([?&](?:access_key|token|secret|password)=)[^&\s]+/gi, '$1***');
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function errorToStack(error: unknown): string | null {
  if (error instanceof Error && error.stack) {
    return sanitizeText(error.stack).slice(0, MAX_STACK_CHARS);
  }
  if (error && typeof error === 'object' && 'stack' in error) {
    const stack = (error as { stack?: unknown }).stack;
    if (typeof stack === 'string' && stack.trim()) {
      return sanitizeText(stack).slice(0, MAX_STACK_CHARS);
    }
  }
  return null;
}

/**
 * Cảnh báo lỗi đồng bộ tập trung:
 * - Ghi log đầy đủ vào bảng `sync_error_logs`.
 * - Gửi Telegram (bot token/chat ID lấy từ env, fallback cấu hình NUC hiện có).
 * - Có throttle theo job + kỳ để tránh spam khi job chạy lặp lỗi liên tục.
 */
@Injectable()
export class SyncAlertService {
  private readonly logger = new Logger(SyncAlertService.name);
  private readonly telegramToken?: string;
  private readonly telegramChat?: string;
  /** Các key đang lỗi (trong bộ nhớ tiến trình) để gửi tin phục hồi 1 lần. */
  private readonly activeIssues = new Set<string>();

  constructor(
    @InjectRepository(SyncErrorLog)
    private readonly logRepo: Repository<SyncErrorLog>,
  ) {
    const token =
      process.env.SYNC_ALERT_TELEGRAM_BOT_TOKEN ||
      process.env.ZALO_NUC_TELEGRAM_BOT_TOKEN ||
      '';
    const chat =
      process.env.SYNC_ALERT_TELEGRAM_CHAT_ID ||
      process.env.ZALO_NUC_TELEGRAM_CHAT_ID ||
      '';
    if (token && /^\d+:[A-Za-z0-9_-]+$/.test(token)) {
      this.telegramToken = token;
    } else if (token) {
      this.logger.warn(
        'SYNC_ALERT Telegram bot token không hợp lệ — tắt gửi Telegram',
      );
    }
    if (chat && /^-?\d+$/.test(chat)) {
      this.telegramChat = chat;
    } else if (chat) {
      this.logger.warn(
        'SYNC_ALERT Telegram chat ID không hợp lệ — tắt gửi Telegram',
      );
    }
    if (!this.telegramToken || !this.telegramChat) {
      this.logger.log(
        'Chưa cấu hình Telegram cho sync-alerts — chỉ ghi log vào DB',
      );
    }
  }

  private issueKey(jobKey: string, refKey?: string | null): string {
    return `${jobKey}|${refKey ?? ''}`;
  }

  private retentionDays(): number {
    return Math.max(1, envNumber('SYNC_ALERT_RETENTION_DAYS', 30));
  }

  private throttleMs(overrideMinutes?: number): number {
    const minutes =
      overrideMinutes !== undefined && Number.isFinite(Number(overrideMinutes))
        ? Number(overrideMinutes)
        : envNumber('SYNC_ALERT_THROTTLE_MINUTES', 60);
    return Math.max(0, minutes) * 60_000;
  }

  /**
   * Bọc một job sync: tự đo thời gian, ghi log lỗi + Telegram nếu throw,
   * và ghi nhận phục hồi nếu lần trước key đó đang lỗi.
   */
  async runSync<T>(
    context: SyncAlertContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = new Date();
    try {
      const result = await fn();
      await this.reportRecoveredIfNeeded(context, startedAt);
      return result;
    } catch (error) {
      await this.reportFailure({
        ...context,
        startedAt,
        finishedAt: new Date(),
        error,
      });
      throw error;
    }
  }

  /** Gọi sau khi job chạy thành công để phát thông báo phục hồi (nếu trước đó lỗi). */
  async reportSuccess(
    context: SyncAlertContext,
    startedAt: Date = new Date(),
  ): Promise<void> {
    await this.reportRecoveredIfNeeded(context, startedAt);
  }

  async reportFailure(params: {
    source?: string;
    jobKey: string;
    jobName?: string;
    refKey?: string | null;
    detail?: Record<string, unknown> | null;
    error: unknown;
    startedAt?: Date | null;
    finishedAt?: Date | null;
    throttleMinutes?: number;
  }): Promise<SyncErrorLog | null> {
    const message = sanitizeText(errorToMessage(params.error));
    const stack = errorToStack(params.error);
    return this.persistAndAlert({
      source: params.source ?? 'nest',
      jobKey: params.jobKey,
      jobName: params.jobName,
      refKey: params.refKey ?? null,
      status: 'FAILED',
      startedAt: params.startedAt ?? null,
      finishedAt: params.finishedAt ?? new Date(),
      durationMs:
        params.startedAt && params.finishedAt
          ? Math.max(0, params.finishedAt.getTime() - params.startedAt.getTime())
          : null,
      message,
      stack,
      detail: params.detail ?? null,
      throttleMinutes: params.throttleMinutes,
    });
  }

  async reportStale(params: {
    source?: string;
    jobKey: string;
    jobName?: string;
    refKey?: string | null;
    message: string;
    detail?: Record<string, unknown> | null;
    throttleMinutes?: number;
  }): Promise<SyncErrorLog | null> {
    return this.persistAndAlert({
      source: params.source ?? 'nest',
      jobKey: params.jobKey,
      jobName: params.jobName,
      refKey: params.refKey ?? null,
      status: 'STALE',
      startedAt: null,
      finishedAt: new Date(),
      durationMs: null,
      message: sanitizeText(params.message).slice(0, MAX_MESSAGE_CHARS),
      stack: null,
      detail: params.detail ?? null,
      throttleMinutes: params.throttleMinutes,
    });
  }

  private async persistAndAlert(input: {
    source: string;
    jobKey: string;
    jobName?: string;
    refKey: string | null;
    status: string;
    startedAt: Date | null;
    finishedAt: Date | null;
    durationMs: number | null;
    message: string;
    stack: string | null;
    detail: Record<string, unknown> | null;
    throttleMinutes?: number;
  }): Promise<SyncErrorLog | null> {
    let row: SyncErrorLog | null = null;
    try {
      row = await this.logRepo.save(
        this.logRepo.create({
          source: input.source,
          job_key: input.jobKey,
          job_name: input.jobName ?? null,
          ref_key: input.refKey,
          status: input.status,
          started_at: input.startedAt,
          finished_at: input.finishedAt,
          duration_ms: input.durationMs,
          error_message: input.message.slice(0, MAX_MESSAGE_CHARS),
          error_stack: input.stack,
          detail_json: input.detail,
          alert_sent: false,
          alert_error: null,
        }),
      );
    } catch (dbError: any) {
      this.logger.error(
        `Không ghi được sync_error_logs (${input.jobKey}): ${dbError?.message}`,
      );
    }

    const key = this.issueKey(input.jobKey, input.refKey);
    if (input.status === 'FAILED' || input.status === 'STALE') {
      this.activeIssues.add(key);
    }

    if (row) {
      await this.trySendTelegram(row, input.throttleMinutes);
    } else {
      // DB lỗi: vẫn cố gửi Telegram để không mất cảnh báo.
      await this.sendTelegramText(this.buildTelegramText(input, null));
    }
    return row;
  }

  private async reportRecoveredIfNeeded(
    context: SyncAlertContext,
    startedAt: Date,
  ): Promise<void> {
    const key = this.issueKey(context.jobKey, context.refKey ?? null);
    if (!this.activeIssues.has(key)) return;
    this.activeIssues.delete(key);
    const now = new Date();
    let row: SyncErrorLog | null = null;
    try {
      row = await this.logRepo.save(
        this.logRepo.create({
          source: context.source ?? 'nest',
          job_key: context.jobKey,
          job_name: context.jobName ?? null,
          ref_key: context.refKey ?? null,
          status: 'RECOVERED',
          started_at: startedAt,
          finished_at: now,
          duration_ms: Math.max(0, now.getTime() - startedAt.getTime()),
          error_message: 'Job đồng bộ đã chạy thành công trở lại',
          error_stack: null,
          detail_json: context.detail ?? null,
          alert_sent: false,
          alert_error: null,
        }),
      );
    } catch (error: any) {
      this.logger.warn(
        `Không ghi được log phục hồi (${context.jobKey}): ${error?.message}`,
      );
    }
    const text = [
      `✅ [SYNC RECOVERED] ${context.jobKey}${context.refKey ? ` (${context.refKey})` : ''}`,
      context.jobName ? `Job: ${context.jobName}` : null,
      `Thời gian: ${now.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
    ]
      .filter(Boolean)
      .join('\n');
    const sent = await this.sendTelegramText(text);
    if (row) {
      row.alert_sent = sent.ok;
      row.alert_error = sent.ok ? null : (sent.error ?? null);
      await this.logRepo.save(row).catch(() => undefined);
    }
  }

  private isThrottled(
    row: SyncErrorLog,
    overrideMinutes?: number,
  ): Promise<SyncErrorLog | null> {
    const throttleMs = this.throttleMs(overrideMinutes);
    if (throttleMs <= 0) return Promise.resolve(null);
    const since = new Date(Date.now() - throttleMs);
    return this.logRepo
      .createQueryBuilder('l')
      .where('l.source = :source', { source: row.source })
      .andWhere('l.job_key = :jobKey', { jobKey: row.job_key })
      .andWhere('l.ref_key <=> :refKey', { refKey: row.ref_key })
      .andWhere('l.alert_sent = :sent', { sent: true })
      .andWhere('l.created_at >= :since', { since })
      .orderBy('l.id', 'DESC')
      .getOne();
  }

  private buildTelegramText(
    input: {
      jobKey: string;
      jobName?: string;
      refKey?: string | null;
      status: string;
      error_message?: string | null;
      detail?: Record<string, unknown> | null;
      created_at?: Date;
      id?: number;
    },
    logId: number | null,
  ): string {
    const level =
      input.status === 'STALE' ? 'SYNC STALE' : 'SYNC FAILED';
    const lines = [
      `🚨 [${level}] ${input.jobKey}${input.refKey ? ` (${input.refKey})` : ''}`,
      input.jobName ? `Job: ${input.jobName}` : null,
      input.error_message ? `Lỗi: ${input.error_message}` : null,
    ];
    if (input.detail && Object.keys(input.detail).length > 0) {
      let detailText = '';
      try {
        detailText = JSON.stringify(input.detail);
      } catch {
        detailText = String(input.detail);
      }
      lines.push(
        `Chi tiết: ${sanitizeText(detailText).slice(0, 1200)}`,
      );
    }
    lines.push(
      `Thời gian: ${new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
    );
    if (logId) lines.push(`Log ID: #${logId}`);
    return lines.filter(Boolean).join('\n').slice(0, MAX_TELEGRAM_CHARS);
  }

  private async trySendTelegram(
    row: SyncErrorLog,
    overrideMinutes?: number,
  ): Promise<void> {
    try {
      const lastSent = await this.isThrottled(row, overrideMinutes);
      if (lastSent) {
        row.alert_sent = false;
        row.alert_error = `Bỏ qua gửi Telegram do throttle ${this.throttleMs(overrideMinutes) / 60000} phút (đã gửi log #${lastSent.id})`;
        await this.logRepo.save(row).catch(() => undefined);
        return;
      }
      const text = this.buildTelegramText(
        {
          jobKey: row.job_key,
          jobName: row.job_name ?? undefined,
          refKey: row.ref_key,
          status: row.status,
          error_message: row.error_message,
          detail: row.detail_json,
        },
        row.id,
      );
      const sent = await this.sendTelegramText(text);
      row.alert_sent = sent.ok;
      row.alert_error = sent.ok ? null : (sent.error ?? null);
      await this.logRepo.save(row).catch(() => undefined);
    } catch (error: any) {
      this.logger.warn(`Gửi cảnh báo Telegram lỗi: ${error?.message}`);
    }
  }

  private async sendTelegramText(
    text: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.telegramToken || !this.telegramChat) {
      return { ok: false, error: 'Chưa cấu hình Telegram cho sync-alerts' };
    }
    const timeoutMs = Math.max(
      1000,
      envNumber('SYNC_ALERT_TELEGRAM_TIMEOUT_MS', 5000),
    );
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.telegramToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.telegramChat,
            text: text.slice(0, MAX_TELEGRAM_CHARS),
            disable_web_page_preview: true,
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      let body: any = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (response.ok && body?.ok !== false) return { ok: true };
      const description =
        body?.description ?? `HTTP ${response.status}`;
      return { ok: false, error: String(description).slice(0, 500) };
    } catch (error: any) {
      return {
        ok: false,
        error: `Không gửi được Telegram: ${error?.name ?? ''} ${error?.message ?? ''}`.trim(),
      };
    }
  }

  /** Endpoint nội bộ cho Python gửi lỗi sync. */
  async reportExternal(payload: {
    source?: string;
    jobKey?: string;
    jobName?: string;
    refKey?: string | null;
    status?: string;
    error?: unknown;
    message?: string;
    stack?: string;
    detail?: Record<string, unknown> | null;
    startedAt?: string | null;
    finishedAt?: string | null;
  }): Promise<{ id: number | null }> {
    const jobKey = String(payload.jobKey ?? '').trim().slice(0, 128);
    if (!jobKey) {
      throw new Error('jobKey bắt buộc');
    }
    const status = String(payload.status ?? 'FAILED')
      .toUpperCase()
      .slice(0, 32);
    const source = String(payload.source ?? 'python').slice(0, 32);
    const message =
      payload.message ??
      (payload.error !== undefined
        ? errorToMessage(payload.error)
        : 'Lỗi đồng bộ từ service ngoài');
    const stack =
      payload.stack ??
      (payload.error instanceof Error ? errorToStack(payload.error) : null);
    const row = await this.persistAndAlert({
      source,
      jobKey,
      jobName: payload.jobName,
      refKey: payload.refKey ?? null,
      status: ['FAILED', 'STALE', 'WARN'].includes(status) ? status : 'FAILED',
      startedAt: payload.startedAt ? new Date(payload.startedAt) : null,
      finishedAt: payload.finishedAt ? new Date(payload.finishedAt) : new Date(),
      durationMs: null,
      message: sanitizeText(String(message)).slice(0, MAX_MESSAGE_CHARS),
      stack: stack ? sanitizeText(String(stack)).slice(0, MAX_STACK_CHARS) : null,
      detail: payload.detail ?? null,
    });
    return { id: row?.id ?? null };
  }

  async query(filters: SyncAlertQuery) {
    const limit = Math.min(
      200,
      Math.max(1, Number(filters.limit) || 50),
    );
    const offset = Math.max(0, Number(filters.offset) || 0);
    const qb = this.logRepo.createQueryBuilder('l');
    if (filters.source) {
      qb.andWhere('l.source = :source', { source: filters.source });
    }
    if (filters.jobKey) {
      qb.andWhere('l.job_key LIKE :jobKey', { jobKey: `%${filters.jobKey}%` });
    }
    if (filters.status) {
      qb.andWhere('l.status = :status', { status: filters.status });
    }
    if (filters.from) {
      qb.andWhere('l.created_at >= :from', { from: `${filters.from} 00:00:00` });
    }
    if (filters.to) {
      qb.andWhere('l.created_at <= :to', { to: `${filters.to} 23:59:59` });
    }
    if (filters.search) {
      qb.andWhere(
        '(l.job_key LIKE :search OR l.job_name LIKE :search OR l.error_message LIKE :search OR l.ref_key LIKE :search)',
        { search: `%${filters.search}%` },
      );
    }
    const [items, total] = await qb
      .orderBy('l.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getManyAndCount();
    return { items, total, limit, offset };
  }

  async cleanupOldLogs(): Promise<number> {
    const days = this.retentionDays();
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
    const result = await this.logRepo
      .createQueryBuilder()
      .delete()
      .from(SyncErrorLog)
      .where('created_at < :cutoff', { cutoff })
      .execute();
    this.logger.log(
      `Dọn sync_error_logs cũ hơn ${days} ngày: xoá ${result.affected ?? 0} dòng`,
    );
    return result.affected ?? 0;
  }
}
