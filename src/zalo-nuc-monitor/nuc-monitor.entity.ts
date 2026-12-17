import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { MonitorState } from './monitor-state';

@Entity('zalo_nuc_monitor')
export class NucMonitor {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id: string;

  @Column({ type: 'json' })
  state: MonitorState;
}
