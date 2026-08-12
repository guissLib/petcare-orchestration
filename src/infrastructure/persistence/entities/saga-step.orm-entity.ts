import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

export type SagaStepType =
  | 'payment-intent'
  | 'compensable-payment'
  | 'pivot-booking'
  | 'retryable-notification'
  | 'compensation-payment-refund'
  | 'compensation-booking-cancel';

export type SagaStepStatus =
  'pending' | 'retrying' | 'completed' | 'failed' | 'compensated';

@Entity({ name: 'saga_steps' })
@Index('UQ_saga_step', ['sagaId', 'name'], { unique: true })
export class SagaStepOrmEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id!: string;

  @Column({ name: 'saga_id', type: 'varchar', length: 64 })
  sagaId!: string;

  @Column({ type: 'varchar', length: 64 })
  name!: string;

  @Column({ name: 'transaction_type', type: 'varchar', length: 64 })
  transactionType!: SagaStepType;

  @Column({ type: 'varchar', length: 16 })
  status!: SagaStepStatus;

  @Column({ type: 'int', unsigned: true, default: 0 })
  attempts!: number;

  @Column({ name: 'max_attempts', type: 'int', unsigned: true, default: 5 })
  maxAttempts!: number;

  @Column({ name: 'last_error', type: 'varchar', length: 500, nullable: true })
  lastError!: string | null;

  @Column({
    name: 'completed_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
  })
  completedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}
