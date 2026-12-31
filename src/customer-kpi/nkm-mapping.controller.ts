import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { Permission } from '../common/guards/permission.decorator';
import { NkmMappingService } from './nkm-mapping.service';
import { NkmSyncService } from './nkm-sync.service';
import { SyncAlertService } from '../sync-alerts/sync-alert.service';
import { shiftDateStr, vnToday } from './vn-date';

/**
 * API quản trị bảng tra mã + đồng bộ NKM.
 *
 * Bảng tra mã là chỗ DUY NHẤT có `slpCode` (mã nội bộ NKM) — không có nó thì
 * không lấy được doanh thu theo sale, nên việc nạp file `bang_ma_doiCHieu.xlsx`
 * là bước bắt buộc trước khi module doanh số chạy được.
 */
@Controller('nkm-mapping')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class NkmMappingController {
  constructor(
    private readonly mapping: NkmMappingService,
    private readonly sync: NkmSyncService,
    private readonly alerts: SyncAlertService,
  ) {}

  /** Nạp/cập nhật bảng tra mã từ file Excel của lead. */
  @Post('import')
  @Permission('khach-hang', 'import')
  @UseInterceptors(FileInterceptor('file'))
  import(@UploadedFile() file: any) {
    if (!file) throw new BadRequestException('Thiếu file Excel bảng tra mã');
    return this.mapping.importFromExcel(file);
  }

  @Get('sales')
  @Permission('khach-hang', 'read')
  async sales() {
    const rows = await this.mapping.listSales();
    return { data: rows, total: rows.length };
  }

  @Get('groups')
  @Permission('khach-hang', 'read')
  async groups() {
    const rows = await this.mapping.listGroups();
    return { data: rows, total: rows.length };
  }

  /**
   * Đối chiếu bảng tra với API quý — nhân viên có doanh số trong NKM nhưng chưa
   * có trong bảng tra (cần nạp lại file) và nhãn bị đổi tên.
   */
  @Get('audit')
  @Permission('khach-hang', 'read')
  audit() {
    return this.sync.auditSaleMap();
  }

  /**
   * Chốt doanh thu một ngày theo từng sale — dùng để chạy tay hoặc bù ngày hụt.
   * Không truyền `day` thì đồng bộ hôm nay (số tạm, SAP còn nạp dở).
   */
  @Post('sync-revenue')
  @Permission('khach-hang', 'import')
  @HttpCode(HttpStatus.OK)
  async syncRevenue(@Query('day') day: string | undefined) {
    if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      throw new BadRequestException('day phải có dạng YYYY-MM-DD');
    }
    const jobKey = 'nkm.revenue.manual';
    const jobName = 'Đồng bộ doanh thu NKM thủ công';
    const refKey = day ?? vnToday();
    const startedAt = new Date();
    try {
      const result = await this.sync.syncRevenueDay(day);
      if (result.failed > 0) {
        await this.alerts.reportFailure({
          jobKey,
          jobName,
          refKey,
          startedAt,
          finishedAt: new Date(),
          error: new Error(
            `${result.failed}/${result.sales} sale lỗi đồng bộ doanh thu ngày ${result.day}`,
          ),
          detail: {
            day: result.day,
            sales: result.sales,
            rows: result.rows,
            failed: result.failed,
            failures: result.failedDetails.slice(0, 150),
          },
        });
      } else {
        await this.alerts.reportSuccess({ jobKey, jobName, refKey }, startedAt);
      }
      return result;
    } catch (error) {
      await this.alerts.reportFailure({
        jobKey,
        jobName,
        refKey,
        startedAt,
        finishedAt: new Date(),
        error,
        detail: { day: day ?? null },
      });
      throw error;
    }
  }

  /** Chốt chỉ tiêu quý. Mặc định năm tài chính hiện tại, `force` bỏ qua cache. */
  @Post('sync-quarter')
  @Permission('khach-hang', 'import')
  @HttpCode(HttpStatus.OK)
  async syncQuarter(
    @Query('year') year: string | undefined,
    @Query('force') force: string | undefined,
  ) {
    const jobKey = 'nkm.quarter_target.manual';
    const jobName = 'Đồng bộ chỉ tiêu quý NKM thủ công';
    const refKey = vnToday().slice(0, 7);
    const startedAt = new Date();
    try {
      const result = await this.sync.syncQuarterTargets({
        year: year ? Number(year) : undefined,
        force: force === 'true',
      });
      await this.alerts.reportSuccess({ jobKey, jobName, refKey }, startedAt);
      return result;
    } catch (error) {
      await this.alerts.reportFailure({
        jobKey,
        jobName,
        refKey,
        startedAt,
        finishedAt: new Date(),
        error,
        detail: { year: year ?? null, force: force === 'true' },
      });
      throw error;
    }
  }

  /**
   * Đồng bộ thủ công các ngày doanh thu còn hụt (tối đa 5 ngày mới nhất mỗi
   * lượt để tránh treo request quá lâu; cấu hình CUSTOMER_NKM_BACKFILL_MAX_DAYS).
   */
  @Post('sync-missing')
  @Permission('khach-hang', 'import')
  @HttpCode(HttpStatus.OK)
  async syncMissing() {
    const jobKey = 'nkm.revenue.backfill.manual';
    const jobName = 'Đồng bộ bù ngày doanh thu NKM còn hụt (thủ công)';
    const startedAt = new Date();
    const today = vnToday();
    const yesterday = shiftDateStr(today, -1);
    const from = shiftDateStr(yesterday, -29);
    const refKey = `${from}..${yesterday}`;
    try {
      const missing = await this.sync.findMissingDays(from, yesterday);
      const rawMax = process.env.CUSTOMER_NKM_BACKFILL_MAX_DAYS;
      const parsedMax = rawMax === undefined || rawMax === '' ? 5 : Number(rawMax);
      const maxDays = Number.isFinite(parsedMax)
        ? Math.max(0, Math.floor(parsedMax))
        : 5;
      const days = maxDays > 0 ? missing.slice(-maxDays) : missing;
      const skipped = missing.length - days.length;
      const results: Array<{
        day: string;
        sales: number;
        rows: number;
        failed: number;
      }> = [];
      const failedDetails: Array<{
        day: string;
        slpCode: number;
        saleLabel: string;
        error: string;
      }> = [];
      for (const day of days) {
        const result = await this.sync.syncRevenueDay(day);
        results.push({
          day,
          sales: result.sales,
          rows: result.rows,
          failed: result.failed,
        });
        failedDetails.push(
          ...result.failedDetails.map((item) => ({ day, ...item })),
        );
      }
      if (failedDetails.length > 0 || skipped > 0) {
        await this.alerts.reportFailure({
          jobKey,
          jobName,
          refKey,
          startedAt,
          finishedAt: new Date(),
          error: new Error(
            `Đồng bộ bù ${results.length} ngày: ${failedDetails.length} lượt sale lỗi` +
              (skipped > 0 ? `; còn ${skipped} ngày hụt chưa xử lý` : ''),
          ),
          detail: {
            days: results,
            skipped,
            failures: failedDetails.slice(0, 150),
          },
        });
      } else {
        await this.alerts.reportSuccess({ jobKey, jobName, refKey }, startedAt);
      }
      return {
        missing: missing.length,
        synced: results.length,
        skipped,
        results,
        failed: failedDetails.length,
      };
    } catch (error) {
      await this.alerts.reportFailure({
        jobKey,
        jobName,
        refKey,
        startedAt,
        finishedAt: new Date(),
        error,
        detail: { from, to: yesterday },
      });
      throw error;
    }
  }

  /**
   * Ngày còn hụt dữ liệu trong khoảng — để admin biết còn thiếu ngày nào trước
   * khi xem báo cáo. Không truyền gì = soi 30 ngày gần nhất.
   */
  @Get('missing-days')
  @Permission('khach-hang', 'read')
  missingDays(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
  ) {
    return this.sync.missingDays(from, to);
  }
}
