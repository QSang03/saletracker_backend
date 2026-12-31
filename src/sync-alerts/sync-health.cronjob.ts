import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Customer } from '../customer-kpi/customer.entity';
import { CustomerRevenueDaily } from '../customer-kpi/customer-revenue-daily.entity';
import { NkmSyncLog } from '../customer-kpi/nkm-sync-log.entity';
import { SaleRevenueTarget } from '../customer-kpi/sale-revenue-target.entity';
import {
  currentFiscalQuarter,
  fiscalQuarterMonths,
} from '../customer-kpi/nkm-fiscal';
import { shiftDateStr, vnToday } from '../customer-kpi/vn-date';
import { KpiPayrollRow } from '../kpi-payroll/entities/kpi-payroll-row.entity';
import {
  KpiPayrollSheet,
  KpiPayrollSheetStatus,
} from '../kpi-payroll/entities/kpi-payroll-sheet.entity';
import { SyncAlertService } from './sync-alert.service';

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Job kiểm tra sức khỏe dữ liệu đồng bộ (chỉ cảnh báo, KHÔNG tự sửa dữ liệu):
 * - S1 `sale_revenue_target` quá cũ.
 * - `nkm_sync_log` còn ngày có sale lỗi.
 * - Doanh thu của mã khách chưa có trong `customers`.
 * - Bảng lương DRAFT có snapshot cũ hơn doanh thu thực tế.
 * - Nhắc nhập tay (Sell out / DS tiền mặt quý) gần cuối quý.
 */
@Injectable()
export class SyncHealthCronjob {
  private readonly logger = new Logger(SyncHealthCronjob.name);

  constructor(
    private readonly alerts: SyncAlertService,
    @InjectRepository(SaleRevenueTarget)
    private readonly quarterTargetRepo: Repository<SaleRevenueTarget>,
    @InjectRepository(NkmSyncLog)
    private readonly syncLogRepo: Repository<NkmSyncLog>,
    @InjectRepository(CustomerRevenueDaily)
    private readonly revenueRepo: Repository<CustomerRevenueDaily>,
    @InjectRepository(Customer)
    private readonly customerRepo: Repository<Customer>,
    @InjectRepository(KpiPayrollSheet)
    private readonly sheetRepo: Repository<KpiPayrollSheet>,
    @InjectRepository(KpiPayrollRow)
    private readonly payrollRowRepo: Repository<KpiPayrollRow>,
  ) {}

  @Cron(process.env.SYNC_HEALTH_CRON || '0 7 * * *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async checkAll(): Promise<void> {
    if (process.env.SYNC_HEALTH_ENABLED === 'false') return;
    await Promise.allSettled([
      this.checkQuarterTargetFreshness(),
      this.checkFailedRevenueDays(),
      this.checkUnmappedCustomers(),
      this.checkPayrollFreshness(),
      this.checkQuarterEndManualInputs(),
    ]);
  }

  private async checkQuarterTargetFreshness(): Promise<void> {
    try {
      const row = await this.quarterTargetRepo
        .createQueryBuilder('t')
        .select('TIMESTAMPDIFF(SECOND, MAX(t.updated_at), NOW())', 'ageSeconds')
        .addSelect(
          "DATE_FORMAT(MAX(t.updated_at), '%Y-%m-%d %H:%i:%s')",
          'lastUpdated',
        )
        .getRawOne<{ ageSeconds: number | string | null; lastUpdated: string | null }>();
      const thresholdHours = envNumber('KPI_S1_STALE_HOURS', 24);
      const ageSeconds =
        row?.ageSeconds === null || row?.ageSeconds === undefined
          ? null
          : Number(row.ageSeconds);
      if (ageSeconds === null || !Number.isFinite(ageSeconds)) {
        await this.alerts.reportStale({
          jobKey: 'nkm.quarter_target.stale',
          jobName: 'Đồng bộ chỉ tiêu quý NKM (S1)',
          refKey: vnToday().slice(0, 7),
          message: 'sale_revenue_target chưa có dữ liệu đồng bộ (bảng trống)',
          detail: { thresholdHours },
        });
        return;
      }
      if (ageSeconds > thresholdHours * 3600) {
        await this.alerts.reportStale({
          jobKey: 'nkm.quarter_target.stale',
          jobName: 'Đồng bộ chỉ tiêu quý NKM (S1)',
          refKey: vnToday().slice(0, 7),
          message: `sale_revenue_target chưa cập nhật ${Math.round(ageSeconds / 3600)} giờ (ngưỡng ${thresholdHours}h)`,
          detail: {
            lastUpdatedAt: row?.lastUpdated ?? null,
            ageHours: Math.round((ageSeconds / 3600) * 10) / 10,
            thresholdHours,
          },
        });
      }
    } catch (error: any) {
      this.logger.warn(`checkQuarterTargetFreshness lỗi: ${error?.message}`);
    }
  }

