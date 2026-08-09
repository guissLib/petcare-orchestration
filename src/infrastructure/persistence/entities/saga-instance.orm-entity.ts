import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

export type SagaStatus =
  | 'booking-confirmation-pending'
  | 'notification-pending'
  | 'compensating'
  | 'completed'
  | 'completed-with-notification-failure'
  | 'compensated'
  | 'failed';

@Entity({ name: 'saga_instances' })
@Index('UQ_saga_booking_payment', ['bookingId', 'paymentId'], {
  unique: true,
})
export class SagaInstanceOrmEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id!: string;

  @Column({ name: 'booking_id', type: 'varchar', length: 64 })
  bookingId!: string;

  @Column({ name: 'payment_id', type: 'varchar', length: 64 })
  paymentId!: string;

  @Column({ name: 'user_id', type: 'varchar', length: 64 })
  userId!: string;

  @Column({ name: 'provider_id', type: 'varchar', length: 64 })
  providerId!: string;

  @Column({ type: 'int', unsigned: true })
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ type: 'varchar', length: 64 })
  status!: SagaStatus;

  @Column({ name: 'last_error', type: 'varchar', length: 500, nullable: true })
  lastError!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}
