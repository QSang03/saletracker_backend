import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import {
  KpiPayrollColumn,
  KpiPayrollParam,
  SalaryLevelEntry,
} from '../kpi-payroll.types';

export enum KpiPayrollSheetStatus {
  DRAFT = 'DRAFT',
  FINALIZED = 'FINALIZED',
}

export interface KpiPayrollTemplateSnapshot {
  templateId: number | null;
  templateName: string | null;
  salaryLevelSetId: number | null;
  salaryLevelSetName: string | null;
  params: KpiPayrollParam[];
  columns: KpiPayrollColumn[];
}

/**
 * Bảng tính lương KPI theo kỳ tháng (`YYYY-MM`).
 * Khi `status = FINALIZED`, toàn bộ công thức, thông số và bảng Level tại
 * thời điểm chốt được đóng băng trong `template_snapshot_json` và
 * `salary_levels_snapshot_json` để chỉnh sửa chính sách tương lai không làm
 * sai lệch số liệu lịch sử.
 */
@Entity('kpi_payroll_sheets')
@Index('uq_kpi_payroll_sheets_period', ['period_month'], { unique: true })
@Index('idx_kpi_payroll_sheets_quarter', ['fiscal_year', 'quarter'])
export class KpiPayrollSheet {
  @PrimaryGeneratedColumn()
  id: number;

  /** `YYYY-MM`. */
  @Column({ type: 'char', length: 7 })
  period_month: string;

  /** Năm bắt đầu năm tài chính (theo `nkm-fiscal.ts`). */
  @Column({ type: 'int' })
  fiscal_year: number;

  /** Quý tài chính (1..4: Q1 = T4-6, Q4 = T1-3). */
  @Column({ type: 'tinyint' })
  quarter: number;

  /** Kỳ này có bật chốt quý mặc định (AJ = 1) hay không. */
  @Column({ type: 'boolean', default: false })
  is_quarter_settlement: boolean;

  @Column({
    type: 'enum',
    enum: KpiPayrollSheetStatus,
    default: KpiPayrollSheetStatus.DRAFT,
  })
  status: KpiPayrollSheetStatus;

  @Column({ type: 'int', nullable: true })
  template_id: number | null;

  @Column({ type: 'json', nullable: true })
  template_snapshot_json: KpiPayrollTemplateSnapshot | null;

  @Column({ type: 'json', nullable: true })
  salary_levels_snapshot_json: SalaryLevelEntry[] | null;

  @Column({ type: 'datetime', nullable: true })
  last_synced_at: Date | null;

  @Column({ type: 'datetime', nullable: true })
  finalized_at: Date | null;

  @Column({ type: 'int', nullable: true })
  finalized_by: number | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
