import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * Nhật ký lỗi / cảnh báo của mọi job đồng bộ dữ liệu.
 *
 * Mục đích:
 * - Tra lại lỗi cũ (không phụ thuộc log console/file xoay vòng).
 * - Lưu đầy đủ error message, stack trace và detail JSON (danh sách sale lỗi...).
 * - Theo dõi trạng thái gửi Telegram để tránh spam / biết cảnh báo lỗi.
 */
@Entity('sync_error_logs')
@Index('idx_sync_error_logs_job_created', ['job_key', 'created_at'])
@Index('idx_sync_error_logs_ref', ['ref_key'])
@Index('idx_sync_error_logs_source_status', ['source', 'status'])
export class SyncErrorLog {
  @PrimaryGeneratedColumn()
  id: number;

  /** Hệ thống gửi: `nest` hoặc `python`. */
  @Column({ type: 'varchar', length: 32, default: 'nest' })
  source: string;

  /** Mã job: nkm.revenue.daily, nkm.quarter_target, kpi_payroll.auto_sync... */
  @Column({ type: 'varchar', length: 128 })
  job_key: string;

  /** Tên hiển thị của job. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  job_name: string | null;

  /** Ngày/kỳ bị ảnh hưởng: 2026-12-30, 2026-12, 2026-Q3... */
  @Column({ type: 'varchar', length: 64, nullable: true })
  ref_key: string | null;

  /** FAILED | STALE | WARN | RECOVERED */
  @Column({ type: 'varchar', length: 32, default: 'FAILED' })
  status: string;

  @Column({ type: 'datetime', nullable: true })
  started_at: Date | null;

  @Column({ type: 'datetime', nullable: true })
  finished_at: Date | null;

  @Column({ type: 'int', nullable: true })
  duration_ms: number | null;

  @Column({ type: 'text', nullable: true })
  error_message: string | null;

  @Column({ type: 'longtext', nullable: true })
  error_stack: string | null;

  @Column({ type: 'json', nullable: true })
  detail_json: Record<string, unknown> | null;

  @Column({ type: 'boolean', default: false })
  alert_sent: boolean;

  @Column({ type: 'text', nullable: true })
  alert_error: string | null;

  @CreateDateColumn()
  created_at: Date;
}
