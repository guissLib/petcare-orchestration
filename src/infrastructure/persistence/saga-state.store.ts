import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import {
  createSagaMessage,
  requiredNumber,
  requiredText,
  type BookingRequestedMessage,
  type PaymentConfirmedMessage,
  type SagaMessage,
} from '../../application/contracts/saga-message.contract';
import type { SagaStateStore } from '../../application/ports/saga-state.store';
import { SagaInstanceOrmEntity } from './entities/saga-instance.orm-entity';
import {
  SagaStepOrmEntity,
  type SagaStepStatus,
  type SagaStepType,
} from './entities/saga-step.orm-entity';
import { SagaOutboxMessageOrmEntity } from './entities/saga-outbox-message.orm-entity';
import { SagaDeferredMessageOrmEntity } from './entities/saga-deferred-message.orm-entity';

const BOOKING_STEP = 'booking-confirmation';
const PAYMENT_INTENT_STEP = 'payment-intent';
const PAYMENT_CAPTURE_STEP = 'payment-capture';
const NOTIFICATION_STEP = 'booking-notification';
const PAYMENT_REFUND_STEP = 'payment-refund';
const BOOKING_CANCEL_STEP = 'booking-cancel';

@Injectable()
export class SagaStateStoreService implements SagaStateStore {
  constructor(private readonly dataSource: DataSource) {}

  async startFromBooking(message: BookingRequestedMessage) {
    const fields = bookingMessageFields(message);
    try {
      return await this.dataSource.transaction(async (manager) => {
        const sagaRepository = manager.getRepository(SagaInstanceOrmEntity);
        const existing = await sagaRepository.findOne({
          where: {
            bookingId: fields.bookingId,
            paymentId: fields.paymentId,
          },
        });
        if (existing) {
          return existing.id;
        }

        const saga = await sagaRepository.save(
          sagaRepository.create({
            id: `saga_${randomUUID()}`,
            ...fields,
            mockPaymentToken: null,
            status: 'payment-intent-pending',
            lastError: null,
          }),
        );
        await this.ensureStep(
          manager,
          saga.id,
          PAYMENT_INTENT_STEP,
          'payment-intent',
          'pending',
          1,
        );
        await this.ensureStep(
          manager,
          saga.id,
          PAYMENT_CAPTURE_STEP,
          'compensable-payment',
          'pending',
          0,
        );
        await this.ensureStep(
          manager,
          saga.id,
          BOOKING_STEP,
          'pivot-booking',
          'pending',
          0,
        );
        await this.enqueue(
          manager,
          createSagaMessage(
            'payment.intent.create',
            saga.id,
            paymentCommandFields(saga, 1),
          ),
        );
        await this.applyDeferredPaymentToken(manager, saga);
        return saga.id;
      });
    } catch (error) {
      if (!isDuplicateEntry(error)) {
        throw error;
      }
      const existing = await this.dataSource
        .getRepository(SagaInstanceOrmEntity)
        .findOne({
          where: {
            bookingId: fields.bookingId,
            paymentId: fields.paymentId,
          },
        });
      if (!existing) {
        throw error;
      }
      return existing.id;
    }
  }

