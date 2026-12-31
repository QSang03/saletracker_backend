import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { OnEvent } from '@nestjs/event-emitter';
import { In, Repository } from 'typeorm';
import { SalaryLevelsService } from '../salary_levels/salary_levels.service';
import { SalaryLevelSet } from '../salary_levels/salary_level_set.entity';
import { User } from '../users/user.entity';
import {
  fiscalQuarterOf,
  fiscalQuarterRange,
  fiscalYearOf,
} from '../customer-kpi/nkm-fiscal';
import { vnToday } from '../customer-kpi/vn-date';
import { KpiUser } from '../customer-kpi/kpi-scope.service';
import {
  KpiDefinition,
  ScoringMode,
} from '../customer-kpi/kpi-definition.entity';
import {
  DATA_START_ROW,
  DEFAULT_KPI_COLUMNS,
  DEFAULT_KPI_PARAMS,
  DEFAULT_SALARY_LEVELS_FALLBACK,
  DEFAULT_SAMPLE_SIMULATION_ROWS,
  VISIT_PARAM_SYNC_NOTE,
} from './kpi-payroll.defaults';
import {
  KpiMyPayrollResponse,
  KpiPayrollColumn,
  KpiPayrollParam,
  KpiPayrollRowDto,
  KpiPayrollSheetResponse,
  PayrollFormulaErrorItem,
  PayrollRowInput,
  SalaryLevelEntry,
  normalizeColumnsWithLetters,
} from './kpi-payroll.types';
import { SyncAlertService } from '../sync-alerts/sync-alert.service';
import {
  evaluatePayrollSheet,
  validateTemplateConfig,
} from './kpi-payroll-formula.engine';
import {
  KpiFormulaTemplate,
} from './entities/kpi-formula-template.entity';
import { SaleKpiProfile } from './entities/sale-kpi-profile.entity';
import {
  KpiPayrollSheet,
  KpiPayrollSheetStatus,
  KpiPayrollTemplateSnapshot,
} from './entities/kpi-payroll-sheet.entity';
import { KpiPayrollRow } from './entities/kpi-payroll-row.entity';
import {
  KpiSimulationScenario,
  KpiSimulationScope,
} from './entities/kpi-simulation-scenario.entity';
import { KpiPayrollSyncService } from './kpi-payroll-sync.service';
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

const PERIOD_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Các cột thông số hồ sơ được phép lưu lại sang `sale_kpi_profiles`. */
const PROFILE_MAPPED_KEYS = new Set([
  'seniority_years',
  'education_level',
  'allowance',
]);

@Injectable()
export class KpiPayrollService {
  private readonly logger = new Logger(KpiPayrollService.name);

  constructor(
    @InjectRepository(KpiFormulaTemplate)
    private readonly templateRepo: Repository<KpiFormulaTemplate>,
    @InjectRepository(SaleKpiProfile)
    private readonly profileRepo: Repository<SaleKpiProfile>,
    @InjectRepository(KpiPayrollSheet)
    private readonly sheetRepo: Repository<KpiPayrollSheet>,
    @InjectRepository(KpiPayrollRow)
    private readonly rowRepo: Repository<KpiPayrollRow>,
    @InjectRepository(KpiSimulationScenario)
    private readonly simulationRepo: Repository<KpiSimulationScenario>,
    @InjectRepository(KpiDefinition)
    private readonly kpiDefinitionRepo: Repository<KpiDefinition>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly salaryLevelsService: SalaryLevelsService,
    private readonly syncService: KpiPayrollSyncService,
    private readonly alerts: SyncAlertService,
  ) {}

  // ---------------------------------------------------------------- helpers

  private enrichParamsWithSyncNotes(
    params: KpiPayrollParam[] | undefined | null,
  ): KpiPayrollParam[] {
    return (params ?? []).map((p) =>
      p.key === 'P_VIENG_THAM_TARGET'
        ? { ...p, description: VISIT_PARAM_SYNC_NOTE }
        : p,
    );
  }

  private applyVisitParamTarget(
    params: KpiPayrollParam[] | undefined | null,
    targetValue: number,
  ): { nextParams: KpiPayrollParam[]; changed: boolean } {
    let changed = false;
    const nextParams = (params ?? []).map((p) => {
      if (p.key !== 'P_VIENG_THAM_TARGET') return p;
      if (
        Number(p.value) !== targetValue ||
        p.description !== VISIT_PARAM_SYNC_NOTE
      ) {
        changed = true;
      }
      return {
        ...p,
        value: targetValue,
        description: VISIT_PARAM_SYNC_NOTE,
      };
    });
    return { nextParams, changed };
  }

  private async syncSupportKhachDefinitionFromParams(
    params: KpiPayrollParam[] | undefined | null,
  ): Promise<void> {
    const visitParam = (params ?? []).find(
      (p) => p.key === 'P_VIENG_THAM_TARGET',
    );
    if (!visitParam) return;

    const targetVal = Number(visitParam.value);
    if (!Number.isFinite(targetVal) || targetVal < 1) return;

    const def = await this.kpiDefinitionRepo.findOne({
      where: {
        team_group: 'kinh-doanh',
        key: 'support_khach',
      },
    });
    if (
      def &&
      def.scoring_mode === ScoringMode.BINARY &&
      Number(def.target_value) !== targetVal
    ) {
      def.target_value = targetVal;
      await this.kpiDefinitionRepo.save(def);
    }

    const defaultTemplates = await this.templateRepo.find({
      where: { is_default: true },
    });
    const templatesToUpdate: KpiFormulaTemplate[] = [];
    for (const tpl of defaultTemplates) {
      const { nextParams, changed } = this.applyVisitParamTarget(
        tpl.params_json,
        targetVal,
      );
      if (changed) {
        tpl.params_json = nextParams;
        templatesToUpdate.push(tpl);
      }
    }
    if (templatesToUpdate.length > 0) {
      await this.templateRepo.save(templatesToUpdate);
    }
  }

  private normalizePeriod(period?: string): string {
    const val = (period ?? vnToday().slice(0, 7)).trim();
    if (!PERIOD_REGEX.test(val)) {
      throw new BadRequestException('period phải có định dạng YYYY-MM');
    }
    return val;
  }

  private getQuarterMeta(periodMonth: string) {
    const anchor = `${periodMonth}-01`;
    const fiscalYear = fiscalYearOf(anchor);
    const quarter = fiscalQuarterOf(anchor);
    const range = fiscalQuarterRange(fiscalYear, quarter)!;
    const isQuarterEndMonth = range.to.slice(0, 7) === periodMonth;
    return {
      fiscalYear,
      quarter,
      quarterLabel: range.label,
      quarterFrom: range.from,
      quarterTo: range.to,
      isQuarterEndMonth,
    };
  }

  private async resolveSalaryLevelsForPeriod(
    periodMonth: string,
    explicitSetId?: number | null,
  ): Promise<{
    setId: number | null;
    setName: string | null;
    levels: SalaryLevelEntry[];
  }> {
    let set: SalaryLevelSet | null = null;
    if (explicitSetId) {
      try {
        set = await this.salaryLevelsService.getSet(explicitSetId);
      } catch {
        set = null;
      }
    }
    if (!set) {
      const q = this.getQuarterMeta(periodMonth);
      set = await this.salaryLevelsService.resolveSetForQuarter(
        q.quarterFrom,
        q.quarterTo,
      );
    }
    if (!set || !set.levels?.length) {
      return {
        setId: null,
        setName: 'Mặc định hệ thống (50 bậc chuẩn)',
        levels: DEFAULT_SALARY_LEVELS_FALLBACK,
      };
    }
    return {
      setId: set.id,
      setName: set.name,
      levels: set.levels.map((l) => ({
        level: Number(l.level),
        revenue_threshold: Number(l.revenue_threshold),
        monthly_salary: Number(l.monthly_salary),
      })),
    };
  }

