import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { KpiUser } from '../customer-kpi/kpi-scope.service';
import { KpiPayrollService } from './kpi-payroll.service';
import { KpiPayrollExportService } from './kpi-payroll-export.service';
import { KpiSimulationScope } from './entities/kpi-simulation-scenario.entity';
import {
  EvaluateSimulationDto,
  SaveSimulationScenarioDto,
  UpdateSimulationScenarioDto,
} from './dto/kpi-payroll.dto';

/**
 * Controller lương KPI cá nhân — Mọi user đã đăng nhập.
 * CHỈ trả đúng dòng dữ liệu và kết quả lương của CHÍNH `req.user.id`
 * kèm công thức cụ thể đang được áp dụng cho từng ô của nhân sự đó.
 */
@Controller('kpi-payroll/me')
@UseGuards(JwtAuthGuard)
export class KpiPayrollSelfController {
  constructor(
    private readonly payrollService: KpiPayrollService,
    private readonly exportService: KpiPayrollExportService,
  ) {}

  @Get('periods')
  listMyPeriods(@Req() req: { user: KpiUser }) {
    return this.payrollService.listMyPeriods(req.user);
  }

  @Get('sheet')
  getMySheet(
    @Query('period') period: string | undefined,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.getMySheet(period, req.user);
  }

  @Get('sheet/export')
  async exportMySheet(
    @Query('period') period: string | undefined,
    @Req() req: { user: KpiUser },
    @Res() res: any,
  ) {
    const data = await this.payrollService.getMySheet(period, req.user);
    const { buffer, fileName } = await this.exportService.exportMyPayroll(data);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  @Get('simulations')
  listPersonalSimulations(@Req() req: { user: KpiUser }) {
    return this.payrollService.listSimulations(
      KpiSimulationScope.PERSONAL,
      req.user,
    );
  }

  @Post('simulations')
  savePersonalSimulation(
    @Body() dto: SaveSimulationScenarioDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.saveSimulation(
      KpiSimulationScope.PERSONAL,
      dto,
      req.user,
    );
  }

  @Patch('simulations/:id')
  updatePersonalSimulation(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSimulationScenarioDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.updateSimulation(
      id,
      KpiSimulationScope.PERSONAL,
      dto,
      req.user,
    );
  }

  @Delete('simulations/:id')
  deletePersonalSimulation(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.deleteSimulation(
      id,
      KpiSimulationScope.PERSONAL,
      req.user,
    );
  }

  @Post('simulations/evaluate')
  evaluatePersonalSimulation(@Body() dto: EvaluateSimulationDto) {
    return this.payrollService.evaluateSimulation(dto);
  }
}
