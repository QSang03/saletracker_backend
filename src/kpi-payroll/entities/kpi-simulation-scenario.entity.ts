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
  PayrollRowInput,
} from '../kpi-payroll.types';

export enum KpiSimulationScope {
  ADMIN_SANDBOX = 'admin_sandbox',
  PERSONAL = 'personal',
}

/**
 * Kịch bản mô phỏng tách biệt hoàn toàn với bảng tính lương thực tế:
 * - `admin_sandbox`: Admin thử nghiệm công thức/thông số trên dữ liệu giả định
 *   (tuyệt đối không nạp số lương thật của nhân viên khác) rồi mới áp dụng
 *   bộ công thức/thông số sang kỳ chính thức.
 * - `personal`: Sale tự mô phỏng thu nhập cá nhân của mình (tương ứng sheet
 *   `Mô phỏng cá nhân` trong file Excel).
 */
@Entity('kpi_simulation_scenarios')
@Index('idx_kpi_sim_owner_scope', ['scope', 'owner_user_id'])
export class KpiSimulationScenario {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 255 })
  name: string;

  @Column({
    type: 'enum',
    enum: KpiSimulationScope,
    default: KpiSimulationScope.PERSONAL,
  })
  scope: KpiSimulationScope;

  @Column({ type: 'int' })
  owner_user_id: number;

  @Column({ type: 'int', nullable: true })
  template_id: number | null;

  @Column({ type: 'json' })
  params_json: KpiPayrollParam[];

  @Column({ type: 'json' })
  columns_json: KpiPayrollColumn[];

  @Column({ type: 'json' })
  rows_json: PayrollRowInput[];

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
