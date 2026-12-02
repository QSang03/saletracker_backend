import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { KpiPayrollColumn, KpiPayrollParam } from '../kpi-payroll.types';

/**
 * Phiên bản bộ công thức & thông số tính lương KPI (theo đợt hiệu lực).
 * Cho phép admin cấu hình toàn bộ tham số, công thức mặc định của từng cột,
 * thêm/ẩn/sắp xếp cột mà không sửa code.
 */
@Entity('kpi_formula_templates')
@Index('idx_kpi_formula_templates_dates', ['effective_from', 'effective_to'])
export class KpiFormulaTemplate {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 255 })
  name: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  /** Ngày bắt đầu hiệu lực (YYYY-MM-DD). */
  @Column({ type: 'date' })
  effective_from: string;

  /** Ngày kết thúc hiệu lực (YYYY-MM-DD). */
  @Column({ type: 'date' })
  effective_to: string;

  /** Liên kết tuỳ chọn sang đợt bảng lương Level (`salary_level_sets.id`). */
  @Column({ type: 'int', nullable: true })
  salary_level_set_id: number | null;

  @Column({ type: 'json' })
  params_json: KpiPayrollParam[];

  @Column({ type: 'json' })
  columns_json: KpiPayrollColumn[];

  @Column({ type: 'boolean', default: false })
  is_default: boolean;

  @Column({ type: 'int', nullable: true })
  created_by: number | null;

  @Column({ type: 'int', nullable: true })
  updated_by: number | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
