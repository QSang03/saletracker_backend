import { DetailedCellError, HyperFormula } from 'hyperformula';
import {
  DATA_START_ROW,
  DEFAULT_SAMPLE_SIMULATION_ROWS,
} from './kpi-payroll.defaults';
import {
  AppliedCellFormula,
  FIXED_SALARY_COLUMN_KEY,
  KpiPayrollColumn,
  KpiPayrollParam,
  KpiPayrollRowDto,
  KpiPayrollSheetResponse,
  MaskedCellStatus,
  MaskedColumnSummary,
  PayrollEvalResult,
  PayrollFormulaErrorItem,
  PayrollRowEvalOutput,
  PayrollRowInput,
  SalaryLevelEntry,
  normalizeColumnsWithLetters,
} from './kpi-payroll.types';

export interface EvaluatePayrollSheetInput {
  columns: KpiPayrollColumn[];
  params: KpiPayrollParam[];
  salaryLevels: SalaryLevelEntry[];
  rows: PayrollRowInput[];
}

const VISIT_COLUMN_KEYS = new Set([
  'target_visits',
  'visited_customers',
  'visit_pct',
  'visit_bonus',
]);

const SALE_ADMIN_TOTAL_COLUMN_KEYS = new Set([
  'monthly_total_income',
  'period_total_payout',
]);

const SALE_ADMIN_PASSTHROUGH_COLUMN_KEYS = new Set([
  'employee_code',
  'full_name',
  'team_name',
  'is_quarter_settlement',
]);

export function normalizeFormulaString(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('=') ? trimmed : `=${trimmed}`;
}

/**
 * HyperFormula 3.x treats bare TRUE/FALSE identifiers as named expressions unless written
 * as TRUE()/FALSE(). Convert bare TRUE/FALSE outside string literals for engine evaluation
 * while keeping the original Excel-compatible formula string in `appliedFormulas`.
 */
export function toHyperFormulaSyntax(formula: string): string {
  const parts = formula.split(/("(?:[^"]|"")*")/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // keep string literals untouched
      return part.replace(/\b(TRUE|FALSE)\b(?!\s*\()/gi, (m) => `${m.toUpperCase()}()`);
    })
    .join('');
}

export function expandRowFormula(template: string, rowNumber: number): string {
  const expanded = template.replace(/\{R\}/g, String(rowNumber));
  return normalizeFormulaString(expanded);
}

function toCellPrimitive(
  val: string | number | null | undefined,
  col: KpiPayrollColumn,
): string | number | null {
  if (val === undefined || val === null || val === '') return null;
  if (
    col.format === 'currency' ||
    col.format === 'integer' ||
    col.format === 'percent' ||
    col.format === 'binary'
  ) {
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
  }
  return String(val);
}

function formatCellError(err: DetailedCellError): string {
  return err.value || `#ERROR(${err.type})`;
}

/**
 * Pure HyperFormula evaluation engine shared across Official backend computation,
 * formula template validation, and sandbox evaluation.
 */
