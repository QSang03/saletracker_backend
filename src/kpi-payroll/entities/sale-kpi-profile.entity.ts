import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Hồ sơ thông số cá nhân ổn định của từng Sale phục vụ bảng lương KPI:
 * - Ghi đè Level thủ công (`level_override`) nếu khác với mức tự suy từ Target quý / 3
 * - Số năm thâm niên (`seniority_years`)
 * - Bằng cấp (`education_level`)
 * - Phụ cấp cố định mặc định (`default_allowance`)
 */
@Entity('sale_kpi_profiles')
@Index('uq_sale_kpi_profiles_sale', ['sale_id'], { unique: true })
export class SaleKpiProfile {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'int' })
  sale_id: number;

  @Column({ type: 'int', nullable: true })
  level_override: number | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  level_override_note: string | null;

  @Column({ type: 'decimal', precision: 5, scale: 2, default: 0 })
  seniority_years: number;

  @Column({ type: 'varchar', length: 64, nullable: true })
  education_level: string | null;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0 })
  default_allowance: number;

  @Column({ type: 'int', nullable: true })
  updated_by: number | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
