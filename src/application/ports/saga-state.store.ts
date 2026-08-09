import type {
  PaymentConfirmedMessage,
  SagaMessage,
} from '../contracts/saga-message.contract';

export const SAGA_STATE_STORE = Symbol('SAGA_STATE_STORE');

export interface SagaStateStore {
  startFromPayment(message: PaymentConfirmedMessage): Promise<string>;
  bookingConfirmed(message: SagaMessage): Promise<void>;
  bookingConfirmationFailed(message: SagaMessage): Promise<void>;
  notificationSent(message: SagaMessage): Promise<void>;
  notificationFailed(message: SagaMessage): Promise<void>;
  paymentRefunded(message: SagaMessage): Promise<void>;
  paymentRefundFailed(message: SagaMessage): Promise<void>;
  bookingCancelled(message: SagaMessage): Promise<void>;
  bookingCancellationFailed(message: SagaMessage): Promise<void>;
}
