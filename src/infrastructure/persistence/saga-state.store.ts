import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import {
  createSagaMessage,
  requiredNumber,
  requiredText,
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

const BOOKING_STEP = 'booking-confirmation';
const NOTIFICATION_STEP = 'booking-notification';
const PAYMENT_REFUND_STEP = 'payment-refund';
const BOOKING_CANCEL_STEP = 'booking-cancel';

@Injectable()
export class SagaStateStoreService implements SagaStateStore {
  constructor(private readonly dataSource: DataSource) {}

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
        return existing.id;
      }

      const saga = await sagaRepository.save(
        sagaRepository.create({
          id: `saga_${randomUUID()}`,
          ...fields,
          status: 'booking-confirmation-pending',
          lastError: null,
        }),
      );
      await this.ensureStep(
        manager,
        saga.id,
        'payment-capture',
        'compensable-payment',
        'completed',
        1,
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
        createSagaMessage('booking.confirm', saga.id, fields),
      );
      return saga.id;
    });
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

      saga.status = 'compensating';
      saga.lastError = reason(message);
      await manager.getRepository(SagaInstanceOrmEntity).save(saga);
      await this.ensureStep(
        manager,
        saga.id,
        PAYMENT_REFUND_STEP,
        'compensation-payment-refund',
        'pending',
        0,
      );
      await this.ensureStep(
        manager,
        saga.id,
        BOOKING_CANCEL_STEP,
        'compensation-booking-cancel',
        'pending',
        0,
      );
      await this.enqueue(
        manager,
        createSagaMessage('payment.refund', saga.id, {
          bookingId: saga.bookingId,
          paymentId: saga.paymentId,
          userId: saga.userId,
          providerId: saga.providerId,
          amount: saga.amount,
          currency: saga.currency,
          attempt: 1,
          reason: 'Compensación por fallo de confirmación de Booking',
        }),
      );
      await this.enqueue(
        manager,
        createSagaMessage('booking.cancel', saga.id, {
          bookingId: saga.bookingId,
          paymentId: saga.paymentId,
          userId: saga.userId,
          providerId: saga.providerId,
          attempt: 1,
          reason: 'Compensación por fallo de confirmación de Booking',
        }),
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
      const attempt = message.attempt ?? step.attempts + 1;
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
    if (refund?.status === 'completed' && cancel?.status === 'completed') {
      saga.status = 'compensated';
      saga.lastError = null;
      await manager.getRepository(SagaInstanceOrmEntity).save(saga);
    }
  }

  private async getSaga(manager: EntityManager, message: SagaMessage) {
    const sagaId = requiredText(message.sagaId, 'sagaId');
    const saga = await manager
      .getRepository(SagaInstanceOrmEntity)
      .findOne({ where: { id: sagaId } });
    if (!saga) {
      throw new Error(`Saga no encontrada: ${sagaId}`);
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

function messageFields(message: PaymentConfirmedMessage) {
  return {
    bookingId: requiredText(message.bookingId, 'bookingId'),
    paymentId: requiredText(message.paymentId, 'paymentId'),
    userId: requiredText(message.userId, 'userId'),
    providerId: requiredText(message.providerId, 'providerId'),
    amount: requiredNumber(message.amount, 'amount'),
    currency: requiredText(message.currency, 'currency'),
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

function reason(message: SagaMessage) {
  return (
    typeof message.reason === 'string' && message.reason.trim()
      ? message.reason.trim()
      : `Fallo en ${message.eventName}`
  ).slice(0, 500);
}
