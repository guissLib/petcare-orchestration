import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type {
  PaymentConfirmedMessage,
  SagaMessage,
} from './contracts/saga-message.contract';
import {
  requiredNumber,
  requiredText,
} from './contracts/saga-message.contract';
import { MESSAGE_BUS } from './ports/message-bus.port';
import type { MessageBus } from './ports/message-bus.port';
import { SAGA_STATE_STORE } from './ports/saga-state.store';
import type { SagaStateStore } from './ports/saga-state.store';

@Injectable()
export class SagaOrchestratorService implements OnModuleInit {
  private readonly logger = new Logger(SagaOrchestratorService.name);

  constructor(
    @Inject(MESSAGE_BUS)
    private readonly messages: MessageBus,
    @Inject(SAGA_STATE_STORE)
    private readonly state: SagaStateStore,
  ) {}

  onModuleInit() {
    this.messages.register(
      'orchestration.payment-confirmed',
      'payment.confirmed',
      (message: SagaMessage) => this.paymentConfirmed(message),
    );
    this.messages.register(
      'orchestration.booking-confirmed',
      'booking.confirmed',
      (message: SagaMessage) => this.bookingConfirmed(message),
    );
    this.messages.register(
      'orchestration.booking-failed',
      'booking.confirmation.failed',
      (message: SagaMessage) => this.bookingConfirmationFailed(message),
    );
    this.messages.register(
      'orchestration.notification-sent',
      'notification.sent',
      (message: SagaMessage) => this.notificationSent(message),
    );
    this.messages.register(
      'orchestration.notification-failed',
      'notification.failed',
      (message: SagaMessage) => this.notificationFailed(message),
    );
    this.messages.register(
      'orchestration.payment-refunded',
      'payment.refunded',
      (message: SagaMessage) => this.paymentRefunded(message),
    );
    this.messages.register(
      'orchestration.payment-refund-failed',
      'payment.refund.failed',
      (message: SagaMessage) => this.paymentRefundFailed(message),
    );
    this.messages.register(
      'orchestration.booking-cancelled',
      'booking.cancelled',
      (message: SagaMessage) => this.bookingCancelled(message),
    );
    this.messages.register(
      'orchestration.booking-cancellation-failed',
      'booking.cancellation.failed',
      (message: SagaMessage) => this.bookingCancellationFailed(message),
    );
  }

  private async paymentConfirmed(message: SagaMessage) {
    const payment = toPaymentConfirmed(message);
    const sagaId = await this.state.startFromPayment(payment);
    this.logger.log(
      `Saga iniciada sagaId=${sagaId} paymentId=${payment.paymentId} bookingId=${payment.bookingId}`,
    );
  }

  private async bookingConfirmed(message: SagaMessage) {
    await this.state.bookingConfirmed(message);
    this.logger.log(
      `Saga avanzó a notificación sagaId=${message.sagaId} bookingId=${message.bookingId}`,
    );
  }

  private async bookingConfirmationFailed(message: SagaMessage) {
    await this.state.bookingConfirmationFailed(message);
    this.logger.warn(
      `Saga inició compensación sagaId=${message.sagaId} bookingId=${message.bookingId}`,
    );
  }

  private async notificationSent(message: SagaMessage) {
    await this.state.notificationSent(message);
    this.logger.log(`Saga completada sagaId=${message.sagaId}`);
  }

  private async notificationFailed(message: SagaMessage) {
    await this.state.notificationFailed(message);
    this.logger.warn(
      `Saga reintentará notificación sagaId=${message.sagaId} attempt=${message.attempt}`,
    );
  }

  private async paymentRefunded(message: SagaMessage) {
    await this.state.paymentRefunded(message);
    this.logger.log(`Compensación de pago completada sagaId=${message.sagaId}`);
  }

  private async paymentRefundFailed(message: SagaMessage) {
    await this.state.paymentRefundFailed(message);
    this.logger.warn(
      `Saga reintentará compensación de pago sagaId=${message.sagaId} attempt=${message.attempt}`,
    );
  }

  private async bookingCancelled(message: SagaMessage) {
    await this.state.bookingCancelled(message);
    this.logger.log(
      `Compensación de booking completada sagaId=${message.sagaId}`,
    );
  }

  private async bookingCancellationFailed(message: SagaMessage) {
    await this.state.bookingCancellationFailed(message);
    this.logger.warn(
      `Saga reintentará compensación de booking sagaId=${message.sagaId} attempt=${message.attempt}`,
    );
  }
}

function toPaymentConfirmed(message: SagaMessage): PaymentConfirmedMessage {
  return {
    ...message,
    eventName: 'payment.confirmed',
    paymentId: requiredText(message.paymentId, 'paymentId'),
    bookingId: requiredText(message.bookingId, 'bookingId'),
    userId: requiredText(message.userId, 'userId'),
    providerId: requiredText(message.providerId, 'providerId'),
    amount: requiredNumber(message.amount, 'amount'),
    currency: requiredText(message.currency, 'currency'),
  };
}