export function evaluatePayrollSheet(
  input: EvaluatePayrollSheetInput,
): PayrollEvalResult {
  const columns = normalizeColumnsWithLetters(input.columns);
  const params = input.params ?? [];
  const salaryLevels = [...(input.salaryLevels ?? [])].sort(
    (a, b) => Number(a.level) - Number(b.level),
  );
  const rows = input.rows ?? [];

  const paramsRows: (string | number | null)[][] = [['ParamKey', 'Value']];
  for (const p of params) {
    paramsRows.push([p.key, Number.isFinite(Number(p.value)) ? Number(p.value) : 0]);
  }

  const salaryLevelRows: (string | number | null)[][] = [
    ['Mức', 'Doanh số Tháng', 'Lương theo Doanh Số Tháng'],
  ];
  for (const lvl of salaryLevels) {
    salaryLevelRows.push([
      Number(lvl.level),
      Number(lvl.revenue_threshold),
      Number(lvl.monthly_salary),
    ]);
  }
  // Ensure SalaryLevels sheet covers up to row 501 safely if referenced with $A$2:$C$501
  if (salaryLevelRows.length === 1) {
    salaryLevelRows.push([0, 0, 0]);
  }

  const mainRows: (string | number | null)[][] = [];
  for (let r = 0; r < DATA_START_ROW - 1; r++) {
    if (r === DATA_START_ROW - 2) {
      mainRows.push(columns.map((c) => c.label));
    } else {
      mainRows.push(columns.map(() => null));
    }
  }

  const rowAppliedFormulas: Record<string, AppliedCellFormula>[] = [];

  for (let i = 0; i < rows.length; i++) {
    const rowInput = rows[i];
    const rowNumber = DATA_START_ROW + i;
    const overrides = rowInput.cellFormulaOverrides ?? {};
    const applied: Record<string, AppliedCellFormula> = {};
    const cellValues: (string | number | null)[] = [];

    for (const col of columns) {
      // SALE ADMIN: không tính lương theo công thức KPI. Toàn bộ cột KPI thành
      // "Bỏ qua"; chỉ ô Lương cố định nhập tay quyết định Tổng thu nhập tháng
      // và Tổng chi trả kỳ.
      if (rowInput.isSaleAdmin) {
        if (
          col.key === FIXED_SALARY_COLUMN_KEY ||
          SALE_ADMIN_TOTAL_COLUMN_KEYS.has(col.key)
        ) {
          const fixedCol =
            columns.find((c) => c.key === FIXED_SALARY_COLUMN_KEY) ?? col;
          const value = toCellPrimitive(
            rowInput.values?.[FIXED_SALARY_COLUMN_KEY],
            fixedCol,
          );
          cellValues.push(value);
          applied[col.key] = {
            formula: null,
            isOverride: false,
            colLetter: col.colLetter,
          };
        } else if (SALE_ADMIN_PASSTHROUGH_COLUMN_KEYS.has(col.key)) {
          cellValues.push(toCellPrimitive(rowInput.values?.[col.key], col));
          applied[col.key] = {
            formula: null,
            isOverride: false,
            colLetter: col.colLetter,
          };
        } else {
          cellValues.push('="Bỏ qua"');
          applied[col.key] = {
            formula: '="Bỏ qua"',
            isOverride: false,
            colLetter: col.colLetter,
          };
        }
        continue;
      }
      const overrideRaw = overrides[col.key];
      if (typeof overrideRaw === 'string' && overrideRaw.trim() !== '') {
        const formula = normalizeFormulaString(overrideRaw);
        cellValues.push(toHyperFormulaSyntax(formula));
        applied[col.key] = {
          formula,
          isOverride: true,
          colLetter: col.colLetter,
        };
      } else if (rowInput.isTelesale && VISIT_COLUMN_KEYS.has(col.key)) {
        const formula = '="Bỏ qua"';
        cellValues.push(formula);
        applied[col.key] = {
          formula,
          isOverride: false,
          colLetter: col.colLetter,
        };
      } else if (
        col.key === 'target_visits' &&
        rowInput.saleVisitTarget !== undefined &&
        rowInput.saleVisitTarget !== null &&
        Number.isFinite(Number(rowInput.saleVisitTarget))
      ) {
        cellValues.push(Number(rowInput.saleVisitTarget));
        applied[col.key] = {
          formula: null,
          isOverride: false,
          colLetter: col.colLetter,
        };
      } else if (col.sourceType === 'formula' && col.formulaTemplate) {
        const formula = expandRowFormula(col.formulaTemplate, rowNumber);
        cellValues.push(toHyperFormulaSyntax(formula));
        applied[col.key] = {
          formula,
          isOverride: false,
          colLetter: col.colLetter,
        };
      } else {
        cellValues.push(toCellPrimitive(rowInput.values?.[col.key], col));
        applied[col.key] = {
          formula: null,
          isOverride: false,
          colLetter: col.colLetter,
        };
      }
    }

    mainRows.push(cellValues);
    rowAppliedFormulas.push(applied);
  }

  const hf = HyperFormula.buildFromSheets(
    {
      Params: paramsRows,
      SalaryLevels: salaryLevelRows,
      Main: mainRows,
    },
    {
      licenseKey: 'gpl-v3',
      precisionRounding: 10,
    },
  );

  try {
    for (let idx = 0; idx < params.length; idx++) {
      const param = params[idx];
      const excelRow = idx + 2; // row 1 is header
      if (param.key && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(param.key)) {
        hf.addNamedExpression(param.key, `=Params!$B$${excelRow}`);
      }
    }

    const mainSheetId = hf.getSheetId('Main')!;
    const evalRows: PayrollRowEvalOutput[] = [];
    const formulaErrors: PayrollFormulaErrorItem[] = [];
    const totals: Record<string, number | null> = {};

    for (const col of columns) {
      if (col.summable) totals[col.key] = 0;
    }

    for (let i = 0; i < rows.length; i++) {
      const rowInput = rows[i];
      const rowNumber = DATA_START_ROW + i;
      const zeroBasedRow = rowNumber - 1;
      const computedValues: Record<string, string | number | null> = {};
      const errors: Record<string, string> = {};

      for (let colIdx = 0; colIdx < columns.length; colIdx++) {
        const col = columns[colIdx];
        const rawVal = hf.getCellValue({
          sheet: mainSheetId,
          row: zeroBasedRow,
          col: colIdx,
        });

        if (rawVal instanceof DetailedCellError) {
          const msg = formatCellError(rawVal);
          errors[col.key] = msg;
          computedValues[col.key] = null;
          formulaErrors.push({
            rowNumber,
            colKey: col.key,
            colLetter: col.colLetter,
            error: msg,
          });
        } else if (rawVal === undefined || rawVal === null || rawVal === '') {
          computedValues[col.key] = null;
        } else if (typeof rawVal === 'boolean') {
          computedValues[col.key] = rawVal ? 1 : 0;
        } else {
          computedValues[col.key] = rawVal;
          if (col.summable && typeof rawVal === 'number' && Number.isFinite(rawVal)) {
            totals[col.key] = (totals[col.key] ?? 0) + rawVal;
          }
        }
      }

      evalRows.push({
        saleId: rowInput.saleId,
        rowNumber,
        computedValues,
        appliedFormulas: rowAppliedFormulas[i],
        errors,
      });
    }

    return {
      rows: evalRows,
      totals,
      formulaErrors,
    };
  } finally {
    hf.destroy();
  }
}

