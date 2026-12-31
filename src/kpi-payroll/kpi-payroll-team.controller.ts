import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { KpiUser } from '../customer-kpi/kpi-scope.service';
import { KpiPayrollService } from './kpi-payroll.service';
import { KpiPayrollExportService } from './kpi-payroll-export.service';
import { UpdateTeamFixedSalaryDto } from './dto/kpi-payroll.dto';

/**
 * Controller bảng KPI nhân sự CHỈ XEM cho Manager / PM Khách hàng / role View (+ Admin).
 *
 * - `admin` / `pm-khach-hang` / `view`: xem toàn công ty, chỉ đọc (đầy đủ cột lương `isSalaryOutput: true`).
 * - `manager` / `manager-*`: chỉ xem nhân sự thuộc các phòng ban có `server_ip` của mình (đầy đủ lương + tổng cục bộ).
 * - User thường (Sale): nhận HTTP 403 Forbidden; dùng `/kpi-payroll/me/*` để xem bảng lương cá nhân đầy đủ của chính mình.
 */
@Controller('kpi-payroll/team')
@UseGuards(JwtAuthGuard)
export class KpiPayrollTeamController {
  constructor(
    private readonly payrollService: KpiPayrollService,
    private readonly exportService: KpiPayrollExportService,
  ) {}

  @Get('sheets')
  listTeamSheets(@Req() req: { user: KpiUser }) {
    return this.payrollService.listTeamSheets(req.user);
  }

  @Get('sheets/:period')
  getTeamSheet(
    @Param('period') period: string,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.getTeamSheet(period, req.user);
  }

  @Get('sheets/:period/export')
  async exportTeamSheet(
    @Param('period') period: string,
    @Req() req: { user: KpiUser },
    @Res() res: any,
  ) {
    const sheet = await this.payrollService.getTeamSheet(period, req.user);
    const { buffer, fileName } =
      await this.exportService.exportOfficialSheet(sheet);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  /**
   * Admin hoặc Quản lý phòng được nhập/xóa ô Lương cố định cho nhân sự Sale
   * Admin trong kỳ bảng lương (chỉ kỳ Bản nháp, chỉ đúng phạm vi phòng ban).
   */
  @Patch('sheets/:period/rows/:saleId')
  updateFixedSalary(
    @Param('period') period: string,
    @Param('saleId', ParseIntPipe) saleId: number,
    @Body() dto: UpdateTeamFixedSalaryDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.updateTeamFixedSalary(
      period,
      saleId,
      dto.fixedSalary ?? null,
      req.user,
    );
  }
}
