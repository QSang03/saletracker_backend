import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import {
  KpiPayrollColumn,
  KpiPayrollParam,
  PayrollRowInput,
  SalaryLevelEntry,
} from '../kpi-payroll.types';

export class CreateFormulaTemplateDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'effective_from phải có định dạng YYYY-MM-DD',
  })
  effective_from: string;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'effective_to phải có định dạng YYYY-MM-DD',
  })
  effective_to: string;

  @IsOptional()
  @IsInt()
  salary_level_set_id?: number | null;

  @IsArray()
  params: KpiPayrollParam[];

  @IsArray()
  columns: KpiPayrollColumn[];

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;
}

export class UpdateFormulaTemplateDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  effective_from?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  effective_to?: string;

  @IsOptional()
  @IsInt()
  salary_level_set_id?: number | null;

  @IsOptional()
  @IsArray()
  params?: KpiPayrollParam[];

  @IsOptional()
  @IsArray()
  columns?: KpiPayrollColumn[];

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;
}

export class ValidateFormulaTemplateDto {
  @IsArray()
  params: KpiPayrollParam[];

  @IsArray()
  columns: KpiPayrollColumn[];

  @IsOptional()
  @IsInt()
  salary_level_set_id?: number | null;

  @IsOptional()
  @IsArray()
  salary_levels?: SalaryLevelEntry[];
}

export class UpdatePayrollRowDto {
  /** Giá trị nhập tay / ghi đè theo `col.key`, gán `null` để xóa ghi đè. */
  @IsOptional()
  @IsObject()
  manualInputs?: Record<string, string | number | null>;

  /** Công thức riêng cho từng ô theo `col.key`, gán `null` hoặc `""` để quay về công thức mặc định cột. */
  @IsOptional()
  @IsObject()
  cellFormulaOverrides?: Record<string, string | null>;

  /** Ghi chú khi Admin ghi đè Level thủ công. */
  @IsOptional()
  @IsString()
  levelOverrideNote?: string | null;

  /** TRUE để hủy ghi đè Level, đưa Level quay lại tính tự động theo Target DS quý / 3. */
  @IsOptional()
  @IsBoolean()
  revertLevelOverride?: boolean;

  /** TRUE để đồng bộ các trường hồ sơ (thâm niên, bằng cấp, phụ cấp, level override) vào `sale_kpi_profiles`. */
  @IsOptional()
  @IsBoolean()
  saveToProfile?: boolean;
}

export class UpdateTeamFixedSalaryDto {
  /** Lương cố định của nhân sự Sale Admin (null = xóa trống). */
  @IsOptional()
  @IsNumber()
  @Min(0)
  fixedSalary?: number | null;
}

export class UpdateSheetConfigDto {
  @IsOptional()
  @IsInt()
  templateId?: number;

  @IsOptional()
  @IsArray()
  params?: KpiPayrollParam[];

  @IsOptional()
  @IsArray()
  columns?: KpiPayrollColumn[];

  @IsOptional()
  @IsBoolean()
  isQuarterSettlement?: boolean;

  @IsOptional()
  @IsInt()
  salaryLevelSetId?: number | null;
}

export class ApplyTemplateToSheetDto {
  @IsOptional()
  @IsInt()
  templateId?: number;

  @IsOptional()
  @IsArray()
  params?: KpiPayrollParam[];

  @IsOptional()
  @IsArray()
  columns?: KpiPayrollColumn[];

  /** Nếu true, tạo thêm hoặc cập nhật template mới để tái sử dụng cho kỳ sau. */
  @IsOptional()
  @IsBoolean()
  saveAsNewTemplate?: boolean;

  @IsOptional()
  @IsString()
  newTemplateName?: string;
}

export class UpsertSaleKpiProfileDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  level_override?: number | null;

  @IsOptional()
  @IsString()
  level_override_note?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(60)
  seniority_years?: number;

  @IsOptional()
  @IsString()
  @IsIn(['PTTH', 'Trung cấp', 'Cao đẳng', 'Đại học', null, ''])
  education_level?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  default_allowance?: number;
}

export class SaveSimulationScenarioDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsInt()
  template_id?: number | null;

  @IsArray()
  params: KpiPayrollParam[];

  @IsArray()
  columns: KpiPayrollColumn[];

  @IsArray()
  rows: PayrollRowInput[];
}

export class UpdateSimulationScenarioDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsInt()
  template_id?: number | null;

  @IsOptional()
  @IsArray()
  params?: KpiPayrollParam[];

  @IsOptional()
  @IsArray()
  columns?: KpiPayrollColumn[];

  @IsOptional()
  @IsArray()
  rows?: PayrollRowInput[];
}

export class EvaluateSimulationDto {
  @IsArray()
  params: KpiPayrollParam[];

  @IsArray()
  columns: KpiPayrollColumn[];

  @IsArray()
  rows: PayrollRowInput[];

  @IsOptional()
  @IsInt()
  salary_level_set_id?: number | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  period_month?: string;
}
