import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { NkmSyncService } from './nkm-sync.service';
import { vnToday, shiftDateStr } from './vn-date';
import { SyncAlertService } from '../sync-alerts/sync-alert.service';

/**
 * Cron đồng bộ dữ liệu API NKM (thiết kế §4). Ba việc, ba lịch:
 *
 *   00:30 mỗi ngày   chốt doanh thu HÔM QUA + gọi bù ngày hụt (tối đa 30 ngày)
 *   08/11/14/17/20   chốt số liệu TỔM TẠI của hôm nay (SAP còn nạp dở, số còn
 *                    nhảy) — báo cáo hiện kèm nhãn "tạm tính"
 *   06:00 mỗi ngày   chỉ tiêu + thực tế theo quý (API quý cache ~6 tiếng)
 *
 * Vì sao KHÔNG chốt hôm nay lúc 00:30: dữ liệu trong ngày chưa ổn định (đã
 * kiểm chứng: cùng một URL gọi cách vài phút ra 41 rồi 139 dòng), nên ngày hôm
 * nay chỉ được làm mới lại vài lần trong ngày, ngày đã qua mới coi là chốt.
 *
 * Cấu hình qua env (giống cron gợi ý):
 *   CUSTOMER_NKM_REVENUE_CRON    — lịch đồng bộ ngày (mặc định '30 0 * * *')
 *   CUSTOMER_NKM_TODAY_CRON      — lịch chốt số tạm của hôm nay
 *   CUSTOMER_NKM_QUARTER_CRON    — lịch đồng bộ chỉ tiêu quý (mặc định '0 6 * * *')
 *   CUSTOMER_NKM_ENABLED         — 'false' để tắt toàn bộ
 */
@Injectable()
export class NkmSyncCronjob {
  private readonly logger = new Logger(NkmSyncCronjob.name);
  private running = new Set<string>();

  /** Ngày lùi về trước để soi hụt — chỉ bù tối đa 30 ngày như thiết kế. */
  private static readonly BACKFILL_LOOKBACK = 29;

  constructor(
    private readonly syncService: NkmSyncService,
    private readonly alerts: SyncAlertService,
  ) {}

  /** Giới hạn số ngày backfill mỗi lượt để tránh gọi API quá tải. */
  private backfillMaxDays(): number {
    const raw = process.env.CUSTOMER_NKM_BACKFILL_MAX_DAYS;
    if (raw === undefined || raw === '') return 5;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 5;
  }

  /** Chỉ một lần chạy cho mỗi việc — lần trước chưa xong thì bỏ qua. */
  private async runGuard(key: string, task: () => Promise<void>) {
    if (this.running.has(key)) {
      this.logger.warn(
        `Lần chạy trước (${key}) chưa xong, bỏ qua để tránh chồng lấn`,
      );
      return;
    }
    this.running.add(key);
    try {
      await task();
    } catch (error: any) {
      this.logger.error(`Đồng bộ ${key} thất bại: ${error?.message}`);
    } finally {
      this.running.delete(key);
    }
  }