  /** Tự seed mẫu chuẩn 49 cột từ Excel khi hệ thống chưa có template nào. */
  async ensureDefaultTemplate(): Promise<KpiFormulaTemplate> {
    const count = await this.templateRepo.count();
    if (count > 0) {
      const def = await this.templateRepo.findOne({
        where: { is_default: true },
        order: { id: 'ASC' },
      });
      if (def) return def;
      return (await this.templateRepo.find({ order: { id: 'ASC' }, take: 1 }))[0];
    }

    const globalVisitTarget =
      await this.syncService.loadGlobalSupportKhachTarget();
    const initialParams =
      globalVisitTarget !== null
        ? this.applyVisitParamTarget(DEFAULT_KPI_PARAMS, globalVisitTarget)
            .nextParams
        : this.enrichParamsWithSyncNotes(DEFAULT_KPI_PARAMS);

    const created = this.templateRepo.create({
      name: 'Chính sách KPI 2027 (Chuẩn 49 cột)',
      description:
        'Khởi tạo từ file KPI_2027_Thang 12.1.xlsx (tiền mặt quý 0,04%; viếng thăm <20 = 0đ; thu hồi Key quý 3 tháng).',
      effective_from: '2026-01-01',
      effective_to: '2027-12-31',
      salary_level_set_id: null,
      params_json: initialParams,
      columns_json: DEFAULT_KPI_COLUMNS,
      is_default: true,
    });
    return this.templateRepo.save(created);
  }

  private async resolveTemplateForPeriod(
    periodMonth: string,
  ): Promise<KpiFormulaTemplate> {
    await this.ensureDefaultTemplate();
    const monthStart = `${periodMonth}-01`;
    const active = await this.templateRepo
      .createQueryBuilder('t')
      .where('t.effective_from <= :d', { d: monthStart })
      .andWhere('t.effective_to >= :d', { d: monthStart })
      .orderBy('t.is_default', 'DESC')
      .addOrderBy('t.effective_from', 'DESC')
      .addOrderBy('t.id', 'DESC')
      .getOne();
    if (active) return active;
    return this.ensureDefaultTemplate();
  }

  private mergeRowInputs(
    row: KpiPayrollRow,
    isQuarterSettlementDefault: boolean,
  ): Record<string, string | number | null> {
    const synced = row.synced_inputs_json ?? {};
    const manual = row.manual_inputs_json ?? {};
    const merged: Record<string, string | number | null> = {
      ...synced,
      employee_code: row.employee_code,
      full_name: row.full_name,
      team_name: row.team_name,
    };

    if (merged.is_quarter_settlement == null) {
      merged.is_quarter_settlement = isQuarterSettlementDefault ? 1 : 0;
    }

    for (const [k, v] of Object.entries(manual)) {
      if (v !== undefined && v !== null && v !== '') {
        merged[k] = v;
      }
    }

    if (!row.level_is_overridden) {
      merged.level = row.auto_level;
    }

    return merged;
  }

  private async recalculateAndSaveSheet(
    sheet: KpiPayrollSheet,
    rows: KpiPayrollRow[],
    snapshot: KpiPayrollTemplateSnapshot,
    salaryLevels: SalaryLevelEntry[],
  ): Promise<KpiPayrollSheetResponse> {
    // Kỳ đã chốt: chỉ trả lại đúng số đã lưu, KHÔNG tính lại/ghi đè.
    if (sheet.status === KpiPayrollSheetStatus.FINALIZED) {
      return this.buildFinalizedSheetDto(sheet, rows, snapshot, salaryLevels);
    }
    const columns = normalizeColumnsWithLetters(snapshot.columns);
    const params = this.enrichParamsWithSyncNotes(snapshot.params);

    const evalInputs: PayrollRowInput[] = rows.map((r, idx) => {
      const synced = r.synced_inputs_json ?? {};
      const isTelesale =
        synced.__is_telesale === 1 || synced.__is_telesale === '1';
      const isSaleAdmin =
        synced.__is_sale_admin === 1 || synced.__is_sale_admin === '1';
      const rawSaleTarget = synced.__sale_visit_target;
      const saleVisitTarget =
        rawSaleTarget !== undefined &&
        rawSaleTarget !== null &&
        rawSaleTarget !== '' &&
        Number.isFinite(Number(rawSaleTarget))
          ? Number(rawSaleTarget)
          : null;
      return {
        rowIndex: idx,
        saleId: r.sale_id,
        values: this.mergeRowInputs(r, sheet.is_quarter_settlement),
        cellFormulaOverrides: r.cell_formula_overrides_json ?? {},
        isTelesale,
        isSaleAdmin,
        saleVisitTarget,
      };
    });

    const evalResult = evaluatePayrollSheet({
      columns,
      params,
      salaryLevels,
      rows: evalInputs,
    });

    const evalBySale = new Map(evalResult.rows.map((r) => [r.saleId, r]));
    for (const row of rows) {
      const ev = evalBySale.get(row.sale_id);
      if (!ev) continue;
      row.computed_values_json = ev.computedValues;
      row.applied_formulas_json = ev.appliedFormulas;
      row.formula_errors_json =
        Object.keys(ev.errors).length > 0 ? ev.errors : null;
    }

    if (rows.length > 0) {
      await this.rowRepo.save(rows);
    }

    const qMeta = this.getQuarterMeta(sheet.period_month);
    const rowDtos: KpiPayrollRowDto[] = rows.map((r, idx) => ({
      id: r.id,
      saleId: r.sale_id,
      rowNumber: DATA_START_ROW + idx,
      employeeCode: r.employee_code,
      fullName: r.full_name,
      teamName: r.team_name,
      autoLevel: r.auto_level,
      levelIsOverridden: r.level_is_overridden,
      levelOverrideNote: r.level_override_note,
      syncedInputs: r.synced_inputs_json ?? {},
      manualInputs: r.manual_inputs_json ?? {},
      cellFormulaOverrides: r.cell_formula_overrides_json ?? {},
      computedValues: r.computed_values_json ?? {},
      appliedFormulas: r.applied_formulas_json ?? {},
      formulaErrors: r.formula_errors_json ?? {},
      syncedAt: r.synced_at ? r.synced_at.toISOString() : null,
    }));

    const latestRevenueDate = await this.syncService.loadLatestRevenueDate(
      sheet.period_month,
    );

    return {
      id: sheet.id,
      periodMonth: sheet.period_month,
      fiscalYear: sheet.fiscal_year,
      quarter: sheet.quarter,
      quarterLabel: qMeta.quarterLabel,
      isQuarterSettlement: sheet.is_quarter_settlement,
      status: sheet.status,
      templateId: snapshot.templateId,
      templateName: snapshot.templateName,
      salaryLevelSetId: snapshot.salaryLevelSetId,
      salaryLevelSetName: snapshot.salaryLevelSetName,
      params,
      columns,
      salaryLevels,
      rows: rowDtos,
      totals: evalResult.totals,
      formulaErrors: evalResult.formulaErrors,
      maskedColumnKeys: [],
      privacyMode: 'full_unmasked',
      lastSyncedAt: sheet.last_synced_at
        ? sheet.last_synced_at.toISOString()
        : null,
      latestRevenueDate,
      finalizedAt: sheet.finalized_at
        ? sheet.finalized_at.toISOString()
        : null,
      finalizedBy: sheet.finalized_by ?? null,
    };
  }

