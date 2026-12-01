import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { SalaryLevelSet } from './salary_level_set.entity';

/**
 * MỘT DÒNG bảng level lương thuộc một đợt (`SalaryLevelSet`) — 3 cột chính
 * của file Excel "Level_Luong.xlsx":
 * - `level`            ← cột "Mức"
 * - `revenue_threshold`← cột "Doanh số Tháng Theo Level mức doanh số"
 * - `monthly_salary`   ← cột "Lương theo Doanh Số Tháng"
 *
 * Quy tắc chấm: sale đạt MỨC CAO NHẤT có `revenue_threshold <= doanh số
 * tháng` (doanh số tháng = Chỉ tiêu Quý / 3).
 */
@Entity({ name: 'salary_levels' })
@Index('idx_salary_levels_set', ['set'])
export class SalaryLevel {
  @PrimaryGeneratedColumn()
  id: number;

  /** "Mức" — số thứ tự mức lương trong đợt (1, 2, … 50). */
  @Column({ type: 'int' })
  level: number;

  /** Ngưỡng doanh số tháng để ĐẠT mức này (>= ngưỡng). */
  @Column({ type: 'decimal', precision: 18, scale: 2 })
  revenue_threshold: number;

  /** Lương theo doanh số tháng nhận được khi đạt mức. */
  @Column({ type: 'decimal', precision: 18, scale: 2 })
  monthly_salary: number;

  @ManyToOne(() => SalaryLevelSet, (set) => set.levels, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'set_id' })
  set: SalaryLevelSet;

  @CreateDateColumn({ name: 'created_at' })
  created_at: Date;
}
