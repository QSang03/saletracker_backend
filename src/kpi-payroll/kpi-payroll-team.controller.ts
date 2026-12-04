import {
  Controller,
  Get,
  Param,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { KpiUser } from '../customer-kpi/kpi-scope.service';
import { KpiPayrollService } from './kpi-payroll.service';
import { KpiPayrollExportService } from './kpi-payroll-export.service';

/**
 * Controller bảng KPI nhân sự CHỈ XEM & ẨN LƯƠNG cho Manager / PM Khách hàng (+ Admin).
 *
 * - `admin` / `pm-khach-hang`: xem toàn công ty (đã mask toàn bộ cột lương `isSalaryOutput: true`).
 * - `manager` / `manager-*`: chỉ xem nhân sự thuộc các phòng ban có `server_ip` của mình (đã mask lương + tổng cục bộ).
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
  async exportTeamMaskedSheet(
    @Param('period') period: string,
    @Req() req: { user: KpiUser },
    @Res() res: any,
  ) {
    const sheet = await this.payrollService.getTeamSheet(period, req.user);
    const { buffer, fileName } =
      await this.exportService.exportAdminMaskedSheet(sheet);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  }
}