  /**
   * DTO cho kỳ đã chốt — đọc lại computed_values đã lưu, không chạy lại công
   * thức và không ghi DB (tránh số liệu đã chốt bị thay đổi khi engine đổi).
   */
  private async buildFinalizedSheetDto(
    sheet: KpiPayrollSheet,
    rows: KpiPayrollRow[],
    snapshot: KpiPayrollTemplateSnapshot,
    salaryLevels: SalaryLevelEntry[],
  ): Promise<KpiPayrollSheetResponse> {
    const columns = normalizeColumnsWithLetters(snapshot.columns);
    const params = this.enrichParamsWithSyncNotes(snapshot.params);
    const qMeta = this.getQuarterMeta(sheet.period_month);
    const rowDtos: KpiPayrollRowDto[] = rows.map((r, idx) => ({
      id: r.id,
      saleId: r.sale_id,
      rowNumber: DATA_START_ROW + idx,
      employeeCode: r.employee_code,
      fullName: r.full_name,
      teamName: r.team_name,
      autoLevel: r.auto_level,
      levelIsOverridden: r.level_is_overridden,
      levelOverrideNote: r.level_override_note,
      syncedInputs: r.synced_inputs_json ?? {},
      manualInputs: r.manual_inputs_json ?? {},
      cellFormulaOverrides: r.cell_formula_overrides_json ?? {},
      computedValues: r.computed_values_json ?? {},
      appliedFormulas: r.applied_formulas_json ?? {},
      formulaErrors: r.formula_errors_json ?? {},
      syncedAt: r.synced_at ? r.synced_at.toISOString() : null,
    }));

    const totals: Record<string, number | null> = {};
    for (const col of columns) {
      if (!col.summable) continue;
      let sum = 0;
      for (const row of rowDtos) {
        const value = row.computedValues[col.key];
        const num =
          typeof value === 'number'
            ? value
            : typeof value === 'string' && value.trim() !== ''
              ? Number(value)
              : NaN;
        if (Number.isFinite(num)) sum += num;
      }
      totals[col.key] = sum;
    }

    const letterByKey = new Map(columns.map((col) => [col.key, col.colLetter]));
    const formulaErrors: PayrollFormulaErrorItem[] = [];
    for (const row of rowDtos) {
      for (const [key, error] of Object.entries(row.formulaErrors ?? {})) {
        formulaErrors.push({
          rowNumber: row.rowNumber,
          colKey: key,
          colLetter: letterByKey.get(key) ?? key,
          error: String(error),
        });
      }
    }

    const latestRevenueDate = await this.syncService.loadLatestRevenueDate(
      sheet.period_month,
    );

    return {
      id: sheet.id,
      periodMonth: sheet.period_month,
      fiscalYear: sheet.fiscal_year,
      quarter: sheet.quarter,
      quarterLabel: qMeta.quarterLabel,
      isQuarterSettlement: sheet.is_quarter_settlement,
      status: sheet.status,
      templateId: snapshot.templateId,
      templateName: snapshot.templateName,
      salaryLevelSetId: snapshot.salaryLevelSetId,
      salaryLevelSetName: snapshot.salaryLevelSetName,
      params,
      columns,
      salaryLevels,
      rows: rowDtos,
      totals,
      formulaErrors,
      maskedColumnKeys: [],
      privacyMode: 'full_unmasked',
      lastSyncedAt: sheet.last_synced_at
        ? sheet.last_synced_at.toISOString()
        : null,
      latestRevenueDate,
      finalizedAt: sheet.finalized_at
        ? sheet.finalized_at.toISOString()
        : null,
      finalizedBy: sheet.finalized_by ?? null,
    };
  }

  private async buildSheetDtoFromStoredRows(
    sheet: KpiPayrollSheet,
    rows: KpiPayrollRow[],
  ): Promise<KpiPayrollSheetResponse> {
    const snapshot = await this.ensureSheetSnapshot(sheet);
    const salaryLevels =
      sheet.salary_levels_snapshot_json ??
      (
        await this.resolveSalaryLevelsForPeriod(
          sheet.period_month,
          snapshot.salaryLevelSetId,
        )
      ).levels;
    return this.recalculateAndSaveSheet(sheet, rows, snapshot, salaryLevels);
  }

  private async ensureSheetSnapshot(
    sheet: KpiPayrollSheet,
  ): Promise<KpiPayrollTemplateSnapshot> {
    if (sheet.template_snapshot_json) {
      return {
        ...sheet.template_snapshot_json,
        params: this.enrichParamsWithSyncNotes(
          sheet.template_snapshot_json.params,
        ),
        columns: normalizeColumnsWithLetters(
          sheet.template_snapshot_json.columns,
        ),
      };
    }
    const tpl = sheet.template_id
      ? await this.templateRepo.findOne({ where: { id: sheet.template_id } })
      : await this.resolveTemplateForPeriod(sheet.period_month);
    const resolvedTpl = tpl ?? (await this.ensureDefaultTemplate());
    const levelsInfo = await this.resolveSalaryLevelsForPeriod(
      sheet.period_month,
      resolvedTpl.salary_level_set_id,
    );
    const snapshot: KpiPayrollTemplateSnapshot = {
      templateId: resolvedTpl.id,
      templateName: resolvedTpl.name,
      salaryLevelSetId: levelsInfo.setId,
      salaryLevelSetName: levelsInfo.setName,
      params: this.enrichParamsWithSyncNotes(resolvedTpl.params_json),
      columns: normalizeColumnsWithLetters(resolvedTpl.columns_json),
    };
    sheet.template_id = resolvedTpl.id;
    sheet.template_snapshot_json = snapshot;
    sheet.salary_levels_snapshot_json = levelsInfo.levels;
    await this.sheetRepo.save(sheet);
    return snapshot;
  }

  private async getOrCreateSheetEntity(
    periodMonth: string,
  ): Promise<KpiPayrollSheet> {
    let sheet = await this.sheetRepo.findOne({
      where: { period_month: periodMonth },
    });
    if (sheet) return sheet;

    const q = this.getQuarterMeta(periodMonth);
    const tpl = await this.resolveTemplateForPeriod(periodMonth);
    const levelsInfo = await this.resolveSalaryLevelsForPeriod(
      periodMonth,
      tpl.salary_level_set_id,
    );

    sheet = this.sheetRepo.create({
      period_month: periodMonth,
      fiscal_year: q.fiscalYear,
      quarter: q.quarter,
      is_quarter_settlement: q.isQuarterEndMonth,
      status: KpiPayrollSheetStatus.DRAFT,
      template_id: tpl.id,
      template_snapshot_json: {
        templateId: tpl.id,
        templateName: tpl.name,
        salaryLevelSetId: levelsInfo.setId,
        salaryLevelSetName: levelsInfo.setName,
        params: this.enrichParamsWithSyncNotes(tpl.params_json),
        columns: normalizeColumnsWithLetters(tpl.columns_json),
      },
      salary_levels_snapshot_json: levelsInfo.levels,
    });
    return this.sheetRepo.save(sheet);
  }

  // --------------------------------------------------- defaults & templates

  getDefaults() {
    return {
      dataStartRow: DATA_START_ROW,
      params: this.enrichParamsWithSyncNotes(DEFAULT_KPI_PARAMS),
      columns: DEFAULT_KPI_COLUMNS,
      salaryLevelsFallback: DEFAULT_SALARY_LEVELS_FALLBACK,
      sampleSimulationRows: DEFAULT_SAMPLE_SIMULATION_ROWS,
    };
  }

  async listTemplates(): Promise<KpiFormulaTemplate[]> {
    await this.ensureDefaultTemplate();
    const list = await this.templateRepo.find({
      order: { is_default: 'DESC', effective_from: 'DESC', id: 'DESC' },
    });
    return list.map((tpl) => ({
      ...tpl,
      params_json: this.enrichParamsWithSyncNotes(tpl.params_json),
      columns_json: normalizeColumnsWithLetters(tpl.columns_json),
    }));
  }

  async getTemplate(id: number): Promise<KpiFormulaTemplate> {
    const tpl = await this.templateRepo.findOne({ where: { id } });
    if (!tpl) throw new NotFoundException('Không tìm thấy bộ công thức KPI');
    tpl.params_json = this.enrichParamsWithSyncNotes(tpl.params_json);
    tpl.columns_json = normalizeColumnsWithLetters(tpl.columns_json);
    return tpl;
  }

  async validateTemplate(dto: ValidateFormulaTemplateDto) {
    const levels = dto.salary_levels?.length
      ? dto.salary_levels
      : (
          await this.resolveSalaryLevelsForPeriod(
            vnToday().slice(0, 7),
            dto.salary_level_set_id,
          )
        ).levels;
    return validateTemplateConfig(
      normalizeColumnsWithLetters(dto.columns),
      dto.params,
      levels,
    );
  }

  async createTemplate(
    dto: CreateFormulaTemplateDto,
    user: KpiUser,
  ): Promise<KpiFormulaTemplate> {
    if (dto.effective_from > dto.effective_to) {
      throw new BadRequestException('effective_from phải <= effective_to');
    }
    const columns = normalizeColumnsWithLetters(dto.columns);
    const levels = (
      await this.resolveSalaryLevelsForPeriod(
        dto.effective_from.slice(0, 7),
        dto.salary_level_set_id,
      )
    ).levels;
    const validation = validateTemplateConfig(columns, dto.params, levels);
    if (!validation.valid) {
      throw new BadRequestException({
        message: 'Công thức có lỗi cú pháp / tham chiếu',
        errors: validation.errors,
      });
    }

    if (dto.is_default) {
      await this.templateRepo.update({}, { is_default: false });
    }

    const enrichedParams = this.enrichParamsWithSyncNotes(dto.params);
    const created = this.templateRepo.create({
      name: dto.name.trim(),
      description: dto.description ?? null,
      effective_from: dto.effective_from,
      effective_to: dto.effective_to,
      salary_level_set_id: dto.salary_level_set_id ?? null,
      params_json: enrichedParams,
      columns_json: columns,
      is_default: !!dto.is_default,
      created_by: user?.id ? Number(user.id) : null,
      updated_by: user?.id ? Number(user.id) : null,
    });
    const saved = await this.templateRepo.save(created);
    if (saved.is_default) {
      await this.syncSupportKhachDefinitionFromParams(saved.params_json);
    }
    return saved;
  }

