import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { SalaryLevel } from './salary_level.entity';

/**
 * MỘT ĐỢT bảng level lương — ví dụ "Cơ chế lương năm 2026" chỉ áp dụng cho
 * các quý nằm trong 2026. Cùng lúc có thể tồn tại nhiều đợt; khi chấm lương
 * cho một quý, chọn đợt có `effective_from` muộn nhất mà vẫn giao với khoảng
 * quý (xem `SalaryLevelsService.resolveSetForQuarter`).
 *
 * `effective_from`/`effective_to` là DATE (không giờ) — so sánh chuỗi
 * 'YYYY-MM-DD' với khoảng quý của báo cáo.
 */
@Entity({ name: 'salary_level_sets' })
export class SalaryLevelSet {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 255 })
  name: string;

  /** Ngày bắt đầu áp dụng (ví dụ '2026-01-01'). */
  @Column({ type: 'date' })
  effective_from: string;

  /** Ngày kết thúc áp dụng (ví dụ '2026-12-31'). */
  @Column({ type: 'date' })
  effective_to: string;

  @OneToMany(() => SalaryLevel, (level) => level.set)
  levels: SalaryLevel[];

  @CreateDateColumn({ name: 'created_at' })
  created_at: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updated_at: Date;
}
