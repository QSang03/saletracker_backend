import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { KpiPayrollService } from './kpi-payroll.service';

/**
 * Tự động đồng bộ bảng lương 2 lần/ngày theo giờ Việt Nam:
 * - 00:00: cập nhật đầu ngày
 * - 12:00: cập nhật sau khi cron doanh thu ngày (00:30) đã chốt số hôm qua
 *
 * Chỉ đồng bộ các kỳ đã có bảng lương và đang ở trạng thái Bản nháp; kỳ đã
 * chốt không bị đụng tới. Có thể đổi lịch/tắt qua env nếu cần:
 *   KPI_PAYROLL_AUTO_SYNC_CRON    (mặc định '0 0,12 * * *')
 *   KPI_PAYROLL_AUTO_SYNC_ENABLED ('false' để tắt)
 */
@Injectable()
export class KpiPayrollCronjob {
  private readonly logger = new Logger(KpiPayrollCronjob.name);

  constructor(private readonly payrollService: KpiPayrollService) {}

  @Cron(process.env.KPI_PAYROLL_AUTO_SYNC_CRON || '0 0,12 * * *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async autoSyncDraftSheets() {
    if (process.env.KPI_PAYROLL_AUTO_SYNC_ENABLED === 'false') return;
    await this.payrollService.syncDraftSheets();
  }
}