  async updateTemplate(
    id: number,
    dto: UpdateFormulaTemplateDto,
    user: KpiUser,
  ): Promise<KpiFormulaTemplate> {
    const tpl = await this.getTemplate(id);
    const nextFrom = dto.effective_from ?? tpl.effective_from;
    const nextTo = dto.effective_to ?? tpl.effective_to;
    if (nextFrom > nextTo) {
      throw new BadRequestException('effective_from phải <= effective_to');
    }
    const nextParams = dto.params ?? tpl.params_json;
    const nextColumns = normalizeColumnsWithLetters(
      dto.columns ?? tpl.columns_json,
    );
    const nextSetId =
      dto.salary_level_set_id !== undefined
        ? dto.salary_level_set_id
        : tpl.salary_level_set_id;

    const levels = (
      await this.resolveSalaryLevelsForPeriod(nextFrom.slice(0, 7), nextSetId)
    ).levels;
    const validation = validateTemplateConfig(nextColumns, nextParams, levels);
    if (!validation.valid) {
      throw new BadRequestException({
        message: 'Công thức có lỗi cú pháp / tham chiếu',
        errors: validation.errors,
      });
    }

    if (dto.is_default) {
      await this.templateRepo.update({}, { is_default: false });
    }

    tpl.name = dto.name ? dto.name.trim() : tpl.name;
    tpl.description =
      dto.description !== undefined ? dto.description : tpl.description;
    tpl.effective_from = nextFrom;
    tpl.effective_to = nextTo;
    tpl.salary_level_set_id = nextSetId;
    tpl.params_json = this.enrichParamsWithSyncNotes(nextParams);
    tpl.columns_json = nextColumns;
    if (dto.is_default !== undefined) tpl.is_default = dto.is_default;
    tpl.updated_by = user?.id ? Number(user.id) : null;

    const saved = await this.templateRepo.save(tpl);
    if (saved.is_default && (dto.params !== undefined || dto.is_default)) {
      await this.syncSupportKhachDefinitionFromParams(saved.params_json);
    }
    return saved;
  }

  async deleteTemplate(id: number): Promise<{ success: true }> {
    const tpl = await this.getTemplate(id);
    const total = await this.templateRepo.count();
    if (total <= 1) {
      throw new BadRequestException('Không thể xóa bộ công thức cuối cùng');
    }
    await this.templateRepo.remove(tpl);
    return { success: true };
  }

  // ---------------------------------------------- Admin Official Sheets

  async listSheets() {
    const sheets = await this.sheetRepo.find({
      order: { period_month: 'DESC' },
    });
    return sheets.map((s) => ({
      id: s.id,
      periodMonth: s.period_month,
      fiscalYear: s.fiscal_year,
      quarter: s.quarter,
      quarterLabel: this.getQuarterMeta(s.period_month).quarterLabel,
      isQuarterSettlement: s.is_quarter_settlement,
      status: s.status,
      templateId: s.template_id,
      templateName: s.template_snapshot_json?.templateName ?? null,
      lastSyncedAt: s.last_synced_at ? s.last_synced_at.toISOString() : null,
      finalizedAt: s.finalized_at ? s.finalized_at.toISOString() : null,
    }));
  }

  private async refreshDraftRowTeamNames(
    sheet: KpiPayrollSheet,
    rows: KpiPayrollRow[],
  ): Promise<void> {
    if (sheet.status !== KpiPayrollSheetStatus.DRAFT || rows.length === 0) {
      return;
    }
    const liveTeams = await this.syncService.loadLiveTeamNames(
      rows.map((r) => r.sale_id),
    );
    const dirtyRows: KpiPayrollRow[] = [];
    for (const row of rows) {
      if (!liveTeams.has(row.sale_id)) continue;
      const nextTeam = liveTeams.get(row.sale_id) ?? null;
      if (row.team_name !== nextTeam) {
        row.team_name = nextTeam;
        row.synced_inputs_json = {
          ...(row.synced_inputs_json ?? {}),
          team_name: nextTeam,
        };
        dirtyRows.push(row);
      }
    }
    if (dirtyRows.length > 0) {
      await this.rowRepo.save(dirtyRows);
    }
  }