  private async checkFailedRevenueDays(): Promise<void> {
    try {
      const lookback = Math.max(1, envNumber('SYNC_HEALTH_FAILED_DAYS', 7));
      const from = shiftDateStr(vnToday(), -(lookback - 1));
      const rows = await this.syncLogRepo
        .createQueryBuilder('l')
        .where('l.stat_date >= :from', { from })
        .andWhere('l.failed > 0')
        .orderBy('l.stat_date', 'DESC')
        .getMany();
      if (rows.length === 0) return;
      const detail = rows.slice(0, 20).map((row) => ({
        statDate:
          row.stat_date instanceof Date
            ? row.stat_date.toISOString().slice(0, 10)
            : String(row.stat_date).slice(0, 10),
        sales: row.sales,
        failed: row.failed,
        rows: row.rows,
        provisional: row.provisional,
      }));
      const totalFailed = rows.reduce((sum, row) => sum + Number(row.failed), 0);
      await this.alerts.reportStale({
        jobKey: 'nkm.revenue.daily_failed',
        jobName: 'Đồng bộ doanh thu ngày NKM có sale lỗi',
        refKey: vnToday(),
        message: `${rows.length} ngày trong ${lookback} ngày gần nhất còn ${totalFailed} lượt sale lỗi đồng bộ`,
        detail: { days: detail },
      });
    } catch (error: any) {
      this.logger.warn(`checkFailedRevenueDays lỗi: ${error?.message}`);
    }
  }

  private async checkUnmappedCustomers(): Promise<void> {
    try {
      const to = vnToday();
      const lookbackDays = Math.max(1, envNumber('SYNC_HEALTH_UNMAPPED_DAYS', 30));
      const from = shiftDateStr(to, -(lookbackDays - 1));
      const summary = await this.revenueRepo
        .createQueryBuilder('r')
        .leftJoin(
          Customer,
          'c',
          "c.customer_code = r.customer_code AND c.status <> 'deleted'",
        )
        .select('COUNT(DISTINCT r.customer_code)', 'codes')
        .addSelect('SUM(r.line_total)', 'amount')
        .where('r.stat_date >= :from', { from })
        .andWhere('r.stat_date <= :to', { to })
        .andWhere('c.id IS NULL')
        .getRawOne<{ codes: string; amount: string }>();
      const codes = Number(summary?.codes) || 0;
      const amount = Number(summary?.amount) || 0;
      if (codes === 0) return;
      const top = await this.revenueRepo
        .createQueryBuilder('r')
        .leftJoin(
          Customer,
          'c',
          "c.customer_code = r.customer_code AND c.status <> 'deleted'",
        )
        .select('r.customer_code', 'customerCode')
        .addSelect('SUM(r.line_total)', 'amount')
        .where('r.stat_date >= :from', { from })
        .andWhere('r.stat_date <= :to', { to })
        .andWhere('c.id IS NULL')
        .groupBy('r.customer_code')
        .orderBy('amount', 'DESC')
        .limit(10)
        .getRawMany<{ customerCode: string; amount: string }>();
      await this.alerts.reportStale({
        jobKey: 'kpi.revenue.unmapped_customers',
        jobName: 'Doanh thu NKM chưa có khách trong danh mục',
        refKey: `${from}..${to}`,
        message: `${codes} mã khách có doanh thu ${Math.round(amount).toLocaleString('vi-VN')}đ nhưng chưa có trong danh mục customers`,
        detail: {
          codes,
          amount,
          topCustomers: top.map((item) => ({
            customerCode: item.customerCode,
            amount: Number(item.amount) || 0,
          })),
        },
      });
    } catch (error: any) {
      this.logger.warn(`checkUnmappedCustomers lỗi: ${error?.message}`);
    }
  }

