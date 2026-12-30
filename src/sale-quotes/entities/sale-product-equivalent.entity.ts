import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity('sale_product_equivalents')
export class SaleProductEquivalent {
  @PrimaryColumn({ name: 'source_code', type: 'varchar', length: 255 })
  sourceCode: string;

  @PrimaryColumn({ name: 'replacement_code', type: 'varchar', length: 255 })
  replacementCode: string;

  @Column({ type: 'varchar', length: 1000 })
  note: string;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
