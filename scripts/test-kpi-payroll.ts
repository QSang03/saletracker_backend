import * as assert from 'node:assert/strict';
import * as ExcelJS from 'exceljs';
import {
  DATA_START_ROW,
  DEFAULT_KPI_COLUMNS,
  DEFAULT_KPI_PARAMS,
  DEFAULT_SALARY_LEVELS_FALLBACK,
  DEFAULT_SAMPLE_SIMULATION_ROWS,
  VISIT_PARAM_SYNC_NOTE,
} from '../src/kpi-payroll/kpi-payroll.defaults';
import {
  evaluatePayrollSheet,
  maskSheetResponseForAdmin,
  validateTemplateConfig,
} from '../src/kpi-payroll/kpi-payroll-formula.engine';
import { KpiPayrollExportService } from '../src/kpi-payroll/kpi-payroll-export.service';
import {
  KpiPayrollSheetResponse,
  normalizeColumnsWithLetters,
} from '../src/kpi-payroll/kpi-payroll.types';

function closeTo(actual: unknown, expected: number, msg: string) {
  assert.equal(typeof actual, 'number', `${msg}: expected number, got ${typeof actual} (${actual})`);
  assert.ok(
    Math.abs((actual as number) - expected) < 0.01,
    `${msg}: expected ${expected}, got ${actual}`,
  );
}