  async paymentIntentCreated(message: SagaMessage) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      await this.applyDeferredPaymentToken(manager, saga);
      const intent = await this.requireStep(
        manager,
        saga.id,
        PAYMENT_INTENT_STEP,
      );
      if (intent.status === 'failed') {
        return;
      }
      if (intent.status !== 'completed') {
        intent.status = 'completed';
        intent.attempts = Math.max(intent.attempts, message.attempt ?? 1);
        intent.completedAt = new Date();
        intent.lastError = null;
        await manager.getRepository(SagaStepOrmEntity).save(intent);
      }
      if (saga.paymentMethod === 'at-location') {
        await this.issueCaptureCommand(
          manager,
          saga,
          'payment.confirm-at-location',
        );
      } else if (saga.mockPaymentToken) {
        await this.issueCaptureCommand(manager, saga, 'payment.capture-token');
      } else {
        saga.status = 'payment-token-pending';
        saga.lastError = null;
        await manager.getRepository(SagaInstanceOrmEntity).save(saga);
      }
    });
  }

  async paymentTokenized(message: SagaMessage) {
    const mockPaymentToken = requiredText(
      message.mockPaymentToken,
      'mockPaymentToken',
    );
    await this.dataSource.transaction(async (manager) => {
      const sagaId =
        typeof message.sagaId === 'string' && message.sagaId.trim()
          ? message.sagaId.trim()
          : undefined;
      const sagaRepository = manager.getRepository(SagaInstanceOrmEntity);
      const saga = sagaId
        ? await sagaRepository.findOne({ where: { id: sagaId } })
        : await sagaRepository.findOne({
            where: {
              bookingId: requiredText(message.bookingId, 'bookingId'),
              paymentId: requiredText(message.paymentId, 'paymentId'),
            },
          });
      if (!saga) {
        const bookingId = requiredText(message.bookingId, 'bookingId');
        const paymentId = requiredText(message.paymentId, 'paymentId');
        const deferred = manager.getRepository(SagaDeferredMessageOrmEntity);
        await deferred.save(
          deferred.create({
            eventId: message.eventId,
            eventName: message.eventName,
            bookingId,
            paymentId,
            payload: message,
          }),
        );
        return;
      }
      await this.applyPaymentToken(manager, saga, mockPaymentToken);
      await manager
        .getRepository(SagaDeferredMessageOrmEntity)
        .delete({ eventId: message.eventId });
    });
  }

  async paymentIntentFailed(message: SagaMessage) {
    await this.handlePaymentFailure(
      message,
      PAYMENT_INTENT_STEP,
      'payment.intent.create',
    );
  }

  async paymentCaptureFailed(message: SagaMessage) {
    await this.handlePaymentFailure(
      message,
      PAYMENT_CAPTURE_STEP,
      'payment.capture-token',
    );
  }

  async startFromPayment(message: PaymentConfirmedMessage) {
    const fields = messageFields(message);
    return this.dataSource.transaction(async (manager) => {
      const sagaRepository = manager.getRepository(SagaInstanceOrmEntity);
      const existing = await sagaRepository.findOne({
        where: {
          bookingId: fields.bookingId,
          paymentId: fields.paymentId,
        },
      });
      if (existing) {
        await this.advancePaymentConfirmed(manager, existing);
        return existing.id;
      }

      const saga = await sagaRepository.save(
        sagaRepository.create({
          id: `saga_${randomUUID()}`,
          ...fields,
          paymentMethod: null,
          mockPaymentToken: null,
          status: 'booking-confirmation-pending',
          lastError: null,
        }),
      );
      await this.ensureStep(
        manager,
        saga.id,
        PAYMENT_CAPTURE_STEP,
        'compensable-payment',
        'completed',
        1,
      );
      await this.ensureStep(
        manager,
        saga.id,
        BOOKING_STEP,
        'pivot-booking',
        'retrying',
        1,
      );
      await this.enqueue(
        manager,
        createSagaMessage('booking.confirm', saga.id, fields),
      );
      return saga.id;
    });
  }

  private async issueCaptureCommand(
    manager: EntityManager,
    saga: SagaInstanceOrmEntity,
    eventName: 'payment.capture-token' | 'payment.confirm-at-location',
  ) {
    const capture = await this.requireStep(
      manager,
      saga.id,
      PAYMENT_CAPTURE_STEP,
    );
    if (capture.status !== 'pending') {
      return;
    }
    capture.status = 'retrying';
    capture.attempts = 1;
    capture.lastError = null;
    await manager.getRepository(SagaStepOrmEntity).save(capture);
    saga.status = 'payment-capture-pending';
    saga.lastError = null;
    await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    await this.enqueue(
      manager,
      createSagaMessage(eventName, saga.id, {
        ...paymentCommandFields(saga, 1),
        ...(eventName === 'payment.capture-token'
          ? { mockPaymentToken: saga.mockPaymentToken ?? undefined }
          : {}),
      }),
    );
  }

  private async handlePaymentFailure(
    message: SagaMessage,
    stepName: typeof PAYMENT_INTENT_STEP | typeof PAYMENT_CAPTURE_STEP,
    retryEvent: 'payment.intent.create' | 'payment.capture-token',
  ) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      const step = await this.requireStep(manager, saga.id, stepName);
      if (step.status === 'completed' || step.status === 'failed') {
        return;
      }
      const reportedAttempt = message.attempt ?? step.attempts;
      if (reportedAttempt < step.attempts) {
        return;
      }
      step.attempts = Math.max(step.attempts, reportedAttempt);
      step.lastError = reason(message);
      if (message.retryable === true && reportedAttempt < step.maxAttempts) {
        const nextAttempt = reportedAttempt + 1;
        step.status = 'retrying';
        step.attempts = nextAttempt;
        await manager.getRepository(SagaStepOrmEntity).save(step);
        const eventName =
          stepName === PAYMENT_CAPTURE_STEP &&
          saga.paymentMethod === 'at-location'
            ? 'payment.confirm-at-location'
            : retryEvent;
        await this.enqueue(
          manager,
          createSagaMessage(eventName, saga.id, {
            ...paymentCommandFields(saga, nextAttempt),
            ...(eventName === 'payment.capture-token'
              ? { mockPaymentToken: saga.mockPaymentToken ?? undefined }
              : {}),
          }),
        );
        return;
      }

      step.status = 'failed';
      await manager.getRepository(SagaStepOrmEntity).save(step);
      await this.beginCompensation(manager, saga, reason(message), false);
    });
  }

  private async advancePaymentConfirmed(
    manager: EntityManager,
    saga: SagaInstanceOrmEntity,
  ) {
    if (['compensating', 'compensated', 'failed'].includes(saga.status)) {
      return;
    }
    const capture = await this.requireStep(
      manager,
      saga.id,
      PAYMENT_CAPTURE_STEP,
    );
    if (capture.status !== 'completed') {
      capture.status = 'completed';
      capture.attempts = Math.max(1, capture.attempts);
      capture.completedAt = new Date();
      capture.lastError = null;
      await manager.getRepository(SagaStepOrmEntity).save(capture);
    }
    const booking = await this.requireStep(manager, saga.id, BOOKING_STEP);
    if (booking.status !== 'pending') {
      return;
    }
    booking.status = 'retrying';
    booking.attempts = 1;
    await manager.getRepository(SagaStepOrmEntity).save(booking);
    saga.status = 'booking-confirmation-pending';
    saga.lastError = null;
    await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    await this.enqueue(
      manager,
      createSagaMessage('booking.confirm', saga.id, sagaMessageFields(saga)),
    );
  }

  async bookingConfirmed(message: SagaMessage) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      const bookingStep = await this.requireStep(
        manager,
        saga.id,
        BOOKING_STEP,
      );
      if (bookingStep.status === 'completed') {
        return;
      }
      bookingStep.status = 'completed';
      bookingStep.attempts = Math.max(1, bookingStep.attempts + 1);
      bookingStep.completedAt = new Date();
      bookingStep.lastError = null;
      await manager.getRepository(SagaStepOrmEntity).save(bookingStep);

      const notificationStep = await this.ensureStep(
        manager,
        saga.id,
        NOTIFICATION_STEP,
        'retryable-notification',
        'pending',
        0,
      );
      if (notificationStep.status !== 'completed') {
        saga.status = 'notification-pending';
        saga.lastError = null;
        await manager.getRepository(SagaInstanceOrmEntity).save(saga);
        await this.enqueue(
          manager,
          createSagaMessage('notification.send-booking-confirmed', saga.id, {
            bookingId: saga.bookingId,
            paymentId: saga.paymentId,
            userId: saga.userId,
            providerId: saga.providerId,
            amount: saga.amount,
            currency: saga.currency,
            attempt: 1,
          }),
        );
      }
    });
  }

  async bookingConfirmationFailed(message: SagaMessage) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      if (['compensating', 'compensated', 'failed'].includes(saga.status)) {
        return;
      }
      const bookingStep = await this.requireStep(
        manager,
        saga.id,
        BOOKING_STEP,
      );
      if (bookingStep.status === 'completed') {
        return;
      }
      bookingStep.status = 'failed';
      bookingStep.attempts += 1;
      bookingStep.lastError = reason(message);
      await manager.getRepository(SagaStepOrmEntity).save(bookingStep);
      const capture = await this.requireStep(
        manager,
        saga.id,
        PAYMENT_CAPTURE_STEP,
      );
      await this.beginCompensation(
        manager,
        saga,
        reason(message),
        capture.status === 'completed',
      );
    });
  }

  async notificationSent(message: SagaMessage) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      const step = await this.requireStep(manager, saga.id, NOTIFICATION_STEP);
      if (step.status === 'completed' || step.status === 'failed') {
        return;
      }
      step.status = 'completed';
      step.attempts = Math.max(1, step.attempts + 1);
      step.completedAt = new Date();
      step.lastError = null;
      await manager.getRepository(SagaStepOrmEntity).save(step);
      saga.status = 'completed';
      saga.lastError = null;
      await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    });
  }

  async notificationFailed(message: SagaMessage) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      const step = await this.requireStep(manager, saga.id, NOTIFICATION_STEP);
      if (step.status === 'completed') {
        return;
      }
      const attempt = message.attempt ?? step.attempts + 1;
      step.attempts = attempt;
      step.lastError = reason(message);
      if (attempt < step.maxAttempts) {
        step.status = 'retrying';
        await manager.getRepository(SagaStepOrmEntity).save(step);
        await this.enqueue(
          manager,
          createSagaMessage(
            'notification.send-booking-confirmed',
            saga.id,
            notificationFields(saga, attempt + 1),
          ),
        );
        return;
      }
      step.status = 'failed';
      await manager.getRepository(SagaStepOrmEntity).save(step);
      saga.status = 'completed-with-notification-failure';
      saga.lastError = reason(message);
      await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    });
  }

  async paymentRefunded(message: SagaMessage) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      const step = await this.requireStep(
        manager,
        saga.id,
        PAYMENT_REFUND_STEP,
      );
      if (step.status === 'completed') {
        return;
      }
      step.status = 'completed';
      step.attempts = Math.max(1, step.attempts + 1);
      step.completedAt = new Date();
      step.lastError = null;
      await manager.getRepository(SagaStepOrmEntity).save(step);
      await this.updateCompensationStatus(manager, saga);
    });
  }

  async paymentRefundFailed(message: SagaMessage) {
    await this.retryCompensation(
      message,
      PAYMENT_REFUND_STEP,
      'payment.refund',
      (saga, attempt) => ({
        bookingId: saga.bookingId,
        paymentId: saga.paymentId,
        userId: saga.userId,
        providerId: saga.providerId,
        amount: saga.amount,
        currency: saga.currency,
        attempt,
        reason: 'Reintento de compensación del pago',
      }),
    );
  }

  async bookingCancelled(message: SagaMessage) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      const step = await this.requireStep(
        manager,
        saga.id,
        BOOKING_CANCEL_STEP,
      );
      if (step.status === 'completed') {
        return;
      }
      step.status = 'completed';
      step.attempts = Math.max(1, step.attempts + 1);
      step.completedAt = new Date();
      step.lastError = null;
      await manager.getRepository(SagaStepOrmEntity).save(step);
      await this.updateCompensationStatus(manager, saga);
    });
  }

  async bookingCancellationFailed(message: SagaMessage) {
    await this.retryCompensation(
      message,
      BOOKING_CANCEL_STEP,
      'booking.cancel',
      (saga, attempt) => ({
        bookingId: saga.bookingId,
        paymentId: saga.paymentId,
        userId: saga.userId,
        providerId: saga.providerId,
        attempt,
        reason: 'Reintento de compensación de la reserva',
      }),
    );
  }

  private async retryCompensation(
    message: SagaMessage,
    stepName: string,
    eventName: 'payment.refund' | 'booking.cancel',
    payload: (
      saga: SagaInstanceOrmEntity,
      attempt: number,
    ) => Record<string, unknown>,
  ) {
    await this.dataSource.transaction(async (manager) => {
      const saga = await this.getSaga(manager, message);
      const step = await this.requireStep(manager, saga.id, stepName);
      if (step.status === 'completed' || step.status === 'failed') {
        return;
      }
      const attempt = message.attempt ?? step.attempts;
      if (attempt < step.attempts) {
        return;
      }
      step.attempts = attempt;
      step.lastError = reason(message);
      if (attempt < step.maxAttempts) {
        step.status = 'retrying';
        await manager.getRepository(SagaStepOrmEntity).save(step);
        await this.enqueue(
          manager,
          createSagaMessage(eventName, saga.id, payload(saga, attempt + 1)),
        );
        return;
      }
      step.status = 'failed';
      await manager.getRepository(SagaStepOrmEntity).save(step);
      saga.status = 'failed';
      saga.lastError = reason(message);
      await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    });
  }

  private async beginCompensation(
    manager: EntityManager,
    saga: SagaInstanceOrmEntity,
    failureReason: string,
    paid: boolean,
  ) {
    saga.status = 'compensating';
    saga.lastError = failureReason;
    await manager.getRepository(SagaInstanceOrmEntity).save(saga);

    if (paid) {
      const refund = await this.ensureStep(
        manager,
        saga.id,
        PAYMENT_REFUND_STEP,
        'compensation-payment-refund',
        'pending',
        0,
      );
      if (refund.status === 'pending') {
        refund.status = 'retrying';
        refund.attempts = 1;
        await manager.getRepository(SagaStepOrmEntity).save(refund);
        await this.enqueue(
          manager,
          createSagaMessage('payment.refund', saga.id, {
            ...sagaMessageFields(saga),
            attempt: 1,
            reason: failureReason,
          }),
        );
      }
    }

    const cancel = await this.ensureStep(
      manager,
      saga.id,
      BOOKING_CANCEL_STEP,
      'compensation-booking-cancel',
      'pending',
      0,
    );
    if (cancel.status === 'pending') {
      cancel.status = 'retrying';
      cancel.attempts = 1;
      await manager.getRepository(SagaStepOrmEntity).save(cancel);
      await this.enqueue(
        manager,
        createSagaMessage('booking.cancel', saga.id, {
          bookingId: saga.bookingId,
          paymentId: saga.paymentId,
          userId: saga.userId,
          providerId: saga.providerId,
          attempt: 1,
          reason: failureReason,
        }),
      );
    }
  }

  private async updateCompensationStatus(
    manager: EntityManager,
    saga: SagaInstanceOrmEntity,
  ) {
    const repository = manager.getRepository(SagaStepOrmEntity);
    const [refund, cancel] = await Promise.all([
      repository.findOne({
        where: { sagaId: saga.id, name: PAYMENT_REFUND_STEP },
      }),
      repository.findOne({
        where: { sagaId: saga.id, name: BOOKING_CANCEL_STEP },
      }),
    ]);
    if (
      cancel?.status === 'completed' &&
      (!refund || refund.status === 'completed')
    ) {
      saga.status = 'compensated';
      saga.lastError = null;
      await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    }
  }

  private async applyDeferredPaymentToken(
    manager: EntityManager,
    saga: SagaInstanceOrmEntity,
  ) {
    const repository = manager.getRepository(SagaDeferredMessageOrmEntity);
    const deferred = await repository.findOne({
      where: {
        bookingId: saga.bookingId,
        paymentId: saga.paymentId,
        eventName: 'payment.tokenized',
      },
    });
    if (!deferred) {
      return;
    }
    const mockPaymentToken = requiredText(
      deferred.payload.mockPaymentToken,
      'mockPaymentToken',
    );
    await this.applyPaymentToken(manager, saga, mockPaymentToken);
    await repository.delete({ eventId: deferred.eventId });
  }

  private async applyPaymentToken(
    manager: EntityManager,
    saga: SagaInstanceOrmEntity,
    mockPaymentToken: string,
  ) {
    if (saga.paymentMethod !== 'online') {
      return;
    }
    const capture = await this.requireStep(
      manager,
      saga.id,
      PAYMENT_CAPTURE_STEP,
    );
    if (capture.status === 'completed' || capture.status === 'failed') {
      return;
    }
    if (!saga.mockPaymentToken) {
      saga.mockPaymentToken = mockPaymentToken;
      await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    }
    const intent = await this.requireStep(
      manager,
      saga.id,
      PAYMENT_INTENT_STEP,
    );
    if (intent.status === 'completed') {
      await this.issueCaptureCommand(manager, saga, 'payment.capture-token');
    }
  }

  private async getSaga(manager: EntityManager, message: SagaMessage) {
    const repository = manager.getRepository(SagaInstanceOrmEntity);
    const sagaId =
      typeof message.sagaId === 'string' && message.sagaId.trim()
        ? message.sagaId.trim()
        : undefined;
    const saga = sagaId
      ? await repository.findOne({ where: { id: sagaId } })
      : await repository.findOne({
          where: {
            bookingId: requiredText(message.bookingId, 'bookingId'),
            paymentId: requiredText(message.paymentId, 'paymentId'),
          },
        });
    if (!saga) {
      throw new Error(
        `Saga no encontrada: ${sagaId ?? `${message.bookingId}/${message.paymentId}`}`,
      );
    }
    return saga;
  }

  private async requireStep(
    manager: EntityManager,
    sagaId: string,
    name: string,
  ) {
    const step = await manager
      .getRepository(SagaStepOrmEntity)
      .findOne({ where: { sagaId, name } });
    if (!step) {
      throw new Error(`Paso Saga no encontrado: ${name}`);
    }
    return step;
  }

  private async ensureStep(
    manager: EntityManager,
    sagaId: string,
    name: string,
    transactionType: SagaStepType,
    status: SagaStepStatus,
    attempts: number,
  ) {
    const repository = manager.getRepository(SagaStepOrmEntity);
    const existing = await repository.findOne({ where: { sagaId, name } });
    if (existing) {
      return existing;
    }
    return repository.save(
      repository.create({
        id: `step_${randomUUID()}`,
        sagaId,
        name,
        transactionType,
        status,
        attempts,
        maxAttempts: transactionType === 'pivot-booking' ? 1 : 5,
        lastError: null,
        completedAt: status === 'completed' ? new Date() : null,
      }),
    );
  }

  private async enqueue(manager: EntityManager, message: SagaMessage) {
    const repository = manager.getRepository(SagaOutboxMessageOrmEntity);
    await repository.save(
      repository.create({
        id: message.eventId,
        sagaId: message.sagaId ?? null,
        eventName: message.eventName,
        payload: message,
        status: 'pending',
        attempts: 0,
        maxAttempts: 10,
        nextAttemptAt: new Date(),
        lastError: null,
        publishedAt: null,
      }),
    );
  }
}

