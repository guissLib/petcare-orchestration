import type { DataSource, EntityManager } from 'typeorm';
import type {
  BookingRequestedMessage,
  PaymentConfirmedMessage,
  SagaMessage,
} from '../../application/contracts/saga-message.contract';
import { SagaInstanceOrmEntity } from './entities/saga-instance.orm-entity';
import { SagaOutboxMessageOrmEntity } from './entities/saga-outbox-message.orm-entity';
import { SagaStepOrmEntity } from './entities/saga-step.orm-entity';
import { SagaDeferredMessageOrmEntity } from './entities/saga-deferred-message.orm-entity';
import { SagaStateStoreService } from './saga-state.store';

describe('SagaStateStoreService early saga', () => {
  let persistence: FakePersistence;
  let store: SagaStateStoreService;

  beforeEach(() => {
    persistence = new FakePersistence();
    store = new SagaStateStoreService(persistence.dataSource);
  });

  it.each(['token-first', 'intent-first'] as const)(
    'captures once when payment events arrive %s',
    async (order) => {
      const sagaId = await store.startFromBooking(bookingRequested());
      const token = event('payment.tokenized', sagaId, {
        mockPaymentToken: 'mock_tok_123',
      });
      const intent = event('payment.intent.created', sagaId);

      if (order === 'token-first') {
        await store.paymentTokenized(token);
        expect(outboxEvents(persistence)).toEqual(['payment.intent.create']);
        await store.paymentIntentCreated(intent);
      } else {
        await store.paymentIntentCreated(intent);
        expect(outboxEvents(persistence)).toEqual(['payment.intent.create']);
        await store.paymentTokenized(token);
      }

      await store.paymentTokenized(token);
      await store.paymentIntentCreated(intent);
      expect(outboxEvents(persistence)).toEqual([
        'payment.intent.create',
        'payment.capture-token',
      ]);
      const capture = persistence
        .all<SagaOutboxMessageOrmEntity>(SagaOutboxMessageOrmEntity)
        .find((item) => item.eventName === 'payment.capture-token');
      expect(capture?.status).toBe('pending');
      expect(capture?.payload.mockPaymentToken).toBe('mock_tok_123');
    },
  );

  it('defers payment.tokenized when it arrives before booking.requested', async () => {
    const token = event('payment.tokenized', '', {
      sagaId: undefined,
      bookingId: 'booking-1',
      paymentId: 'payment-1',
      mockPaymentToken: 'mock_tok_early',
    });

    await store.paymentTokenized(token);
    expect(
      persistence.all<SagaDeferredMessageOrmEntity>(
        SagaDeferredMessageOrmEntity,
      ),
    ).toHaveLength(1);

    const sagaId = await store.startFromBooking(bookingRequested());
    await store.paymentIntentCreated(event('payment.intent.created', sagaId));

    expect(outboxEvents(persistence)).toEqual([
      'payment.intent.create',
      'payment.capture-token',
    ]);
    expect(
      persistence.all<SagaDeferredMessageOrmEntity>(
        SagaDeferredMessageOrmEntity,
      ),
    ).toHaveLength(0);
  });

  it('creates one durable command for duplicate booking requests', async () => {
    const first = bookingRequested({
      cardNumber: '4111111111111111',
      cvv: '123',
    });
    const sagaId = await store.startFromBooking(first);
    const duplicateId = await store.startFromBooking(
      bookingRequested({ eventId: 'booking-event-duplicate' }),
    );

    expect(duplicateId).toBe(sagaId);
    const outbox = persistence.all<SagaOutboxMessageOrmEntity>(
      SagaOutboxMessageOrmEntity,
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0].status).toBe('pending');
    expect(JSON.stringify(outbox[0].payload)).not.toMatch(
      /cardNumber|cvv|4111111111111111/,
    );
  });

  it('retries retryable failures and cancels terminal failures without refund', async () => {
    const sagaId = await store.startFromBooking(bookingRequested());
    await store.paymentIntentFailed(
      event('payment.intent.failed', sagaId, {
        attempt: 1,
        retryable: true,
      }),
    );
    await store.paymentIntentFailed(
      event('payment.intent.failed', sagaId, {
        attempt: 2,
        retryable: false,
        reason: 'declined',
      }),
    );

    expect(outboxEvents(persistence)).toEqual([
      'payment.intent.create',
      'payment.intent.create',
      'booking.cancel',
    ]);
    expect(outboxEvents(persistence)).not.toContain('payment.refund');
  });

  it('preserves payment.confirmed as a legacy saga start', async () => {
    const sagaId = await store.startFromPayment(paymentConfirmed());
    await store.startFromPayment({
      ...paymentConfirmed(),
      eventId: 'payment-confirmed-duplicate',
    });

    const saga = persistence
      .all<SagaInstanceOrmEntity>(SagaInstanceOrmEntity)
      .find((item) => item.id === sagaId);
    expect(saga?.paymentMethod).toBeNull();
    expect(outboxEvents(persistence)).toEqual(['booking.confirm']);
    expect(
      persistence
        .all<SagaStepOrmEntity>(SagaStepOrmEntity)
        .find((step) => step.name === 'payment-capture')?.status,
    ).toBe('completed');
  });
});