/**
 * Validates columns + params + salaryLevels on synthetic rows before saving template/config.
 */
export function validateTemplateConfig(
  columns: KpiPayrollColumn[],
  params: KpiPayrollParam[],
  salaryLevels: SalaryLevelEntry[],
): { valid: boolean; errors: PayrollFormulaErrorItem[] } {
  const result = evaluatePayrollSheet({
    columns,
    params,
    salaryLevels,
    rows: DEFAULT_SAMPLE_SIMULATION_ROWS.slice(0, 2),
  });
  return {
    valid: result.formulaErrors.length === 0,
    errors: result.formulaErrors,
  };
}

const CLAWBACK_SALARY_KEYS = new Set(['key_clawback']);
const QUARTER_SETTLEMENT_SALARY_KEYS = new Set([
  'excess_quarter_bonus',
  'cash_quarter_bonus',
  'key_clawback',
]);
const NEUTRAL_ZERO_SALARY_KEYS = new Set(['prev_2m_key_bonus']);

function classifyMaskedCell(
  key: string,
  rawVal: string | number | null | undefined,
  hasError: boolean,
  isQuarterSettled: boolean,
): MaskedCellStatus {
  if (hasError) {
    return { sign: 'error', tone: 'error', label: 'Lỗi CT' };
  }
  if (rawVal === 'Bỏ qua') {
    return { sign: 'skipped', tone: 'neutral', label: 'Bỏ qua' };
  }
  if (rawVal === null || rawVal === undefined || rawVal === '') {
    return { sign: 'empty', tone: 'neutral', label: 'Trống' };
  }
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    if (
      QUARTER_SETTLEMENT_SALARY_KEYS.has(key) &&
      !isQuarterSettled &&
      rawVal === 0
    ) {
      return { sign: 'zero', tone: 'neutral', label: 'Chưa chốt quý' };
    }
    if (CLAWBACK_SALARY_KEYS.has(key)) {
      if (rawVal > 0) {
        return { sign: 'positive', tone: 'fail', label: 'Bị thu hồi' };
      }
      if (rawVal === 0) {
        return { sign: 'zero', tone: 'pass', label: 'Không thu hồi' };
      }
      return { sign: 'negative', tone: 'neutral', label: '< 0' };
    }
    if (NEUTRAL_ZERO_SALARY_KEYS.has(key)) {
      if (rawVal > 0) {
        return { sign: 'positive', tone: 'pass', label: '> 0' };
      }
      if (rawVal === 0) {
        return { sign: 'zero', tone: 'neutral', label: '= 0' };
      }
      return { sign: 'negative', tone: 'fail', label: '< 0' };
    }
    if (rawVal > 0) {
      return { sign: 'positive', tone: 'pass', label: '> 0' };
    }
    if (rawVal === 0) {
      return { sign: 'zero', tone: 'fail', label: '= 0' };
    }
    return { sign: 'negative', tone: 'fail', label: '< 0' };
  }
  return { sign: 'empty', tone: 'neutral', label: 'Ẩn' };
}