  private async checkPayrollFreshness(): Promise<void> {
    try {
      const sheets = await this.sheetRepo.find({
        where: { status: KpiPayrollSheetStatus.DRAFT },
      });
      for (const sheet of sheets) {
        const latestRow = await this.revenueRepo
          .createQueryBuilder('r')
          .select("DATE_FORMAT(MAX(r.stat_date), '%Y-%m-%d')", 'latestDate')
          .where('r.stat_date >= :from', { from: `${sheet.period_month}-01` })
          .andWhere('r.stat_date <= :to', { to: `${sheet.period_month}-31` })
          .getRawOne<{ latestDate: string | null }>();
        const latestDate = latestRow?.latestDate ?? null;
        if (!latestDate) continue;
        const syncedDay = sheet.last_synced_at
          ? new Intl.DateTimeFormat('en-CA', {
              timeZone: 'Asia/Ho_Chi_Minh',
            }).format(new Date(sheet.last_synced_at))
          : null;
        if (!syncedDay || latestDate > syncedDay) {
          await this.alerts.reportStale({
            jobKey: 'kpi_payroll.sheet_stale',
            jobName: 'Bảng lương chưa đồng bộ số mới nhất',
            refKey: sheet.period_month,
            message: `Bảng lương kỳ ${sheet.period_month} đồng bộ lần cuối ${syncedDay ?? 'chưa có'} nhưng doanh thu thực tế đã có đến ${latestDate}`,
            detail: {
              periodMonth: sheet.period_month,
              lastSyncedAt: sheet.last_synced_at
                ? sheet.last_synced_at.toISOString()
                : null,
              latestRevenueDate: latestDate,
            },
          });
        }
      }
    } catch (error: any) {
      this.logger.warn(`checkPayrollFreshness lỗi: ${error?.message}`);
    }
  }

  private async checkQuarterEndManualInputs(): Promise<void> {
    try {
      const today = vnToday();
      const current = currentFiscalQuarter(today);
      const months = fiscalQuarterMonths(current.fiscalYear, current.quarter);
      const quarterEndMonth = months[months.length - 1];
      const monthNow = today.slice(0, 7);
      if (monthNow !== quarterEndMonth) return;
      const day = Number(today.slice(8, 10));
      const thresholdDay = envNumber('KPI_PAYROLL_MANUAL_REMIND_DAY', 25);
      if (day < thresholdDay) return;
      const sheet = await this.sheetRepo.findOne({
        where: {
          period_month: monthNow,
          status: KpiPayrollSheetStatus.DRAFT,
        },
      });
      if (!sheet) return;
      const rows = await this.payrollRowRepo.find({
        where: { sheet_id: sheet.id },
      });
      if (rows.length === 0) return;
      let missingSellOut = 0;
      let missingCash = 0;
      for (const row of rows) {
        const values = row.computed_values_json ?? {};
        if (values.sell_out_bonus === null || values.sell_out_bonus === undefined || values.sell_out_bonus === '') {
          missingSellOut += 1;
        }
        if (values.cash_ds_quarter === null || values.cash_ds_quarter === undefined || values.cash_ds_quarter === '') {
          missingCash += 1;
        }
      }
      if (missingSellOut === 0 && missingCash === 0) return;
      await this.alerts.reportStale({
        jobKey: 'kpi_payroll.manual_inputs_missing',
        jobName: 'Cột nhập tay bảng lương chưa đủ trước cuối quý',
        refKey: monthNow,
        message: `Kỳ ${monthNow} còn thiếu nhập tay: Sell out ${missingSellOut}/${rows.length} dòng, DS tiền mặt quý ${missingCash}/${rows.length} dòng`,
        detail: {
          periodMonth: monthNow,
          totalRows: rows.length,
          missingSellOut,
          missingCash,
        },
      });
    } catch (error: any) {
      this.logger.warn(`checkQuarterEndManualInputs lỗi: ${error?.message}`);
    }
  }

  @Cron(process.env.SYNC_ALERT_CLEANUP_CRON || '0 3 * * *', {
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async cleanupLogs(): Promise<void> {
    try {
      await this.alerts.cleanupOldLogs();
    } catch (error: any) {
      this.logger.warn(`Dọn sync_error_logs lỗi: ${error?.message}`);
    }
  }
}
