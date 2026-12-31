export type KpiParamUnit = 'vnd' | 'percent' | 'count' | 'number';

export interface KpiPayrollParam {
  key: string;
  label: string;
  group: string;
  value: number;
  unit: KpiParamUnit;
  description?: string;
}

export type KpiColumnSourceType =
  | 'system_readonly'
  | 'system_sync'
  | 'manual_input'
  | 'formula';

export type KpiColumnFormat =
  | 'text'
  | 'integer'
  | 'currency'
  | 'percent'
  | 'binary';

export interface KpiColumnValidation {
  type: 'list' | 'integer' | 'binary' | 'number';
  options?: string[];
  min?: number;
  max?: number;
}

export interface KpiPayrollColumn {
  key: string;
  colLetter: string;
  label: string;
  group: string;
  sourceType: KpiColumnSourceType;
  /**
   * Excel formula template using `{R}` as the row placeholder (1-based, starting at DATA_START_ROW = 5),
   * e.g. `=IF(D{R}="","",G{R}*P_THAM_NIEN_NAM)`.
   */
  formulaTemplate?: string;
  format: KpiColumnFormat;
  /**
   * TRUE for any column representing salary, bonus, allowance payout, or clawback.
   * Such columns are shown in full to Admin / PM / Manager payroll views; only
   * the employee's own `/me/*` view is allowed for regular users.
   */
  isSalaryOutput: boolean;
  summable: boolean;
  visible: boolean;
  width?: number;
  manualNote?: string;
  description?: string;
  validation?: KpiColumnValidation;
}

export interface SalaryLevelEntry {
  level: number;
  revenue_threshold: number;
  monthly_salary: number;
}

export interface AppliedCellFormula {
  formula: string | null;
  isOverride: boolean;
  colLetter: string;
}

export interface PayrollRowInput {
  rowIndex: number; // 0-based index within data rows (rowNumber = DATA_START_ROW + rowIndex)
  saleId: number;
  values: Record<string, string | number | null>;
  cellFormulaOverrides?: Record<string, string>;
  isTelesale?: boolean;
  saleVisitTarget?: number | null;
}

export interface PayrollRowEvalOutput {
  saleId: number;
  rowNumber: number;
  computedValues: Record<string, string | number | null>;
  appliedFormulas: Record<string, AppliedCellFormula>;
  errors: Record<string, string>;
}

export interface PayrollFormulaErrorItem {
  rowNumber: number;
  colKey: string;
  colLetter: string;
  error: string;
}

export interface PayrollEvalResult {
  rows: PayrollRowEvalOutput[];
  totals: Record<string, number | null>;
  formulaErrors: PayrollFormulaErrorItem[];
}

export type MaskedCellSign =
  | 'positive'
  | 'zero'
  | 'negative'
  | 'skipped'
  | 'empty'
  | 'error';

export type MaskedCellTone = 'pass' | 'fail' | 'neutral' | 'error';

export interface MaskedCellStatus {
  sign: MaskedCellSign;
  tone: MaskedCellTone;
  label: string;
}

export interface MaskedColumnSummary {
  passCount: number;
  failCount: number;
  neutralCount: number;
  errorCount: number;
  totalRows: number;
}

export interface KpiPayrollRowDto {
  id?: number;
  saleId: number;
  rowNumber: number;
  employeeCode: string;
  fullName: string;
  teamName: string | null;
  autoLevel: number | null;
  levelIsOverridden: boolean;
  levelOverrideNote: string | null;
  syncedInputs: Record<string, string | number | null>;
  manualInputs: Record<string, string | number | null>;
  cellFormulaOverrides: Record<string, string>;
  computedValues: Record<string, string | number | null>;
  appliedFormulas: Record<string, AppliedCellFormula>;
  formulaErrors: Record<string, string>;
  maskedStatus?: Record<string, MaskedCellStatus>;
  syncedAt: string | null;
}

export interface KpiPayrollSheetResponse {
  id: number;
  periodMonth: string;
  fiscalYear: number;
  quarter: number;
  quarterLabel: string;
  isQuarterSettlement: boolean;
  status: 'DRAFT' | 'FINALIZED';
  templateId: number | null;
  templateName: string | null;
  salaryLevelSetId: number | null;
  salaryLevelSetName: string | null;
  params: KpiPayrollParam[];
  columns: KpiPayrollColumn[];
  salaryLevels: SalaryLevelEntry[];
  rows: KpiPayrollRowDto[];
  totals: Record<string, number | null>;
  formulaErrors: PayrollFormulaErrorItem[];
  maskedColumnKeys: string[];
  maskedTotalsSummary?: Record<string, MaskedColumnSummary>;
  privacyMode: 'admin_masked' | 'self_unmasked' | 'full_unmasked' | 'sandbox';
  lastSyncedAt: string | null;
  /** Ngày doanh thu thực tế mới nhất trong kỳ (YYYY-MM-DD) — cảnh báo snapshot cũ. */
  latestRevenueDate: string | null;
  finalizedAt: string | null;
  finalizedBy: number | null;
}

export interface KpiMyPayrollResponse {
  hasRow: boolean;
  periodMonth: string;
  fiscalYear: number;
  quarter: number;
  quarterLabel: string;
  isQuarterSettlement: boolean;
  status: 'DRAFT' | 'FINALIZED' | 'NOT_CREATED';
  templateName: string | null;
  salaryLevelSetName: string | null;
  params: KpiPayrollParam[];
  columns: KpiPayrollColumn[];
  salaryLevels: SalaryLevelEntry[];
  row: KpiPayrollRowDto | null;
  lastSyncedAt: string | null;
  /** Ngày doanh thu thực tế mới nhất trong kỳ (YYYY-MM-DD). */
  latestRevenueDate: string | null;
  finalizedAt: string | null;
  privacyMode: 'self_unmasked';
}

export function indexToColLetter(index: number): string {
  let n = index + 1;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

export function colLetterToIndex(letter: string): number {
  const clean = letter.trim().toUpperCase();
  let result = 0;
  for (let i = 0; i < clean.length; i++) {
    result = result * 26 + (clean.charCodeAt(i) - 64);
  }
  return result - 1;
}

export const TARGET_DS_MONTH_COLUMN_LABEL = 'Ngưỡng DS tháng (Level)';

/** Nhãn cũ lưu trong template/snapshot trước khi đổi tên cột (migrate khi đọc). */
const LEGACY_TARGET_DS_MONTH_LABEL = 'Target DS tháng';

export function normalizeColumnsWithLetters(
  columns: Array<Omit<KpiPayrollColumn, 'colLetter'> & { colLetter?: string }>,
): KpiPayrollColumn[] {
  return columns.map((col, idx) => ({
    ...col,
    label:
      col.key === 'target_ds_month' &&
      col.label === LEGACY_TARGET_DS_MONTH_LABEL
        ? TARGET_DS_MONTH_COLUMN_LABEL
        : col.label,
    colLetter: indexToColLetter(idx),
  }));
}