/**
 * Legacy masking helper (not used by payroll views since managers/admin/pm
 * were allowed to see employee salaries; regular users only access `/me/*`).
 * Strips every `isSalaryOutput: true` field from a sheet response and keeps
 * only fixed pass/fail status indicators (`maskedStatus` & `maskedTotalsSummary`).
 */
export function maskSheetResponseForAdmin(
  sheet: KpiPayrollSheetResponse,
): KpiPayrollSheetResponse {
  const salaryKeys = new Set(
    sheet.columns.filter((col) => col.isSalaryOutput).map((col) => col.key),
  );

  const maskedTotalsSummary: Record<string, MaskedColumnSummary> = {};
  for (const key of salaryKeys) {
    maskedTotalsSummary[key] = {
      passCount: 0,
      failCount: 0,
      neutralCount: 0,
      errorCount: 0,
      totalRows: sheet.rows.length,
    };
  }

  const maskedRows: KpiPayrollRowDto[] = sheet.rows.map((row) => {
    const computedValues = { ...row.computedValues };
    const syncedInputs = { ...row.syncedInputs };
    const manualInputs = { ...row.manualInputs };
    const maskedStatus: Record<string, MaskedCellStatus> = {};
    const isQuarterSettled =
      Number(
        row.computedValues.is_quarter_settlement ??
          row.manualInputs.is_quarter_settlement ??
          row.syncedInputs.is_quarter_settlement ??
          (sheet.isQuarterSettlement ? 1 : 0),
      ) === 1;

    for (const key of salaryKeys) {
      const status =
        sheet.privacyMode === 'admin_masked' && row.maskedStatus?.[key]
          ? row.maskedStatus[key]
          : classifyMaskedCell(
              key,
              row.computedValues[key],
              Boolean(row.formulaErrors?.[key]),
              isQuarterSettled,
            );
      maskedStatus[key] = status;

      const summary = maskedTotalsSummary[key];
      if (summary) {
        if (status.tone === 'pass') summary.passCount += 1;
        else if (status.tone === 'fail') summary.failCount += 1;
        else if (status.tone === 'error') summary.errorCount += 1;
        else summary.neutralCount += 1;
      }

      if (key in computedValues) computedValues[key] = null;
      if (key in syncedInputs) syncedInputs[key] = null;
      if (key in manualInputs) manualInputs[key] = null;
    }

    return {
      ...row,
      syncedInputs,
      manualInputs,
      computedValues,
      maskedStatus,
    };
  });

  const maskedTotals: Record<string, number | null> = { ...sheet.totals };
  for (const key of salaryKeys) {
    if (key in maskedTotals) {
      maskedTotals[key] = null;
    }
  }

  return {
    ...sheet,
    rows: maskedRows,
    totals: maskedTotals,
    maskedColumnKeys: [...salaryKeys],
    maskedTotalsSummary,
    privacyMode: 'admin_masked',
  };
}