type Stored = Record<string, unknown>;
type EntityKey = new () => object;

class FakePersistence {
  private readonly rows = new Map<EntityKey, Stored[]>();

  private readonly manager = {
    getRepository: (entity: EntityKey) => this.repository(entity),
  } as unknown as EntityManager;

  readonly dataSource = {
    transaction: async <T>(
      work: (manager: EntityManager) => Promise<T>,
    ): Promise<T> => work(this.manager),
    getRepository: (entity: EntityKey) => this.repository(entity),
  } as unknown as DataSource;

  all<T>(entity: EntityKey): T[] {
    return (this.rows.get(entity) ?? []) as T[];
  }

  private repository(entity: EntityKey) {
    const rows = this.rows.get(entity) ?? [];
    this.rows.set(entity, rows);
    return {
      create: (value: Stored) => value,
      save: (value: Stored) => {
        const id = value.id;
        const existing = rows.find((row) => row.id === id);
        if (existing) {
          Object.assign(existing, value);
          return Promise.resolve(existing);
        }
        const saved = {
          ...value,
          createdAt: value.createdAt ?? new Date(),
          updatedAt: new Date(),
        };
        rows.push(saved);
        return Promise.resolve(saved);
      },
      findOne: ({ where }: { where: Stored }) =>
        Promise.resolve(
          rows.find((row) =>
            Object.entries(where).every(([key, value]) => row[key] === value),
          ) ?? null,
        ),
      delete: (where: Stored) => {
        const index = rows.findIndex((row) =>
          Object.entries(where).every(([key, value]) => row[key] === value),
        );
        if (index >= 0) {
          rows.splice(index, 1);
        }
        return Promise.resolve({ affected: index >= 0 ? 1 : 0 });
      },
    };
  }
}

function bookingRequested(
  extra: Record<string, unknown> = {},
): BookingRequestedMessage {
  return {
    eventId: 'booking-event-1',
    eventName: 'booking.requested',
    occurredAt: new Date().toISOString(),
    bookingId: 'booking-1',
    paymentId: 'payment-1',
    userId: 'user-1',
    providerId: 'provider-1',
    amount: 2500,
    currency: 'USD',
    paymentMethod: 'online',
    ...extra,
  };
}

function paymentConfirmed(): PaymentConfirmedMessage {
  return {
    ...bookingRequested(),
    eventId: 'payment-confirmed-1',
    eventName: 'payment.confirmed',
  };
}

function event(
  eventName: SagaMessage['eventName'],
  sagaId: string,
  extra: Partial<SagaMessage> = {},
): SagaMessage {
  return {
    eventId: `${eventName}-event`,
    eventName,
    occurredAt: new Date().toISOString(),
    sagaId,
    ...extra,
  };
}

function outboxEvents(persistence: FakePersistence) {
  return persistence
    .all<SagaOutboxMessageOrmEntity>(SagaOutboxMessageOrmEntity)
    .map((item) => item.eventName);
}