async function runTests() {
  console.log('1. Testing full 49-column parity with KPI_2027_Thang 12.1.xlsx + confirmed rules...');

  // Verify default params include the confirmed rules
  const cashRateParam = DEFAULT_KPI_PARAMS.find((p) => p.key === 'P_TIEN_MAT_RATE');
  assert.equal(cashRateParam?.value, 0.0004, 'P_TIEN_MAT_RATE must default to 0.0004 (0.04%)');

  const res = evaluatePayrollSheet({
    columns: DEFAULT_KPI_COLUMNS,
    params: DEFAULT_KPI_PARAMS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: DEFAULT_SAMPLE_SIMULATION_ROWS,
  });

  assert.equal(res.formulaErrors.length, 0, `Unexpected formula errors: ${JSON.stringify(res.formulaErrors)}`);
  assert.equal(res.rows.length, 5);

  // Row 5 (DEMO01): Level 7 (Target 2.7B, Salary 9M), 3y seniority (600k), Đại học (500k), allowance 500k,
  // actual_ds_month 2.8B (>100%, capped at 100% -> 9M),
  // Key: 8/10 = 80% (>=60%) -> DS 1.5B * 0.04% = 600k + 8 * 40k = 320k -> Total Key = 920k
  // Non-Key: 22 >= 20 -> DS 1.3B * 0.02% = 260k + 22 * 20k = 440k -> Total Non-Key = 700k
  // Visit: 21 >= 20 -> 1M; SLA: 1 -> 400k; Sell-out: 300k
  // Monthly Total = 600k + 500k + 500k + 9,000k + 920k + 700k + 1,000k + 400k + 300k = 13,920,000
  // Quarter (AJ=1): excess = 8.55B - 8.1B = 450M -> INT(450M/200M)*300k = 600,000
  // Cash: 1B * 0.04% (0.0004) = 400,000
  // Unique Key = 10/10 = 100% -> clawback = 0
  // Total payout = 13,920,000 + 600,000 + 400,000 - 0 = 14,920,000
  const r5 = res.rows[0];
  assert.equal(r5.rowNumber, DATA_START_ROW);
  closeTo(r5.computedValues.target_ds_month, 2700000000, 'DEMO01 target_ds_month');
  closeTo(r5.computedValues.level_salary, 9000000, 'DEMO01 level_salary');
  closeTo(r5.computedValues.seniority_bonus, 600000, 'DEMO01 seniority_bonus');
  closeTo(r5.computedValues.education_bonus, 500000, 'DEMO01 education_bonus');
  closeTo(r5.computedValues.actual_ds_salary, 9000000, 'DEMO01 actual_ds_salary capped at 100%');
  closeTo(r5.computedValues.key_ds_bonus, 600000, 'DEMO01 key_ds_bonus');
  closeTo(r5.computedValues.key_count_bonus, 320000, 'DEMO01 key_count_bonus');
  closeTo(r5.computedValues.key_total_bonus, 920000, 'DEMO01 key_total_bonus');
  closeTo(r5.computedValues.non_key_ds_bonus, 260000, 'DEMO01 non_key_ds_bonus');
  closeTo(r5.computedValues.non_key_count_bonus, 440000, 'DEMO01 non_key_count_bonus');
  closeTo(r5.computedValues.visit_bonus, 1000000, 'DEMO01 visit_bonus');
  closeTo(r5.computedValues.sla_bonus, 400000, 'DEMO01 sla_bonus');
  closeTo(r5.computedValues.monthly_total_income, 13920000, 'DEMO01 monthly_total_income');
  closeTo(r5.computedValues.excess_quarter_bonus, 600000, 'DEMO01 excess_quarter_bonus');
  closeTo(r5.computedValues.cash_quarter_bonus, 400000, 'DEMO01 cash_quarter_bonus (0.04%)');
  closeTo(r5.computedValues.key_clawback, 0, 'DEMO01 key_clawback');
  closeTo(r5.computedValues.period_total_payout, 14920000, 'DEMO01 period_total_payout');
  assert.equal(r5.computedValues.warning_status, 'Đạt');

  // Row 6 (DEMO02): 80% DS -> 9M * 0.8 = 7.2M; Visit = 19 (<20) -> 0đ; Non-Key = 18 (<20) -> 0đ
  const r6 = res.rows[1];
  closeTo(r6.computedValues.actual_ds_salary, 7200000, 'DEMO02 80% DS salary');
  closeTo(r6.computedValues.visit_bonus, 0, 'DEMO02 <20 visits = 0');
  closeTo(r6.computedValues.non_key_ds_bonus, 0, 'DEMO02 <20 non-key = 0');
  closeTo(r6.computedValues.non_key_count_bonus, 0, 'DEMO02 <20 non-key count = 0');

  // Row 7 (DEMO03): 60% DS (<70%) -> 9M * 0.6 - 1M = 4.4M; prev_under_70_months=1 -> Cảnh báo lần 2
  const r7 = res.rows[2];
  closeTo(r7.computedValues.actual_ds_salary, 4400000, 'DEMO03 60% DS with 1M penalty');
  assert.equal(r7.computedValues.warning_status, 'Cảnh báo lần 2');

  // Row 8 (DEMO04): Level 10 (Salary 12.1M, non-linear jump check!), AJ=1, Key 9/10 (<100%)
  // Key month bonus = 2B * 0.04% + 7 * 40k = 800k + 280k = 1,080,000
  // prev_2m_key_bonus = 2,200,000 -> clawback = 2,200,000 + 1,080,000 = 3,280,000 (all 3 months!)
  // Cash = 2B * 0.04% = 800,000
  const r8 = res.rows[3];
  closeTo(r8.computedValues.level_salary, 12100000, 'DEMO04 Level 10 non-linear salary');
  closeTo(r8.computedValues.key_total_bonus, 1080000, 'DEMO04 key_total_bonus');
  closeTo(r8.computedValues.key_clawback, 3280000, 'DEMO04 3-month key clawback (AS + U)');
  closeTo(r8.computedValues.cash_quarter_bonus, 800000, 'DEMO04 cash_quarter_bonus (0.04%)');

  // Row 9 (DEMO05): Level 1 (900M, 3M), DS 200M -> 3M * (2/9) - 1M = -333k -> floor 0; prev_under_70=2 -> Đánh giá 3 tháng
  const r9 = res.rows[4];
  closeTo(r9.computedValues.actual_ds_salary, 0, 'DEMO05 DS floor at 0');
  assert.equal(r9.computedValues.warning_status, 'Đánh giá 3 tháng');

  // Blank Level check (should return null cleanly, no #N/A or errors)
  const blankLevelRes = evaluatePayrollSheet({
    columns: DEFAULT_KPI_COLUMNS,
    params: DEFAULT_KPI_PARAMS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: [
      {
        rowIndex: 0,
        saleId: 999,
        values: { employee_code: 'BLANK', full_name: 'No Level Yet', level: null },
      },
    ],
  });
  assert.equal(blankLevelRes.formulaErrors.length, 0, 'Blank level must produce zero errors');
  assert.equal(blankLevelRes.rows[0].computedValues.level_salary, null);
  assert.equal(blankLevelRes.rows[0].computedValues.warning_status, null);

  console.log('2. Testing dynamic parameter updates...');
  const customParams = DEFAULT_KPI_PARAMS.map((p) => {
    if (p.key === 'P_VIENG_THAM_THUONG') return { ...p, value: 1500000 };
    if (p.key === 'P_TIEN_MAT_RATE') return { ...p, value: 0.001 }; // 0.1%
    return p;
  });
  const resCustomParam = evaluatePayrollSheet({
    columns: DEFAULT_KPI_COLUMNS,
    params: customParams,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: [DEFAULT_SAMPLE_SIMULATION_ROWS[0]],
  });
  closeTo(resCustomParam.rows[0].computedValues.visit_bonus, 1500000, 'Updated visit bonus param');
  closeTo(resCustomParam.rows[0].computedValues.cash_quarter_bonus, 1000000, 'Updated cash rate param');

  console.log('3. Testing per-cell formula override + appliedFormulas tracking...');
  const overrideRow = {
    ...DEFAULT_SAMPLE_SIMULATION_ROWS[0],
    cellFormulaOverrides: {
      visit_bonus: '=IF(D5="","",500000)',
    },
  };
  const resOverride = evaluatePayrollSheet({
    columns: DEFAULT_KPI_COLUMNS,
    params: DEFAULT_KPI_PARAMS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: [overrideRow, DEFAULT_SAMPLE_SIMULATION_ROWS[1]],
  });
  closeTo(resOverride.rows[0].computedValues.visit_bonus, 500000, 'Overridden cell uses custom formula');
  assert.equal(resOverride.rows[0].appliedFormulas.visit_bonus.isOverride, true);
  assert.equal(resOverride.rows[0].appliedFormulas.visit_bonus.formula, '=IF(D5="","",500000)');
  assert.equal(resOverride.rows[1].appliedFormulas.visit_bonus.isOverride, false);

  console.log('4. Testing adding custom column AX + formula error validation...');
  const customCols = normalizeColumnsWithLetters([
    ...DEFAULT_KPI_COLUMNS,
    {
      key: 'custom_bonus_ax',
      colLetter: 'AX',
      label: 'Thưởng thêm',
      group: 'Tùy biến',
      sourceType: 'formula',
      formulaTemplate: '=IF(D{R}="","",100000)',
      format: 'currency',
      isSalaryOutput: true,
      summable: true,
      visible: true,
    },
  ]);
  const validationOk = validateTemplateConfig(customCols, DEFAULT_KPI_PARAMS, DEFAULT_SALARY_LEVELS_FALLBACK);
  assert.equal(validationOk.valid, true, 'Custom column AX should validate cleanly');

  const brokenCols = DEFAULT_KPI_COLUMNS.map((c) =>
    c.key === 'visit_bonus' ? { ...c, formulaTemplate: '=UNKNOWN_PARAM_XYZ * 2' } : c,
  );
  const validationErr = validateTemplateConfig(brokenCols, DEFAULT_KPI_PARAMS, DEFAULT_SALARY_LEVELS_FALLBACK);
  assert.equal(validationErr.valid, false, 'Unknown named param must fail validation');
  assert.ok(validationErr.errors.length > 0);

  console.log('5. Testing STRICT Admin Salary Privacy masking...');
  const fakeAdminSheet: KpiPayrollSheetResponse = {
    id: 1,
    periodMonth: '2026-12',
    fiscalYear: 2026,
    quarter: 3,
    quarterLabel: 'Q3/2026',
    isQuarterSettlement: true,
    status: 'DRAFT',
    templateId: 1,
    templateName: 'Default',
    salaryLevelSetId: null,
    salaryLevelSetName: 'Default',
    params: DEFAULT_KPI_PARAMS,
    columns: DEFAULT_KPI_COLUMNS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: [
      {
        saleId: 101,
        rowNumber: 5,
        employeeCode: 'NKDS01',
        fullName: 'Sales A',
        teamName: 'PC',
        autoLevel: 7,
        levelIsOverridden: false,
        levelOverrideNote: null,
        syncedInputs: {
          ...DEFAULT_SAMPLE_SIMULATION_ROWS[0].values,
        },
        manualInputs: { allowance: 500000, sell_out_bonus: 300000, cash_ds_quarter: 1000000000 },
        cellFormulaOverrides: {},
        computedValues: res.rows[0].computedValues,
        appliedFormulas: res.rows[0].appliedFormulas,
        formulaErrors: {},
        syncedAt: new Date().toISOString(),
      },
    ],
    totals: res.totals,
    formulaErrors: [],
    maskedColumnKeys: [],
    privacyMode: 'self_unmasked',
    lastSyncedAt: new Date().toISOString(),
    finalizedAt: null,
    finalizedBy: null,
  };

  const masked = maskSheetResponseForAdmin(fakeAdminSheet);
  assert.equal(masked.privacyMode, 'admin_masked');
  const salaryCols = DEFAULT_KPI_COLUMNS.filter((c) => c.isSalaryOutput).map((c) => c.key);
  assert.equal(salaryCols.length, 18, 'Expected 18 salary output columns masked');
  for (const key of salaryCols) {
    assert.equal(masked.rows[0].computedValues[key], null, `computedValues.${key} MUST be null for Admin`);
    assert.equal(masked.rows[0].syncedInputs[key] ?? null, null, `syncedInputs.${key} MUST be null for Admin`);
    if (key in masked.totals) {
      assert.equal(masked.totals[key], null, `totals.${key} MUST be null for Admin`);
    }
  }
  // Non-salary inputs & formulas must remain accessible to Admin
  assert.equal(masked.rows[0].computedValues.level, 7);
  closeTo(masked.rows[0].computedValues.target_ds_month, 2700000000, 'Admin still sees target_ds_month');
  closeTo(masked.rows[0].computedValues.ds_pct, 2800000000 / 2700000000, 'Admin still sees ds_pct');
  assert.equal(masked.rows[0].computedValues.warning_status, 'Đạt');
  assert.ok(masked.rows[0].appliedFormulas.period_total_payout.formula, 'Admin still sees formula string');

  // Masked status indicators (pass/fail without exposing numbers)
  assert.deepEqual(masked.rows[0].maskedStatus?.level_salary, {
    sign: 'positive',
    tone: 'pass',
    label: '> 0',
  });
  assert.deepEqual(masked.rows[0].maskedStatus?.visit_bonus, {
    sign: 'positive',
    tone: 'pass',
    label: '> 0',
  });
  assert.deepEqual(masked.rows[0].maskedStatus?.key_clawback, {
    sign: 'zero',
    tone: 'pass',
    label: 'Không thu hồi',
  });

  // Test fail/clawback & non-quarter-settlement maskedStatus on multi-row sheet
  const evalNonQuarter = evaluatePayrollSheet({
    columns: DEFAULT_KPI_COLUMNS,
    params: DEFAULT_KPI_PARAMS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: [
      {
        ...DEFAULT_SAMPLE_SIMULATION_ROWS[1],
        rowIndex: 0,
        values: { ...DEFAULT_SAMPLE_SIMULATION_ROWS[1].values, is_quarter_settlement: 0 },
      },
    ],
  });
  const maskedMulti = maskSheetResponseForAdmin({
    ...fakeAdminSheet,
    rows: [
      fakeAdminSheet.rows[0],
      {
        ...fakeAdminSheet.rows[0],
        saleId: 102,
        rowNumber: 6,
        syncedInputs: { ...DEFAULT_SAMPLE_SIMULATION_ROWS[1].values },
        manualInputs: { is_quarter_settlement: 0 },
        computedValues: evalNonQuarter.rows[0].computedValues,
        appliedFormulas: evalNonQuarter.rows[0].appliedFormulas,
      },
      {
        ...fakeAdminSheet.rows[0],
        saleId: 104,
        rowNumber: 7,
        syncedInputs: { ...DEFAULT_SAMPLE_SIMULATION_ROWS[3].values },
        manualInputs: { is_quarter_settlement: 1 },
        computedValues: res.rows[3].computedValues,
        appliedFormulas: res.rows[3].appliedFormulas,
      },
    ],
  });
  assert.deepEqual(maskedMulti.rows[1].maskedStatus?.visit_bonus, {
    sign: 'zero',
    tone: 'fail',
    label: '= 0',
  });
  assert.deepEqual(maskedMulti.rows[1].maskedStatus?.excess_quarter_bonus, {
    sign: 'zero',
    tone: 'neutral',
    label: 'Chưa chốt quý',
  });
  assert.deepEqual(maskedMulti.rows[2].maskedStatus?.key_clawback, {
    sign: 'positive',
    tone: 'fail',
    label: 'Bị thu hồi',
  });
  assert.deepEqual(maskedMulti.maskedTotalsSummary?.visit_bonus, {
    passCount: 2,
    failCount: 1,
    neutralCount: 0,
    errorCount: 0,
    totalRows: 3,
  });
  assert.deepEqual(maskedMulti.maskedTotalsSummary?.key_clawback, {
    passCount: 1,
    failCount: 1,
    neutralCount: 1,
    errorCount: 0,
    totalRows: 3,
  });

  console.log('6. Testing Excel export (Official full salary vs Sale self)...');
  const exporter = new KpiPayrollExportService();
  const officialExport = await exporter.exportOfficialSheet(fakeAdminSheet);
  assert.ok(officialExport.buffer.length > 5000, 'Official Excel export buffer generated');

  // Official export writes live salary formulas / real values, never masked placeholders
  const officialWb = new ExcelJS.Workbook();
  await officialWb.xlsx.load(officialExport.buffer as any);
  const officialWs = officialWb.getWorksheet('Mô phỏng toàn bộ')!;
  assert.ok(!String(officialWs.getCell('A1').value).includes('ẨN LƯƠNG'));
  let checkedFormulaSalaryCol = false;
  DEFAULT_KPI_COLUMNS.forEach((col, idx) => {
    if (!col.isSalaryOutput) return;
    const v: any = officialWs.getRow(DATA_START_ROW).getCell(idx + 1).value;
    assert.notEqual(v, '••••••', `Official export ${col.key} must not be masked`);
    if (fakeAdminSheet.rows[0].appliedFormulas[col.key]?.formula) {
      assert.equal(typeof v, 'object', `Official export ${col.key} must be a live formula`);
      assert.ok(v.formula, `Official export ${col.key} must contain formula text`);
      checkedFormulaSalaryCol = true;
    } else if (fakeAdminSheet.rows[0].computedValues[col.key] != null) {
      assert.equal(v, fakeAdminSheet.rows[0].computedValues[col.key], `Official export ${col.key} must contain the computed value`);
    }
  });
  assert.ok(checkedFormulaSalaryCol, 'Expected at least one salary formula column in official export');
  const totalSalaryCol = DEFAULT_KPI_COLUMNS.find((col) => col.isSalaryOutput && col.summable);
  assert.ok(totalSalaryCol, 'Expected a summable salary column');
  const totalSalaryCell: any = officialWs
    .getRow(DATA_START_ROW + fakeAdminSheet.rows.length + 1)
    .getCell(DEFAULT_KPI_COLUMNS.indexOf(totalSalaryCol!) + 1).value;
  assert.ok(typeof totalSalaryCell === 'object' && String(totalSalaryCell.formula).startsWith('SUM('), 'Official export totals must sum salary columns');

  // Verify Sale self export remaps row references (e.g. row 14 -> row 5)
  const shiftedRow = {
    ...fakeAdminSheet.rows[0],
    rowNumber: 14,
    appliedFormulas: {
      ...fakeAdminSheet.rows[0].appliedFormulas,
      target_ds_month: {
        formula: '=IF(D14="","",VLOOKUP(D14,SalaryLevels!$A$2:$C$501,2,FALSE))',
        isOverride: false,
        colLetter: 'E',
      },
      seniority_bonus: {
        formula: '=IF(D14="","",G14*P_THAM_NIEN_NAM)',
        isOverride: false,
        colLetter: 'H',
      },
    },
  };
  const filteredExport = await exporter.exportOfficialSheet({
    ...fakeAdminSheet,
    rows: [shiftedRow],
  });
  const filteredWb = new ExcelJS.Workbook();
  await filteredWb.xlsx.load(filteredExport.buffer as any);
  const filteredWs = filteredWb.getWorksheet('Mô phỏng toàn bộ')!;
  const filteredE5 = filteredWs.getRow(DATA_START_ROW).getCell(5).value as { formula?: string };
  assert.equal(
    filteredE5?.formula,
    'IF(D5="","",VLOOKUP(D5,SalaryLevels!$A$2:$C$501,2,FALSE))',
    'Filtered export must remap non-salary formula row 14 -> row 5',
  );
  const filteredH5 = filteredWs.getRow(DATA_START_ROW).getCell(8).value as { formula?: string };
  assert.equal(
    filteredH5?.formula,
    'IF(D5="","",G5*P_THAM_NIEN_NAM)',
    'Filtered export must remap salary formula row 14 -> row 5',
  );
  const selfExport = await exporter.exportMyPayroll({
    hasRow: true,
    periodMonth: '2026-12',
    fiscalYear: 2026,
    quarter: 3,
    quarterLabel: 'Q3/2026',
    isQuarterSettlement: true,
    status: 'DRAFT',
    templateName: 'Default',
    salaryLevelSetName: 'Default',
    params: DEFAULT_KPI_PARAMS,
    columns: DEFAULT_KPI_COLUMNS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    row: shiftedRow,
    privacyMode: 'self_unmasked',
  });
  assert.ok(selfExport.buffer.length > 5000, 'Self Excel export buffer generated');
  const selfWb = new ExcelJS.Workbook();
  await selfWb.xlsx.load(selfExport.buffer as any);
  const selfWs = selfWb.getWorksheet('Bảng lương KPI cá nhân')!;
  const h5Val = selfWs.getRow(DATA_START_ROW).getCell(8).value as { formula?: string };
  assert.equal(h5Val?.formula, 'IF(D5="","",G5*P_THAM_NIEN_NAM)', 'Self export must remap row 14 -> row 5');

  console.log('7. Testing isTelesale ("Bỏ qua"), per-sale visit target, and sync note...');
  const visitParam = DEFAULT_KPI_PARAMS.find((p) => p.key === 'P_VIENG_THAM_TARGET');
  assert.ok(visitParam, 'P_VIENG_THAM_TARGET param must exist');
  assert.equal(
    visitParam!.description,
    VISIT_PARAM_SYNC_NOTE,
    'P_VIENG_THAM_TARGET must carry the two-way sync note',
  );

  const telesaleAndTargetEval = evaluatePayrollSheet({
    columns: DEFAULT_KPI_COLUMNS,
    params: DEFAULT_KPI_PARAMS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: [
      {
        ...DEFAULT_SAMPLE_SIMULATION_ROWS[0],
        rowIndex: 0,
        saleId: 201,
        isTelesale: true,
        values: {
          ...DEFAULT_SAMPLE_SIMULATION_ROWS[0].values,
          visited_customers: 'Bỏ qua',
        },
      },
      {
        ...DEFAULT_SAMPLE_SIMULATION_ROWS[0],
        rowIndex: 1,
        saleId: 202,
        isTelesale: false,
        saleVisitTarget: 15,
        values: {
          ...DEFAULT_SAMPLE_SIMULATION_ROWS[0].values,
          visited_customers: 16,
        },
      },
    ],
  });

  assert.equal(
    telesaleAndTargetEval.formulaErrors.length,
    0,
    'Telesale "Bỏ qua" and per-sale target rows must evaluate without #VALUE! or formula errors',
  );
  const teleRow = telesaleAndTargetEval.rows[0];
  assert.equal(teleRow.computedValues.target_visits, 'Bỏ qua');
  assert.equal(teleRow.computedValues.visited_customers, 'Bỏ qua');
  assert.equal(teleRow.computedValues.visit_pct, 'Bỏ qua');
  assert.equal(teleRow.computedValues.visit_bonus, 'Bỏ qua');
  assert.equal(teleRow.appliedFormulas.visit_bonus?.formula, '="Bỏ qua"');
  assert.equal(
    typeof teleRow.computedValues.monthly_total_income,
    'number',
    'monthly_total_income must remain numeric when AE is "Bỏ qua"',
  );

  const customTargetRow = telesaleAndTargetEval.rows[1];
  assert.equal(customTargetRow.computedValues.target_visits, 15);
  closeTo(customTargetRow.computedValues.visit_pct, 16 / 15, 'Per-sale visit target pct');
  closeTo(customTargetRow.computedValues.visit_bonus, 1000000, '16 >= 15 earns 1,000,000 visit bonus');
  closeTo(
    telesaleAndTargetEval.totals.visit_bonus,
    1000000,
    'totals.visit_bonus must ignore Telesale "Bỏ qua" cleanly',
  );

  const maskedTele = maskSheetResponseForAdmin({
    ...fakeAdminSheet,
    rows: [
      {
        ...fakeAdminSheet.rows[0],
        saleId: 201,
        syncedInputs: {
          ...fakeAdminSheet.rows[0].syncedInputs,
          visited_customers: 'Bỏ qua',
          __is_telesale: 1,
        },
        computedValues: teleRow.computedValues,
        appliedFormulas: teleRow.appliedFormulas,
      },
    ],
    totals: telesaleAndTargetEval.totals,
  });
  assert.equal(maskedTele.rows[0].computedValues.target_visits, 'Bỏ qua');
  assert.equal(maskedTele.rows[0].computedValues.visited_customers, 'Bỏ qua');
  assert.equal(maskedTele.rows[0].computedValues.visit_pct, 'Bỏ qua');
  assert.equal(maskedTele.rows[0].computedValues.visit_bonus, null, 'AE visit_bonus stays masked for Admin');
  assert.deepEqual(maskedTele.rows[0].maskedStatus?.visit_bonus, {
    sign: 'skipped',
    tone: 'neutral',
    label: 'Bỏ qua',
  });

  console.log('8. Testing Sale Admin fixed salary...');
  const saleAdminEval = evaluatePayrollSheet({
    columns: DEFAULT_KPI_COLUMNS,
    params: DEFAULT_KPI_PARAMS,
    salaryLevels: DEFAULT_SALARY_LEVELS_FALLBACK,
    rows: [
      {
        ...DEFAULT_SAMPLE_SIMULATION_ROWS[0],
        rowIndex: 0,
        saleId: 301,
        isSaleAdmin: true,
        values: {
          ...DEFAULT_SAMPLE_SIMULATION_ROWS[0].values,
          employee_code: 'SA01',
          full_name: 'Sale Admin Test',
          fixed_salary: 15500000,
        },
      },
      {
        ...DEFAULT_SAMPLE_SIMULATION_ROWS[0],
        rowIndex: 1,
        saleId: 302,
        isSaleAdmin: true,
        values: {
          ...DEFAULT_SAMPLE_SIMULATION_ROWS[0].values,
          employee_code: 'SA02',
          full_name: 'Sale Admin Empty',
          fixed_salary: null,
        },
      },
    ],
  });
  assert.equal(saleAdminEval.formulaErrors.length, 0, 'Sale Admin must evaluate without errors');
  const saRow = saleAdminEval.rows[0];
  closeTo(saRow.computedValues.fixed_salary, 15500000, 'Sale Admin fixed_salary');
  closeTo(saRow.computedValues.monthly_total_income, 15500000, 'Sale Admin monthly_total_income = fixed_salary');
  closeTo(saRow.computedValues.period_total_payout, 15500000, 'Sale Admin period_total_payout = fixed_salary');
  assert.equal(saRow.computedValues.level_salary, 'Bỏ qua', 'Sale Admin level_salary is skipped');
  assert.equal(saRow.computedValues.ds_pct, 'Bỏ qua', 'Sale Admin ds_pct is skipped');
  assert.equal(saRow.computedValues.warning_status, 'Bỏ qua', 'Sale Admin warning_status is skipped');
  assert.equal(saRow.appliedFormulas.monthly_total_income.formula, null, 'Sale Admin total income is a literal fixed value');
  const saEmptyRow = saleAdminEval.rows[1];
  assert.equal(saEmptyRow.computedValues.fixed_salary, null, 'Empty fixed salary stays null');
  assert.equal(saEmptyRow.computedValues.monthly_total_income, null, 'Empty fixed salary leaves total income blank');

  console.log('ALL KPI PAYROLL BACKEND TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
