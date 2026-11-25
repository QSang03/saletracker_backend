import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { KpiSlaResponseType } from './kpi-sla-interval.entity';

/** Nguồn miễn vi phạm: duyệt khiếu nại, admin hủy, hoặc AI tự loại. */
export enum KpiSlaWaiveSource {
  APPEAL = 'appeal',
  ADMIN = 'admin',
  AI = 'ai',
}

/**
 * Trạng thái sàng lọc AI. `pending` bị ẩn khỏi UI/KPI; `dismissed` cũng bị ẩn
 * khỏi danh sách mặc định nhưng vẫn xem được trong tab "Đã miễn trừ" để audit.
 * NULL = dòng cũ trước khi có tính năng — vẫn hiển thị bình thường.
 */
export enum KpiSlaScreeningStatus {
  PENDING = 'pending',
  CONFIRMED = 'confirmed',
  DISMISSED = 'dismissed',
  ERROR = 'error',
}

/**
 * Sự kiện vi phạm SLA 2 giờ — nguồn để chấm tiêu chí `sla_phan_hoi_2h`.
 *
 * Mỗi lượt chờ quá hạn = 1 dòng. Khi sale phản hồi muộn, dòng được cập nhật
 * `responded_time`/`response_type` nhưng vẫn giữ vi phạm. `is_waived=1` khi
 * khiếu nại được duyệt (Sprint 5).
 */
@Entity('kpi_sla_violations')
@Index('uq_kpi_sla_violation_inbound', ['first_inbound_message_id'], {
  unique: true,
})
@Index('idx_kpi_sla_violation_sale_period', ['sale_id', 'period'])
@Index('idx_kpi_sla_violation_customer', ['customer_code'])
@Index('idx_kpi_sla_violation_screening', ['screening_status', 'created_at'])
export class KpiSlaViolation {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id: number;

  @Column({ type: 'int' })
  sale_id: number;

  @Column({ type: 'varchar', length: 64 })
  customer_code: string;

  @Column({ type: 'bigint', nullable: true })
  conversation_id: number | null;

  @Column({ type: 'bigint' })
  first_inbound_message_id: number;

  @Column({ type: 'datetime' })
  inbound_time: Date;

  @Column({ type: 'datetime' })
  sla_deadline: Date;

  @Column({ type: 'datetime', nullable: true })
  responded_time: Date | null;

  @Column({
    type: 'enum',
    enum: KpiSlaResponseType,
    default: KpiSlaResponseType.NONE,
  })
  response_type: KpiSlaResponseType;

  @Column({ type: 'int', default: 1 })
  inbound_message_count: number;

  /** `YYYY-MM` của inbound_time. */
  @Column({ type: 'char', length: 7 })
  period: string;

  @Column({ type: 'boolean', default: false })
  is_waived: boolean;

  /** Người miễn vi phạm: reviewer duyệt khiếu nại hoặc admin hủy thủ công. */
  @Column({ type: 'int', nullable: true })
  waived_by: number | null;

  @Column({
    type: 'enum',
    enum: KpiSlaWaiveSource,
    nullable: true,
  })
  waive_source: KpiSlaWaiveSource | null;

  /** Lý do miễn — bắt buộc khi admin hủy thủ công để có dấu vết. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  waive_reason: string | null;

  @Column({ type: 'datetime', nullable: true })
  waived_at: Date | null;

  @Column({
    type: 'enum',
    enum: KpiSlaScreeningStatus,
    nullable: true,
  })
  screening_status: KpiSlaScreeningStatus | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  screening_category: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  screening_reason: string | null;

  @Column({ type: 'decimal', precision: 5, scale: 4, nullable: true })
  screening_confidence: string | null;

  @Column({ type: 'tinyint', default: 0 })
  screening_attempts: number;

  @Column({ type: 'datetime', nullable: true })
  screened_at: Date | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  screening_model: string | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
