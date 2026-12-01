import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { SalaryLevelsService } from './salary_levels.service';
import { SalaryLevelSet } from './salary_level_set.entity';

/**
 * ĐỌC bảng level lương của HỆ THỐNG cho mọi user đã đăng nhập — dùng cho
 * popover bấm vào badge "Mức X" trên báo cáo KPI: sale xem được toàn bộ các
 * mức (ngưỡng doanh số tháng + lương/tháng) để biết mình đang ở đâu.
 *
 * Đây là cấu hình CHÍNH SÁCH của công ty, KHÁC với lương CỦA TỪNG NGƯỜI
 * (lương cá nhân vẫn chỉ gắn vào đúng dòng của chính viewer trong
 * `GET /customer-kpi-reports/overview` — xem `CustomerKpiReportsService`).
 * Route này không trả bất kỳ dữ liệu cá nhân nào, chỉ trả bảng mức.
 *
 * Endpoint CRUD của admin nằm ở `SalaryLevelsController` (AdminAuthGuard) —
 * path không giao nhau (`/sets*` vs `/resolve`).
 */
@Controller('salary-levels')
@UseGuards(AuthGuard('jwt'))
export class SalaryLevelsViewController {
  constructor(private readonly salaryLevelsService: SalaryLevelsService) {}

  /**
   * `GET /salary-levels/resolve?fiscal_year=2026&quarter=3`
   * Thiếu/không truyền tham số → quý tài chính hiện tại (ngày VN).
   * Không có đợt hiệu lực trong quý → data `null`.
   */
  @Get('resolve')
  resolve(
    @Query('fiscal_year') fiscalYear?: string,
    @Query('quarter') quarter?: string,
  ): Promise<SalaryLevelSet | null> {
    const year = fiscalYear ? Number(fiscalYear) : undefined;
    const q = quarter ? Number(quarter) : undefined;
    return this.salaryLevelsService.resolveForQuery(year, q);
  }
}
