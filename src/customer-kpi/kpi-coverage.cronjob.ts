import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { KpiCoverageService } from './kpi-coverage.service';
import { vnToday } from './vn-date';
import { SyncAlertService } from '../sync-alerts/sync-alert.service';

/**
 * Cron chốt KPI tháng/quý.
 *
 * - Tháng: 02:00 ngày 1 mỗi tháng, chốt tháng trước (snapshot, không ghi đè
 *   nếu đã có kết quả). Chạy sau cron doanh thu NKM 00:30 để tránh chốt khi
 *   doanh thu ngày cuối tháng chưa đồng bộ xong.
 * - Quý: 02:00 các ngày 1-10/01, 04, 07, 10 — S1 có thể còn điều chỉnh dữ
 *   liệu trong 10 ngày đầu quý sau. Service tự bỏ qua settlement đã final.
 */
@Injectable()
export class KpiCoverageCronjob {
  private readonly logger = new Logger(KpiCoverageCronjob.name);

  constructor(
    private readonly coverage: KpiCoverageService,
    private readonly alerts: SyncAlertService,
  ) {}

  private logError(label: string, error: unknown): void {
    const err = error as { message?: string; stack?: string } | null;
    this.logger.error(`${label}: ${err?.message ?? String(error)}`, err?.stack);
  }

  @Cron(process.env.KPI_COVERAGE_MONTHLY_CRON || '0 2 1 * *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async runMonthly(): Promise<void> {
    try {
      await this.alerts.runSync(
        {
          jobKey: 'kpi_coverage.monthly',
          jobName: 'Chốt KPI tháng (coverage + thưởng)',
          refKey: vnToday().slice(0, 7),
        },
        () => this.coverage.runMonthlyCron(),
      );
    } catch (error: unknown) {
      this.logError('Cron KPI tháng lỗi', error);
    }
  }

  @Cron(process.env.KPI_COVERAGE_QUARTER_CRON || '0 2 1-10 1,4,7,10 *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async runQuarter(): Promise<void> {
    try {
      await this.alerts.runSync(
        {
          jobKey: 'kpi_coverage.quarter',
          jobName: 'Quyết toán quý KPI',
          refKey: vnToday().slice(0, 7),
        },
        () => this.coverage.runQuarterCron(),
      );
    } catch (error: unknown) {
      this.logError('Cron KPI quý lỗi', error);
    }
  }
}
