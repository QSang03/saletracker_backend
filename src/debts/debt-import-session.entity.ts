import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../users/user.entity';

export const DEBT_IMPORT_APPLIED = 'applied';
export const DEBT_IMPORT_ROLLED_BACK = 'rolled_back';

/** Lịch sử mỗi lần upload công nợ, kể cả session đã rollback. */
@Entity('debt_import_sessions')
export class DebtImportSession {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 100, unique: true })
  import_session_id: string;

  /** Đường dẫn tương đối trong uploads/, ví dụ uploads/import_27_11_2026_090000.xlsx */
  @Column({ type: 'varchar', length: 255, nullable: true })
  file_path: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  original_name: string | null;

  @Column({ type: 'int', default: 0 })
  total_rows: number;

  @Column({ type: 'int', default: 0 })
  imported_count: number;

  @Column({ type: 'int', default: 0 })
  error_count: number;

  @Column({ type: 'varchar', length: 20, default: DEBT_IMPORT_APPLIED })
  status: string;

  @Column({ type: 'int', nullable: true })
  created_by: number | null;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'created_by' })
  createdBy: User | null;

  @Column({ type: 'datetime', nullable: true })
  rolled_back_at: Date | null;

  @Column({ type: 'int', nullable: true })
  rolled_back_by: number | null;

  /** Được set bởi cron dọn file sau 3 ngày. */
  @Column({ type: 'datetime', nullable: true })
  file_deleted_at: Date | null;

  @CreateDateColumn({ type: 'datetime' })
  created_at: Date;

  @UpdateDateColumn({ type: 'datetime' })
  updated_at: Date;
}