  async getAdminSheet(period?: string): Promise<KpiPayrollSheetResponse> {
    const periodMonth = this.normalizePeriod(period);
    const sheet = await this.getOrCreateSheetEntity(periodMonth);
    let rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });

    if (rows.length === 0 && sheet.status === KpiPayrollSheetStatus.DRAFT) {
      // Auto-sync on first view of a fresh period so Admin immediately has employees & synced numbers
      return this.syncAdminSheet(periodMonth);
    }

    await this.refreshDraftRowTeamNames(sheet, rows);
    return this.buildSheetDtoFromStoredRows(sheet, rows);
  }

  // -------------------------------------- Team Read-Only Views (Manager / PM)

  private async resolveTeamPayrollScope(
    user: KpiUser | null | undefined,
  ): Promise<number[] | undefined> {
    if (!user?.id) {
      throw new ForbiddenException('Không xác định được người dùng');
    }
    const viewerId = Number(user.id);
    const roles = (user.roles ?? []).map((role) =>
      (typeof role === 'string' ? role : (role?.name ?? '')).toLowerCase(),
    );

    if (
      roles.includes('admin') ||
      roles.includes('pm-khach-hang') ||
      roles.includes('view')
    ) {
      return undefined;
    }

    const isManager =
      roles.includes('manager') || roles.some((r) => r.startsWith('manager-'));
    if (!isManager) {
      throw new ForbiddenException(
        'Chỉ Admin, PM Khách hàng, role View hoặc Quản lý phòng ban được xem bảng KPI nhân sự',
      );
    }

    const dbUser = await this.userRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.departments', 'd')
      .where('u.id = :id', { id: viewerId })
      .andWhere('u.deletedAt IS NULL')
      .getOne();

    const depts = dbUser?.departments ?? user.departments ?? [];
    const departmentIds = depts
      .filter(
        (d: any) =>
          d?.server_ip &&
          String(d.server_ip).trim() !== '' &&
          !d.deletedAt &&
          typeof d?.id === 'number',
      )
      .map((d: any) => Number(d.id));

    if (departmentIds.length === 0) {
      return [viewerId];
    }

    const deptUsers = await this.userRepo
      .createQueryBuilder('u')
      .innerJoin('u.departments', 'd')
      .select('u.id', 'id')
      .where('d.id IN (:...departmentIds)', { departmentIds })
      .andWhere('u.deletedAt IS NULL')
      .getRawMany<{ id: number | string }>();

    const idSet = new Set<number>();
    if (dbUser) idSet.add(viewerId);
    for (const row of deptUsers) {
      const uid = Number(row.id);
      if (uid) idSet.add(uid);
    }
    return [...idSet];
  }

  async listTeamSheets(user: KpiUser) {
    await this.resolveTeamPayrollScope(user);
    return this.listSheets();
  }

  async getTeamSheet(
    period: string | undefined,
    user: KpiUser,
  ): Promise<KpiPayrollSheetResponse> {
    const scopedSaleIds = await this.resolveTeamPayrollScope(user);
    const periodMonth = this.normalizePeriod(period);
    const sheet = await this.sheetRepo.findOne({
      where: { period_month: periodMonth },
    });

    if (!sheet) {
      const qMeta = this.getQuarterMeta(periodMonth);
      const tpl = await this.resolveTemplateForPeriod(periodMonth);
      const levelsInfo = await this.resolveSalaryLevelsForPeriod(
        periodMonth,
        tpl.salary_level_set_id,
      );
      const columns = normalizeColumnsWithLetters(tpl.columns_json);
      const totals: Record<string, number | null> = {};
      for (const col of columns) {
        if (col.summable) totals[col.key] = 0;
      }
      return {
        id: 0,
        periodMonth,
        fiscalYear: qMeta.fiscalYear,
        quarter: qMeta.quarter,
        quarterLabel: qMeta.quarterLabel,
        isQuarterSettlement: qMeta.isQuarterEndMonth,
        status: KpiPayrollSheetStatus.DRAFT,
        templateId: tpl.id,
        templateName: tpl.name,
        salaryLevelSetId: levelsInfo.setId,
        salaryLevelSetName: levelsInfo.setName,
        params: this.enrichParamsWithSyncNotes(tpl.params_json),
        columns,
        salaryLevels: levelsInfo.levels,
        rows: [],
        totals,
        formulaErrors: [],
        maskedColumnKeys: [],
        privacyMode: 'full_unmasked',
        lastSyncedAt: null,
        latestRevenueDate:
          await this.syncService.loadLatestRevenueDate(periodMonth),
        finalizedAt: null,
        finalizedBy: null,
      };
    }

    const rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });

    await this.refreshDraftRowTeamNames(sheet, rows);
    const fullDto = await this.buildSheetDtoFromStoredRows(sheet, rows);

    if (scopedSaleIds === undefined) {
      return fullDto;
    }

    const scopedSet = new Set(scopedSaleIds);
    const scopedRows = fullDto.rows.filter((r) => scopedSet.has(r.saleId));
    const scopedRowNumbers = new Set(scopedRows.map((r) => r.rowNumber));
    const scopedFormulaErrors = fullDto.formulaErrors.filter((e) =>
      scopedRowNumbers.has(e.rowNumber),
    );
    const scopedTotals: Record<string, number | null> = {};
    for (const col of fullDto.columns) {
      if (!col.summable) continue;
      let sum = 0;
      for (const r of scopedRows) {
        const val = r.computedValues[col.key];
        if (typeof val === 'number' && Number.isFinite(val)) {
          sum += val;
        }
      }
      scopedTotals[col.key] = sum;
    }

    return {
      ...fullDto,
      rows: scopedRows,
      totals: scopedTotals,
      formulaErrors: scopedFormulaErrors,
      privacyMode: 'full_unmasked',
    };
  }

  /**
   * Nhập/xóa Lương cố định cho nhân sự Sale Admin (Admin hoặc Quản lý phòng
   * có phạm vi sale). Chỉ áp dụng cho kỳ Bản nháp.
   */
  async updateTeamFixedSalary(
    period: string | undefined,
    saleId: number,
    fixedSalary: number | null,
    user: KpiUser,
  ): Promise<KpiPayrollSheetResponse> {
    const roles = (user?.roles ?? [])
      .map((role) =>
        (typeof role === 'string' ? role : (role?.name ?? '')).toLowerCase(),
      )
      .filter(Boolean);
    const isAdmin = roles.includes('admin');
    const isManager =
      roles.includes('manager') ||
      roles.some((role) => role.startsWith('manager-'));
    if (!isAdmin && !isManager) {
      throw new ForbiddenException(
        'Chỉ Admin hoặc Quản lý phòng được nhập lương cố định',
      );
    }
    const periodMonth = this.normalizePeriod(period);
    const scopedSaleIds = await this.resolveTeamPayrollScope(user);
    if (
      scopedSaleIds !== undefined &&
      !scopedSaleIds.includes(Number(saleId))
    ) {
      throw new ForbiddenException(
        'Nhân sự không thuộc phạm vi phòng ban bạn quản lý',
      );
    }
    const sheet = await this.sheetRepo.findOne({
      where: { period_month: periodMonth },
    });
    if (!sheet) {
      throw new NotFoundException(`Không tìm thấy bảng lương kỳ ${periodMonth}`);
    }
    if (sheet.status === KpiPayrollSheetStatus.FINALIZED) {
      throw new BadRequestException(
        `Kỳ ${periodMonth} đã chốt — cần mở lại trước khi sửa lương cố định.`,
      );
    }
    const rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });
    const targetRow = rows.find((row) => Number(row.sale_id) === Number(saleId));
    if (!targetRow) {
      throw new NotFoundException(
        `Không tìm thấy nhân sự saleId=${saleId} trong kỳ ${periodMonth}`,
      );
    }
    const synced = targetRow.synced_inputs_json ?? {};
    const isSaleAdmin =
      synced.__is_sale_admin === 1 || synced.__is_sale_admin === '1';
    if (!isSaleAdmin) {
      throw new BadRequestException(
        'Chỉ nhập lương cố định cho nhân sự được đánh dấu Sale Admin',
      );
    }
    const manual = { ...(targetRow.manual_inputs_json ?? {}) };
    if (fixedSalary === null || fixedSalary === undefined) {
      delete manual.fixed_salary;
    } else {
      const amount = Number(fixedSalary);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new BadRequestException('Lương cố định phải là số >= 0');
      }
      manual.fixed_salary = amount;
    }
    targetRow.manual_inputs_json = manual;
    await this.rowRepo.save(targetRow);
    return this.getTeamSheet(periodMonth, user);
  }

  async syncAdminSheet(period?: string): Promise<KpiPayrollSheetResponse> {
    const periodMonth = this.normalizePeriod(period);
    return this.alerts.runSync(
      {
        jobKey: 'kpi_payroll.sync',
        jobName: 'Đồng bộ bảng lương KPI',
        refKey: periodMonth,
      },
      () => this.syncAdminSheetInternal(periodMonth),
    );
  }

  private async syncAdminSheetInternal(
    periodMonth: string,
  ): Promise<KpiPayrollSheetResponse> {
    const sheet = await this.getOrCreateSheetEntity(periodMonth);
    if (sheet.status === KpiPayrollSheetStatus.FINALIZED) {
      throw new BadRequestException(
        `Kỳ ${periodMonth} đã chốt (${KpiPayrollSheetStatus.FINALIZED}) — cần mở lại trước khi đồng bộ.`,
      );
    }

    const snapshot = await this.ensureSheetSnapshot(sheet);
    const levelsInfo = await this.resolveSalaryLevelsForPeriod(
      periodMonth,
      snapshot.salaryLevelSetId,
    );
    snapshot.salaryLevelSetId = levelsInfo.setId;
    snapshot.salaryLevelSetName = levelsInfo.setName;
    sheet.template_snapshot_json = snapshot;
    sheet.salary_levels_snapshot_json = levelsInfo.levels;

    const syncedData = await this.syncService.collectSystemInputsForMonth(
      periodMonth,
      levelsInfo.levels,
    );

    const existingRows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
    });
    const existingBySale = new Map(existingRows.map((r) => [r.sale_id, r]));

    const now = new Date();
    const updatedRows: KpiPayrollRow[] = [];

    for (const item of syncedData) {
      let row = existingBySale.get(item.saleId);
      const profile = item.profile;

      if (!row) {
        const manualInputs: Record<string, string | number | null> = {
          seniority_years: profile ? Number(profile.seniority_years) || 0 : 0,
          education_level: profile?.education_level ?? null,
          allowance: profile ? Number(profile.default_allowance) || 0 : 0,
          is_quarter_settlement: sheet.is_quarter_settlement ? 1 : 0,
        };
        let levelIsOverridden = false;
        let levelOverrideNote: string | null = null;
        if (profile?.level_override != null) {
          manualInputs.level = Number(profile.level_override);
          levelIsOverridden = true;
          levelOverrideNote = profile.level_override_note ?? null;
        }
        row = this.rowRepo.create({
          sheet_id: sheet.id,
          sale_id: item.saleId,
          employee_code: item.employeeCode,
          full_name: item.fullName,
          team_name: item.teamName,
          auto_level: item.autoLevel,
          level_is_overridden: levelIsOverridden,
          level_override_note: levelOverrideNote,
          synced_inputs_json: item.syncedInputs,
          manual_inputs_json: manualInputs,
          cell_formula_overrides_json: {},
          computed_values_json: {},
          applied_formulas_json: {},
          synced_at: now,
        });
      } else {
        row.employee_code = item.employeeCode;
        row.full_name = item.fullName;
        row.team_name = item.teamName;
        row.auto_level = item.autoLevel;
        row.synced_inputs_json = item.syncedInputs;
        row.synced_at = now;
        if (profile) {
          const manual = { ...(row.manual_inputs_json ?? {}) };
          if (
            (manual.seniority_years == null ||
              Number(manual.seniority_years) === 0) &&
            Number(profile.seniority_years) > 0
          ) {
            manual.seniority_years = Number(profile.seniority_years);
          }
          if (!manual.education_level && profile.education_level) {
            manual.education_level = profile.education_level;
          }
          if (
            (manual.allowance == null || Number(manual.allowance) === 0) &&
            Number(profile.default_allowance) > 0
          ) {
            manual.allowance = Number(profile.default_allowance);
          }
          if (!row.level_is_overridden && profile.level_override != null) {
            manual.level = Number(profile.level_override);
            row.level_is_overridden = true;
            row.level_override_note = profile.level_override_note ?? null;
          }
          row.manual_inputs_json = manual;
        }
      }
      updatedRows.push(row);
    }

    // Keep any rows that existed before even if assignments changed
    const syncedSaleSet = new Set(syncedData.map((d) => d.saleId));
    for (const oldRow of existingRows) {
      if (!syncedSaleSet.has(oldRow.sale_id)) {
        updatedRows.push(oldRow);
      }
    }

    updatedRows.sort((a, b) => a.employee_code.localeCompare(b.employee_code));
    sheet.last_synced_at = now;
    await this.sheetRepo.save(sheet);

    const dto = await this.recalculateAndSaveSheet(
      sheet,
      updatedRows,
      snapshot,
      levelsInfo.levels,
    );
    return dto;
  }

  async updateAdminRow(
    period: string,
    saleId: number,
    dto: UpdatePayrollRowDto,
    user: KpiUser,
  ): Promise<KpiPayrollSheetResponse> {
    const periodMonth = this.normalizePeriod(period);
    const sheet = await this.getOrCreateSheetEntity(periodMonth);
    if (sheet.status === KpiPayrollSheetStatus.FINALIZED) {
      throw new BadRequestException(
        `Kỳ ${periodMonth} đã chốt — không thể chỉnh sửa trước khi mở lại.`,
      );
    }

    const rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });
    const targetRow = rows.find((r) => r.sale_id === saleId);
    if (!targetRow) {
      throw new NotFoundException(
        `Không tìm thấy nhân sự saleId=${saleId} trong kỳ ${periodMonth}`,
      );
    }

    const manual = { ...(targetRow.manual_inputs_json ?? {}) };

    if (dto.revertLevelOverride) {
      delete manual.level;
      targetRow.level_is_overridden = false;
      targetRow.level_override_note = null;
    }

    if (dto.manualInputs) {
      for (const [key, val] of Object.entries(dto.manualInputs)) {
        if (key === 'level') {
          if (val === null || val === '') {
            delete manual.level;
            targetRow.level_is_overridden = false;
            targetRow.level_override_note = null;
          } else {
            const lvlNum = Math.round(Number(val));
            if (!Number.isFinite(lvlNum) || lvlNum < 1) {
              throw new BadRequestException('Level ghi đè phải là số nguyên >= 1');
            }
            manual.level = lvlNum;
            targetRow.level_is_overridden = true;
            if (dto.levelOverrideNote !== undefined) {
              targetRow.level_override_note = dto.levelOverrideNote;
            }
          }
          continue;
        }

        if (val === null || val === '') {
          delete manual[key];
        } else {
          manual[key] = val;
        }
      }
    }

    if (dto.levelOverrideNote !== undefined && targetRow.level_is_overridden) {
      targetRow.level_override_note = dto.levelOverrideNote;
    }

    targetRow.manual_inputs_json = manual;

    if (dto.cellFormulaOverrides) {
      const overrides = { ...(targetRow.cell_formula_overrides_json ?? {}) };
      for (const [key, formula] of Object.entries(dto.cellFormulaOverrides)) {
        if (formula === null || String(formula).trim() === '') {
          delete overrides[key];
        } else {
          overrides[key] = String(formula).trim();
        }
      }
      targetRow.cell_formula_overrides_json = overrides;
    }

    await this.rowRepo.save(targetRow);

    if (dto.saveToProfile) {
      await this.syncRowManualsToProfile(targetRow, user);
    }

    const fullDto = await this.buildSheetDtoFromStoredRows(sheet, rows);
    return fullDto;
  }

  private async syncRowManualsToProfile(
    row: KpiPayrollRow,
    user: KpiUser,
  ): Promise<void> {
    let profile = await this.profileRepo.findOne({
      where: { sale_id: row.sale_id },
    });
    if (!profile) {
      profile = this.profileRepo.create({ sale_id: row.sale_id });
    }
    const manual = row.manual_inputs_json ?? {};
    if ('seniority_years' in manual) {
      profile.seniority_years = Number(manual.seniority_years) || 0;
    }
    if ('education_level' in manual) {
      profile.education_level = manual.education_level
        ? String(manual.education_level)
        : null;
    }
    if ('allowance' in manual) {
      profile.default_allowance = Number(manual.allowance) || 0;
    }
    profile.level_override = row.level_is_overridden
      ? Number(manual.level) || null
      : null;
    profile.level_override_note = row.level_is_overridden
      ? row.level_override_note
      : null;
    profile.updated_by = user?.id ? Number(user.id) : null;
    await this.profileRepo.save(profile);
  }

  async updateSheetConfig(
    period: string,
    dto: UpdateSheetConfigDto,
  ): Promise<KpiPayrollSheetResponse> {
    const periodMonth = this.normalizePeriod(period);
    const sheet = await this.getOrCreateSheetEntity(periodMonth);
    if (sheet.status === KpiPayrollSheetStatus.FINALIZED) {
      throw new BadRequestException(
        `Kỳ ${periodMonth} đã chốt — cần mở lại trước khi sửa cấu hình.`,
      );
    }

    const snapshot = await this.ensureSheetSnapshot(sheet);

    if (dto.templateId !== undefined) {
      const tpl = await this.getTemplate(dto.templateId);
      snapshot.templateId = tpl.id;
      snapshot.templateName = tpl.name;
      snapshot.params = tpl.params_json;
      snapshot.columns = normalizeColumnsWithLetters(tpl.columns_json);
      if (dto.salaryLevelSetId === undefined) {
        snapshot.salaryLevelSetId = tpl.salary_level_set_id;
      }
      sheet.template_id = tpl.id;
    }

    if (dto.params) {
      snapshot.params = this.enrichParamsWithSyncNotes(dto.params);
    }
    if (dto.columns) snapshot.columns = normalizeColumnsWithLetters(dto.columns);
    if (dto.salaryLevelSetId !== undefined) {
      snapshot.salaryLevelSetId = dto.salaryLevelSetId;
    }
    if (dto.isQuarterSettlement !== undefined) {
      sheet.is_quarter_settlement = dto.isQuarterSettlement;
    }

    const levelsInfo = await this.resolveSalaryLevelsForPeriod(
      periodMonth,
      snapshot.salaryLevelSetId,
    );
    snapshot.salaryLevelSetId = levelsInfo.setId;
    snapshot.salaryLevelSetName = levelsInfo.setName;

    const validation = validateTemplateConfig(
      snapshot.columns,
      snapshot.params,
      levelsInfo.levels,
    );
    if (!validation.valid) {
      throw new BadRequestException({
        message: 'Bộ công thức/thông số có lỗi, không thể lưu',
        errors: validation.errors,
      });
    }

    sheet.template_snapshot_json = snapshot;
    sheet.salary_levels_snapshot_json = levelsInfo.levels;
    await this.sheetRepo.save(sheet);

    if (dto.params) {
      await this.syncSupportKhachDefinitionFromParams(snapshot.params);
    }

    const rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });
    const fullDto = await this.recalculateAndSaveSheet(
      sheet,
      rows,
      snapshot,
      levelsInfo.levels,
    );
    return fullDto;
  }

  async applyTemplateToSheet(
    period: string,
    dto: ApplyTemplateToSheetDto,
    user: KpiUser,
  ): Promise<KpiPayrollSheetResponse> {
    const periodMonth = this.normalizePeriod(period);
    let templateId = dto.templateId;

    if (dto.saveAsNewTemplate && dto.params && dto.columns) {
      const q = this.getQuarterMeta(periodMonth);
      const saved = await this.createTemplate(
        {
          name:
            dto.newTemplateName?.trim() ||
            `Cấu hình từ Mô phỏng (${periodMonth})`,
          effective_from: q.quarterFrom,
          effective_to: q.quarterTo,
          params: dto.params,
          columns: dto.columns,
          is_default: false,
        },
        user,
      );
      templateId = saved.id;
    }

    return this.updateSheetConfig(periodMonth, {
      templateId,
      params: dto.params,
      columns: dto.columns,
    });
  }

  async finalizeSheet(
    period: string,
    user: KpiUser,
  ): Promise<KpiPayrollSheetResponse> {
    const periodMonth = this.normalizePeriod(period);
    const sheet = await this.getOrCreateSheetEntity(periodMonth);
    const rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });

    const fullDto = await this.buildSheetDtoFromStoredRows(sheet, rows);
    if (fullDto.formulaErrors.length > 0) {
      throw new BadRequestException({
        message:
          'Không thể chốt kỳ khi vẫn còn ô công thức lỗi. Vui lòng kiểm tra lại.',
        errors: fullDto.formulaErrors,
      });
    }

    sheet.status = KpiPayrollSheetStatus.FINALIZED;
    sheet.finalized_at = new Date();
    sheet.finalized_by = user?.id ? Number(user.id) : null;
    await this.sheetRepo.save(sheet);

    fullDto.status = KpiPayrollSheetStatus.FINALIZED;
    fullDto.finalizedAt = sheet.finalized_at.toISOString();
    fullDto.finalizedBy = sheet.finalized_by;
    return fullDto;
  }

  async reopenSheet(period: string): Promise<KpiPayrollSheetResponse> {
    const periodMonth = this.normalizePeriod(period);
    const sheet = await this.sheetRepo.findOne({
      where: { period_month: periodMonth },
    });
    if (!sheet) {
      throw new NotFoundException(`Không tìm thấy bảng lương kỳ ${periodMonth}`);
    }
    sheet.status = KpiPayrollSheetStatus.DRAFT;
    sheet.finalized_at = null;
    sheet.finalized_by = null;
    await this.sheetRepo.save(sheet);

    const rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });
    const fullDto = await this.buildSheetDtoFromStoredRows(sheet, rows);
    return fullDto;
  }

  // --------------------------------------------------- Sale KPI Profiles

  async listProfiles(): Promise<SaleKpiProfile[]> {
    return this.profileRepo.find({ order: { sale_id: 'ASC' } });
  }

  async upsertProfile(
    saleId: number,
    dto: UpsertSaleKpiProfileDto,
    user: KpiUser,
  ): Promise<SaleKpiProfile> {
    let profile = await this.profileRepo.findOne({ where: { sale_id: saleId } });
    if (!profile) {
      profile = this.profileRepo.create({ sale_id: saleId });
    }
    if (dto.level_override !== undefined) {
      profile.level_override = dto.level_override;
    }
    if (dto.level_override_note !== undefined) {
      profile.level_override_note = dto.level_override_note;
    }
    if (dto.seniority_years !== undefined) {
      profile.seniority_years = dto.seniority_years;
    }
    if (dto.education_level !== undefined) {
      profile.education_level = dto.education_level || null;
    }
    if (dto.default_allowance !== undefined) {
      profile.default_allowance = dto.default_allowance;
    }
    profile.updated_by = user?.id ? Number(user.id) : null;
    const saved = await this.profileRepo.save(profile);

    // Propagate updated profile defaults into all existing DRAFT sheets (never touch FINALIZED sheets).
    const draftSheets = await this.sheetRepo.find({
      where: { status: KpiPayrollSheetStatus.DRAFT },
    });
    for (const sheet of draftSheets) {
      const targetRow = await this.rowRepo.findOne({
        where: { sheet_id: sheet.id, sale_id: saleId },
      });
      if (!targetRow) continue;

      const manual = { ...(targetRow.manual_inputs_json ?? {}) };
      if (dto.seniority_years !== undefined) {
        manual.seniority_years = Number(saved.seniority_years) || 0;
      }
      if (dto.education_level !== undefined) {
        if (saved.education_level) {
          manual.education_level = saved.education_level;
        } else {
          delete manual.education_level;
        }
      }
      if (dto.default_allowance !== undefined) {
        manual.allowance = Number(saved.default_allowance) || 0;
      }
      if (dto.level_override !== undefined) {
        if (saved.level_override != null) {
          manual.level = Number(saved.level_override);
          targetRow.level_is_overridden = true;
          targetRow.level_override_note = saved.level_override_note ?? null;
        } else {
          delete manual.level;
          targetRow.level_is_overridden = false;
          targetRow.level_override_note = null;
        }
      } else if (
        dto.level_override_note !== undefined &&
        targetRow.level_is_overridden
      ) {
        targetRow.level_override_note = saved.level_override_note ?? null;
      }

      targetRow.manual_inputs_json = manual;
      await this.rowRepo.save(targetRow);

      const allRows = await this.rowRepo.find({
        where: { sheet_id: sheet.id },
        order: { employee_code: 'ASC', id: 'ASC' },
      });
      await this.buildSheetDtoFromStoredRows(sheet, allRows);
    }

    return saved;
  }

  // ----------------------------------------- Self View (Strict Self-Only)

  async listMyPeriods(user: KpiUser) {
    const saleId = Number(user?.id);
    if (!saleId) throw new ForbiddenException('Không xác định được người dùng');

    const myRows = await this.rowRepo.find({
      where: { sale_id: saleId },
      select: ['sheet_id', 'synced_at'],
    });
    if (myRows.length === 0) return [];

    const sheets = await this.sheetRepo.find({
      where: { id: In(myRows.map((r) => r.sheet_id)) },
      order: { period_month: 'DESC' },
    });
    return sheets.map((s) => ({
      periodMonth: s.period_month,
      fiscalYear: s.fiscal_year,
      quarter: s.quarter,
      quarterLabel: this.getQuarterMeta(s.period_month).quarterLabel,
      status: s.status,
      finalizedAt: s.finalized_at ? s.finalized_at.toISOString() : null,
    }));
  }

  async getMySheet(
    period: string | undefined,
    user: KpiUser,
  ): Promise<KpiMyPayrollResponse> {
    const saleId = Number(user?.id);
    if (!saleId) throw new ForbiddenException('Không xác định được người dùng');

    const periodMonth = this.normalizePeriod(period);
    const qMeta = this.getQuarterMeta(periodMonth);
    const latestRevenueDate =
      await this.syncService.loadLatestRevenueDate(periodMonth);
    const sheet = await this.sheetRepo.findOne({
      where: { period_month: periodMonth },
    });

    if (!sheet) {
      const tpl = await this.resolveTemplateForPeriod(periodMonth);
      const levelsInfo = await this.resolveSalaryLevelsForPeriod(
        periodMonth,
        tpl.salary_level_set_id,
      );
      return {
        hasRow: false,
        periodMonth,
        fiscalYear: qMeta.fiscalYear,
        quarter: qMeta.quarter,
        quarterLabel: qMeta.quarterLabel,
        isQuarterSettlement: qMeta.isQuarterEndMonth,
        status: 'NOT_CREATED',
        templateName: tpl.name,
        salaryLevelSetName: levelsInfo.setName,
        params: this.enrichParamsWithSyncNotes(tpl.params_json),
        columns: normalizeColumnsWithLetters(tpl.columns_json),
        salaryLevels: levelsInfo.levels,
        row: null,
        lastSyncedAt: null,
        latestRevenueDate,
        finalizedAt: null,
        privacyMode: 'self_unmasked',
      };
    }

    const rows = await this.rowRepo.find({
      where: { sheet_id: sheet.id },
      order: { employee_code: 'ASC', id: 'ASC' },
    });
    const myIdx = rows.findIndex((r) => r.sale_id === saleId);
    const snapshot = await this.ensureSheetSnapshot(sheet);
    const salaryLevels =
      sheet.salary_levels_snapshot_json ??
      (
        await this.resolveSalaryLevelsForPeriod(
          periodMonth,
          snapshot.salaryLevelSetId,
        )
      ).levels;

    if (myIdx === -1) {
      return {
        hasRow: false,
        periodMonth,
        fiscalYear: sheet.fiscal_year,
        quarter: sheet.quarter,
        quarterLabel: qMeta.quarterLabel,
        isQuarterSettlement: sheet.is_quarter_settlement,
        status: sheet.status,
        templateName: snapshot.templateName,
        salaryLevelSetName: snapshot.salaryLevelSetName,
        params: this.enrichParamsWithSyncNotes(snapshot.params),
        columns: normalizeColumnsWithLetters(snapshot.columns),
        salaryLevels,
        row: null,
        lastSyncedAt: sheet.last_synced_at
          ? sheet.last_synced_at.toISOString()
          : null,
        latestRevenueDate,
        finalizedAt: sheet.finalized_at
          ? sheet.finalized_at.toISOString()
          : null,
        privacyMode: 'self_unmasked',
      };
    }

    await this.refreshDraftRowTeamNames(sheet, rows);

    // Recompute if DRAFT or missing computedValues, then extract ONLY the viewer's own row
    const fullSheet = await this.recalculateAndSaveSheet(
      sheet,
      rows,
      snapshot,
      salaryLevels,
    );
    const myRowDto = fullSheet.rows.find((r) => r.saleId === saleId) ?? null;

    return {
      hasRow: !!myRowDto,
      periodMonth,
      fiscalYear: sheet.fiscal_year,
      quarter: sheet.quarter,
      quarterLabel: qMeta.quarterLabel,
      isQuarterSettlement: sheet.is_quarter_settlement,
      status: sheet.status,
      templateName: fullSheet.templateName,
      salaryLevelSetName: fullSheet.salaryLevelSetName,
      params: fullSheet.params,
      columns: fullSheet.columns,
      salaryLevels: fullSheet.salaryLevels,
      row: myRowDto,
      lastSyncedAt: fullSheet.lastSyncedAt,
      latestRevenueDate: fullSheet.latestRevenueDate,
      finalizedAt: fullSheet.finalizedAt,
      privacyMode: 'self_unmasked',
    };
  }

  // ------------------------------------------- Simulations (Admin Sandbox & Personal)

  async listSimulations(scope: KpiSimulationScope, user: KpiUser) {
    const ownerId = Number(user?.id);
    if (!ownerId) throw new ForbiddenException('Không xác định được người dùng');

    const where =
      scope === KpiSimulationScope.ADMIN_SANDBOX
        ? { scope: KpiSimulationScope.ADMIN_SANDBOX }
        : { scope: KpiSimulationScope.PERSONAL, owner_user_id: ownerId };

    return this.simulationRepo.find({
      where,
      order: { updated_at: 'DESC', id: 'DESC' },
    });
  }

  async saveSimulation(
    scope: KpiSimulationScope,
    dto: SaveSimulationScenarioDto,
    user: KpiUser,
  ) {
    const ownerId = Number(user?.id);
    if (!ownerId) throw new ForbiddenException('Không xác định được người dùng');

    const scenario = this.simulationRepo.create({
      name: dto.name.trim(),
      scope,
      owner_user_id: ownerId,
      template_id: dto.template_id ?? null,
      params_json: dto.params,
      columns_json: normalizeColumnsWithLetters(dto.columns),
      rows_json: dto.rows,
    });
    return this.simulationRepo.save(scenario);
  }

  async updateSimulation(
    id: number,
    scope: KpiSimulationScope,
    dto: UpdateSimulationScenarioDto,
    user: KpiUser,
  ) {
    const ownerId = Number(user?.id);
    const scenario = await this.simulationRepo.findOne({ where: { id, scope } });
    if (!scenario) {
      throw new NotFoundException('Không tìm thấy kịch bản mô phỏng');
    }
    if (
      scope === KpiSimulationScope.PERSONAL &&
      Number(scenario.owner_user_id) !== ownerId
    ) {
      throw new ForbiddenException('Bạn không có quyền sửa kịch bản này');
    }
    if (dto.name !== undefined) scenario.name = dto.name.trim();
    if (dto.template_id !== undefined) scenario.template_id = dto.template_id;
    if (dto.params !== undefined) scenario.params_json = dto.params;
    if (dto.columns !== undefined) {
      scenario.columns_json = normalizeColumnsWithLetters(dto.columns);
    }
    if (dto.rows !== undefined) scenario.rows_json = dto.rows;
    return this.simulationRepo.save(scenario);
  }

  async deleteSimulation(
    id: number,
    scope: KpiSimulationScope,
    user: KpiUser,
  ): Promise<{ success: true }> {
    const ownerId = Number(user?.id);
    const scenario = await this.simulationRepo.findOne({ where: { id, scope } });
    if (!scenario) {
      throw new NotFoundException('Không tìm thấy kịch bản mô phỏng');
    }
    if (
      scope === KpiSimulationScope.PERSONAL &&
      Number(scenario.owner_user_id) !== ownerId
    ) {
      throw new ForbiddenException('Bạn không có quyền xóa kịch bản này');
    }
    await this.simulationRepo.remove(scenario);
    return { success: true };
  }

  async evaluateSimulation(dto: EvaluateSimulationDto) {
    const periodMonth = dto.period_month ?? vnToday().slice(0, 7);
    const levelsInfo = await this.resolveSalaryLevelsForPeriod(
      periodMonth,
      dto.salary_level_set_id,
    );
    const columns = normalizeColumnsWithLetters(dto.columns);
    const evalResult = evaluatePayrollSheet({
      columns,
      params: dto.params,
      salaryLevels: levelsInfo.levels,
      rows: dto.rows,
    });
    return {
      ...evalResult,
      columns,
      salaryLevels: levelsInfo.levels,
      salaryLevelSetName: levelsInfo.setName,
      privacyMode: 'sandbox',
    };
  }

  // ------------------------------------------------ Two-way KPI sync events

  @OnEvent('kpi.support_khach.definition_updated')
  async handleSupportKhachDefinitionUpdated(payload: {
    targetValue?: number;
  }): Promise<void> {
    const val = Number(payload?.targetValue);
    if (!Number.isFinite(val) || val < 1) return;

    // 1. Update all formula templates
    const templates = await this.templateRepo.find();
    const updatedTemplates: KpiFormulaTemplate[] = [];
    for (const tpl of templates) {
      const { nextParams, changed } = this.applyVisitParamTarget(
        tpl.params_json,
        val,
      );
      if (changed) {
        tpl.params_json = nextParams;
        updatedTemplates.push(tpl);
      }
    }
    if (updatedTemplates.length > 0) {
      await this.templateRepo.save(updatedTemplates);
    }

    // 2. Update & recalculate all DRAFT payroll sheets (never touch FINALIZED)
    const draftSheets = await this.sheetRepo.find({
      where: { status: KpiPayrollSheetStatus.DRAFT },
    });
    for (const sheet of draftSheets) {
      const snapshot = await this.ensureSheetSnapshot(sheet);
      const { nextParams, changed } = this.applyVisitParamTarget(
        snapshot.params,
        val,
      );
      if (!changed) continue;

      snapshot.params = nextParams;
      sheet.template_snapshot_json = snapshot;
      await this.sheetRepo.save(sheet);

      const rows = await this.rowRepo.find({
        where: { sheet_id: sheet.id },
        order: { employee_code: 'ASC', id: 'ASC' },
      });
      if (rows.length > 0) {
        await this.buildSheetDtoFromStoredRows(sheet, rows);
      }
    }
  }

  @OnEvent('kpi.visit_target.changed')
  async handleVisitTargetChanged(payload: {
    periodMonth?: string;
  }): Promise<void> {
    const periodMonth = payload?.periodMonth;
    if (!periodMonth || !PERIOD_REGEX.test(periodMonth)) return;

    const sheet = await this.sheetRepo.findOne({
      where: {
        period_month: periodMonth,
        status: KpiPayrollSheetStatus.DRAFT,
      },
    });
    if (!sheet) return;

    await this.syncAdminSheet(periodMonth);
  }

  /**
   * Tự đồng bộ các bảng lương kỳ đang DRAFT. Từ 00:00 ngày 1 hằng tháng, tự
   * tạo bảng lương DRAFT cho kỳ hiện tại nếu chưa có (có thể tắt bằng
   * KPI_PAYROLL_AUTO_CREATE_SHEET=false). Không đụng kỳ đã chốt.
   */
  async syncDraftSheets(): Promise<void> {
    const currentPeriod = vnToday().slice(0, 7);
    if (process.env.KPI_PAYROLL_AUTO_CREATE_SHEET !== 'false') {
      try {
        const existingCurrent = await this.sheetRepo.findOne({
          where: { period_month: currentPeriod },
        });
        if (!existingCurrent) {
          await this.getOrCreateSheetEntity(currentPeriod);
          this.logger.log(
            `Đã tự tạo bảng lương kỳ ${currentPeriod} (bản nháp)`,
          );
        }
      } catch (error: any) {
        this.logger.warn(
          `Không tạo được bảng lương kỳ ${currentPeriod}: ${error?.message}`,
        );
        await this.alerts.reportFailure({
          jobKey: 'kpi_payroll.auto_create',
          jobName: 'Tự tạo bảng lương kỳ mới',
          refKey: currentPeriod,
          error,
        });
      }
    }
    const sheets = await this.sheetRepo.find({
      where: { status: KpiPayrollSheetStatus.DRAFT },
      order: { period_month: 'DESC' },
    });
    for (const sheet of sheets) {
      try {
        await this.syncAdminSheet(sheet.period_month);
        this.logger.log(
          `Tự động đồng bộ bảng lương kỳ ${sheet.period_month}`,
        );
      } catch (error: any) {
        this.logger.warn(
          `Tự động đồng bộ bảng lương kỳ ${sheet.period_month} thất bại: ${error?.message}`,
        );
      }
    }
  }
}

export { PROFILE_MAPPED_KEYS };
