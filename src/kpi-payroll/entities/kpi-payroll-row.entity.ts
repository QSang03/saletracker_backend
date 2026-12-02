import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { AppliedCellFormula } from '../kpi-payroll.types';

/**
 * Dữ liệu từng nhân sự trong một kỳ bảng lương KPI (`kpi_payroll_sheets`).
 * Tách rõ:
 * - `synced_inputs_json`: số liệu kéo tự động từ hệ thống
 * - `manual_inputs_json`: số liệu Admin nhập tay hoặc ghi đè (bao gồm Level ghi đè, AH, AO, G, I, K...)
 * - `cell_formula_overrides_json`: công thức riêng ghi đè cho từng ô của nhân sự này
 * - `computed_values_json`: kết quả tính bởi HyperFormula trên BE
 * - `applied_formulas_json`: công thức thực tế đang áp dụng ở mỗi cột cho nhân sự này
 */
@Entity('kpi_payroll_rows')
@Index('uq_kpi_payroll_rows_sheet_sale', ['sheet_id', 'sale_id'], {
  unique: true,
})
@Index('idx_kpi_payroll_rows_sale', ['sale_id'])
export class KpiPayrollRow {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  sheet_id: number;

  @Column({ type: 'int' })
  sale_id: number;

  @Column({ type: 'varchar', length: 64 })
  employee_code: string;

  @Column({ type: 'varchar', length: 255 })
  full_name: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  team_name: string | null;

  /** Level tự suy từ Target DS quý / 3 tại lần đồng bộ gần nhất. */
  @Column({ type: 'int', nullable: true })
  auto_level: number | null;

  /** TRUE khi Level đang dùng là số ghi đè thủ công bởi Admin. */
  @Column({ type: 'boolean', default: false })
  level_is_overridden: boolean;

  @Column({ type: 'varchar', length: 255, nullable: true })
  level_override_note: string | null;

  @Column({ type: 'json' })
  synced_inputs_json: Record<string, string | number | null>;

  @Column({ type: 'json' })
  manual_inputs_json: Record<string, string | number | null>;

  @Column({ type: 'json' })
  cell_formula_overrides_json: Record<string, string>;

  @Column({ type: 'json' })
  computed_values_json: Record<string, string | number | null>;

  @Column({ type: 'json' })
  applied_formulas_json: Record<string, AppliedCellFormula>;

  @Column({ type: 'json', nullable: true })
  formula_errors_json: Record<string, string> | null;

  @Column({ type: 'datetime', nullable: true })
  synced_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
