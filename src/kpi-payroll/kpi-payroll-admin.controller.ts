import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminAuthGuard } from '../common/guards/admin-auth.guard';
import { KpiUser } from '../customer-kpi/kpi-scope.service';
import { KpiPayrollService } from './kpi-payroll.service';
import { KpiPayrollExportService } from './kpi-payroll-export.service';
import { KpiSimulationScope } from './entities/kpi-simulation-scenario.entity';
import {
  ApplyTemplateToSheetDto,
  CreateFormulaTemplateDto,
  EvaluateSimulationDto,
  SaveSimulationScenarioDto,
  UpdateFormulaTemplateDto,
  UpdatePayrollRowDto,
  UpdateSheetConfigDto,
  UpdateSimulationScenarioDto,
  UpsertSaleKpiProfileDto,
  ValidateFormulaTemplateDto,
} from './dto/kpi-payroll.dto';

/**
 * Controller quản trị công thức & bảng lương KPI — CHỈ ADMIN.
 *
 * CHÍNH SÁCH BẢO MẬT LƯƠNG CÁ NHÂN (TUYỆT ĐỐI):
 * - Toàn bộ endpoint `/sheets*` và `/export` ĐỀU đi qua `maskSheetResponseForAdmin`:
 *   Admin thấy ô đầu vào, các chỉ số KPI phi tiền lương, và **công thức đang áp dụng**,
 *   nhưng **KHÔNG BAO GIỜ** thấy số tiền lương/thưởng/thu hồi cuối của bất kỳ nhân sự nào.
 * - Để kiểm chứng công thức tính ra tiền thật, Admin dùng bộ endpoint `/simulations*`
 *   với dữ liệu giả định (Sandbox), sau đó bấm `apply-template` để áp dụng cho kỳ thật.
 */
@Controller('kpi-payroll/admin')
@UseGuards(JwtAuthGuard, AdminAuthGuard)
export class KpiPayrollAdminController {
  constructor(
    private readonly payrollService: KpiPayrollService,
    private readonly exportService: KpiPayrollExportService,
  ) {}

  // ------------------------------------------------ defaults & templates

  @Get('defaults')
  getDefaults() {
    return this.payrollService.getDefaults();
  }

  @Get('templates')
  listTemplates() {
    return this.payrollService.listTemplates();
  }

  @Get('templates/:id')
  getTemplate(@Param('id', ParseIntPipe) id: number) {
    return this.payrollService.getTemplate(id);
  }

  @Post('templates/validate')
  validateTemplate(@Body() dto: ValidateFormulaTemplateDto) {
    return this.payrollService.validateTemplate(dto);
  }

  @Post('templates')
  createTemplate(
    @Body() dto: CreateFormulaTemplateDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.createTemplate(dto, req.user);
  }

  @Patch('templates/:id')
  updateTemplate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateFormulaTemplateDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.updateTemplate(id, dto, req.user);
  }

  @Delete('templates/:id')
  deleteTemplate(@Param('id', ParseIntPipe) id: number) {
    return this.payrollService.deleteTemplate(id);
  }

  // --------------------------------------------------- official sheets (masked)

  @Get('sheets')
  listSheets() {
    return this.payrollService.listSheets();
  }

  @Get('sheets/:period')
  getSheet(@Param('period') period: string) {
    return this.payrollService.getAdminSheet(period);
  }

  @Post('sheets/:period/sync')
  syncSheet(@Param('period') period: string) {
    return this.payrollService.syncAdminSheet(period);
  }

  @Patch('sheets/:period/rows/:saleId')
  updateRow(
    @Param('period') period: string,
    @Param('saleId', ParseIntPipe) saleId: number,
    @Body() dto: UpdatePayrollRowDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.updateAdminRow(period, saleId, dto, req.user);
  }

  @Patch('sheets/:period/config')
  updateSheetConfig(
    @Param('period') period: string,
    @Body() dto: UpdateSheetConfigDto,
  ) {
    return this.payrollService.updateSheetConfig(period, dto);
  }

  @Post('sheets/:period/apply-template')
  applyTemplate(
    @Param('period') period: string,
    @Body() dto: ApplyTemplateToSheetDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.applyTemplateToSheet(period, dto, req.user);
  }

  @Post('sheets/:period/finalize')
  finalizeSheet(
    @Param('period') period: string,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.finalizeSheet(period, req.user);
  }

  @Post('sheets/:period/reopen')
  reopenSheet(@Param('period') period: string) {
    return this.payrollService.reopenSheet(period);
  }

  @Get('sheets/:period/export')
  async exportMaskedSheet(
    @Param('period') period: string,
    @Res() res: any,
  ) {
    const sheet = await this.payrollService.getAdminSheet(period);
    const { buffer, fileName } =
      await this.exportService.exportAdminMaskedSheet(sheet);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  // --------------------------------------------------- sale profiles

  @Get('profiles')
  listProfiles() {
    return this.payrollService.listProfiles();
  }

  @Put('profiles/:saleId')
  upsertProfile(
    @Param('saleId', ParseIntPipe) saleId: number,
    @Body() dto: UpsertSaleKpiProfileDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.upsertProfile(saleId, dto, req.user);
  }

  // ------------------------------------------- sandbox simulations (fake data)

  @Get('simulations')
  listSandboxSimulations(@Req() req: { user: KpiUser }) {
    return this.payrollService.listSimulations(
      KpiSimulationScope.ADMIN_SANDBOX,
      req.user,
    );
  }

  @Post('simulations')
  saveSandboxSimulation(
    @Body() dto: SaveSimulationScenarioDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.saveSimulation(
      KpiSimulationScope.ADMIN_SANDBOX,
      dto,
      req.user,
    );
  }

  @Patch('simulations/:id')
  updateSandboxSimulation(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSimulationScenarioDto,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.updateSimulation(
      id,
      KpiSimulationScope.ADMIN_SANDBOX,
      dto,
      req.user,
    );
  }

  @Delete('simulations/:id')
  deleteSandboxSimulation(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: { user: KpiUser },
  ) {
    return this.payrollService.deleteSimulation(
      id,
      KpiSimulationScope.ADMIN_SANDBOX,
      req.user,
    );
  }

  @Post('simulations/evaluate')
  evaluateSandbox(@Body() dto: EvaluateSimulationDto) {
    return this.payrollService.evaluateSimulation(dto);
  }
}