  @Cron(process.env.CUSTOMER_NKM_REVENUE_CRON || '30 0 * * *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async syncYesterdayRevenue() {
    if (process.env.CUSTOMER_NKM_ENABLED === 'false') return;
    await this.runGuard('revenue/day', async () => {
      const yesterday = shiftDateStr(vnToday(), -1);
      const jobKey = 'nkm.revenue.yesterday';
      const jobName = 'Đồng bộ doanh thu NKM ngày hôm qua + bù ngày hụt';
      const startedAt = new Date();
      try {
        const current = await this.syncService.syncRevenueDay(yesterday);
        const failedDetails = [...current.failedDetails];
        const from = shiftDateStr(
          yesterday,
          -NkmSyncCronjob.BACKFILL_LOOKBACK,
        );
        const missing = (
          await this.syncService.findMissingDays(from, yesterday)
        ).filter((day) => day !== yesterday);
        const maxBackfill = this.backfillMaxDays();
        const toBackfill =
          maxBackfill > 0 ? missing.slice(-maxBackfill) : missing;
        const skipped = missing.length - toBackfill.length;
        if (skipped > 0) {
          this.logger.warn(
            `Bỏ qua tạm ${skipped} ngày hụt cũ (giới hạn ${maxBackfill} ngày backfill/lượt)`,
          );
        }
        for (const day of toBackfill) {
          this.logger.log(`Gọi bù dữ liệu ngày ${day}`);
          const result = await this.syncService.syncRevenueDay(day);
          failedDetails.push(...result.failedDetails);
        }
        if (failedDetails.length > 0 || skipped > 0) {
          const problemParts: string[] = [];
          if (failedDetails.length > 0) {
            problemParts.push(`${failedDetails.length} lượt sale lỗi đồng bộ doanh thu`);
          }
          if (skipped > 0) {
            problemParts.push(
              `còn ${skipped} ngày hụt chưa xử lý do giới hạn backfill`,
            );
          }
          await this.alerts.reportFailure({
            jobKey,
            jobName,
            refKey: yesterday,
            startedAt,
            finishedAt: new Date(),
            error: new Error(problemParts.join('; ')),
            detail: {
              yesterday,
              backfillDays: toBackfill,
              skippedBackfillDays: skipped,
              failedCount: failedDetails.length,
              failures: failedDetails.slice(0, 150),
            },
          });
          return;
        }
        await this.alerts.reportSuccess(
          { jobKey, jobName, refKey: yesterday },
          startedAt,
        );
      } catch (error) {
        await this.alerts.reportFailure({
          jobKey,
          jobName,
          refKey: yesterday,
          startedAt,
          finishedAt: new Date(),
          error,
          detail: { yesterday },
        });
        throw error;
      }
    });
  }

  @Cron(process.env.CUSTOMER_NKM_TODAY_CRON || '0 8,11,14,17,20 * * *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async syncTodayRevenue() {
    if (process.env.CUSTOMER_NKM_ENABLED === 'false') return;
    await this.runGuard('revenue/today', async () => {
      const day = vnToday();
      const jobKey = 'nkm.revenue.today';
      const jobName = 'Đồng bộ doanh thu NKM tạm tính hôm nay';
      const startedAt = new Date();
      try {
        const result = await this.syncService.syncRevenueDay(day);
        if (result.failed > 0) {
          await this.alerts.reportFailure({
            jobKey,
            jobName,
            refKey: day,
            startedAt,
            finishedAt: new Date(),
            throttleMinutes: Number(
              process.env.SYNC_ALERT_NKM_TODAY_THROTTLE_MINUTES ?? 720,
            ),
            error: new Error(
              `${result.failed}/${result.sales} sale lỗi đồng bộ doanh thu tạm tính ngày ${day}`,
            ),
            detail: {
              day,
              sales: result.sales,
              rows: result.rows,
              failed: result.failed,
              failures: result.failedDetails.slice(0, 150),
            },
          });
          return;
        }
        await this.alerts.reportSuccess(
          { jobKey, jobName, refKey: day },
          startedAt,
        );
      } catch (error) {
        await this.alerts.reportFailure({
          jobKey,
          jobName,
          refKey: day,
          startedAt,
          finishedAt: new Date(),
          error,
          detail: { day },
        });
        throw error;
      }
    });
  }

  @Cron(process.env.CUSTOMER_NKM_QUARTER_CRON || '0 6 * * *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async syncQuarterTargets() {
    if (process.env.CUSTOMER_NKM_ENABLED === 'false') return;
    await this.runGuard('revenue/quarter', async () => {
      const jobKey = 'nkm.quarter_target';
      const jobName = 'Đồng bộ chỉ tiêu + thực tế quý NKM (S1)';
      const refKey = vnToday().slice(0, 7);
      const startedAt = new Date();
      try {
        await this.syncService.syncQuarterTargets();
        await this.alerts.reportSuccess(
          { jobKey, jobName, refKey },
          startedAt,
        );
      } catch (error) {
        await this.alerts.reportFailure({
          jobKey,
          jobName,
          refKey,
          startedAt,
          finishedAt: new Date(),
          error,
        });
        throw error;
      }
    });
  }
}
