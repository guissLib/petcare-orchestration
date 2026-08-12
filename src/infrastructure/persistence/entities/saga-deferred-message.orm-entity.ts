import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';
import type { SagaMessage } from '../../../application/contracts/saga-message.contract';

@Entity({ name: 'saga_deferred_messages' })
@Index('IDX_saga_deferred_booking_payment', ['bookingId', 'paymentId'])
export class SagaDeferredMessageOrmEntity {
  @PrimaryColumn({ name: 'event_id', type: 'varchar', length: 64 })
  eventId!: string;

  @Column({ name: 'event_name', type: 'varchar', length: 64 })
  eventName!: SagaMessage['eventName'];

  @Column({ name: 'booking_id', type: 'varchar', length: 64 })
  bookingId!: string;

  @Column({ name: 'payment_id', type: 'varchar', length: 64 })
  paymentId!: string;

  @Column({ type: 'json' })
  payload!: SagaMessage;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;
}