function messageFields(
  message: Pick<
    SagaMessage,
    'bookingId' | 'paymentId' | 'userId' | 'providerId' | 'amount' | 'currency'
  >,
) {
  return {
    bookingId: requiredText(message.bookingId, 'bookingId'),
    paymentId: requiredText(message.paymentId, 'paymentId'),
    userId: requiredText(message.userId, 'userId'),
    providerId: requiredText(message.providerId, 'providerId'),
    amount: requiredNumber(message.amount, 'amount'),
    currency: requiredText(message.currency, 'currency'),
  };
}

function bookingMessageFields(message: BookingRequestedMessage) {
  return {
    ...messageFields(message),
    paymentMethod: message.paymentMethod,
  };
}

function sagaMessageFields(saga: SagaInstanceOrmEntity) {
  return {
    bookingId: saga.bookingId,
    paymentId: saga.paymentId,
    userId: saga.userId,
    providerId: saga.providerId,
    amount: saga.amount,
    currency: saga.currency,
    ...(saga.paymentMethod ? { paymentMethod: saga.paymentMethod } : {}),
  };
}

function paymentCommandFields(saga: SagaInstanceOrmEntity, attempt: number) {
  return {
    ...sagaMessageFields(saga),
    attempt,
  };
}

function notificationFields(saga: SagaInstanceOrmEntity, attempt: number) {
  return {
    bookingId: saga.bookingId,
    paymentId: saga.paymentId,
    userId: saga.userId,
    providerId: saga.providerId,
    amount: saga.amount,
    currency: saga.currency,
    attempt,
  };
}

function isDuplicateEntry(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ER_DUP_ENTRY'
  );
}

function reason(message: SagaMessage) {
  return (
    typeof message.reason === 'string' && message.reason.trim()
      ? message.reason.trim()
      : `Fallo en ${message.eventName}`
  ).slice(0, 500);
}
