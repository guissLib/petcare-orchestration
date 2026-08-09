import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { LessThanOrEqual } from 'typeorm';
import type { MessageBus } from '../../application/ports/message-bus.port';
import { MESSAGE_BUS } from '../../application/ports/message-bus.port';
import type { SagaMessage } from '../../application/contracts/saga-message.contract';
import { DataSource } from 'typeorm';
import { SagaOutboxMessageOrmEntity } from '../persistence/entities/saga-outbox-message.orm-entity';

@Injectable()
export class SagaOutboxPublisherService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(SagaOutboxPublisherService.name);
  private readonly intervalMs = positiveInteger(
    process.env.SAGA_OUTBOX_POLL_MS,
    1000,
  );
  private timer?: NodeJS.Timeout;
  private flushing = false;

  constructor(
    private readonly dataSource: DataSource,
    @Inject(MESSAGE_BUS)
    private readonly messages: MessageBus,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    void this.flush();
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  private async flush() {
    if (this.flushing || !this.dataSource.isInitialized) {
      return;
    }
    this.flushing = true;
    try {
      const repository = this.dataSource.getRepository(
        SagaOutboxMessageOrmEntity,
      );
      const messages = await repository.find({
        where: {
          status: 'pending',
          nextAttemptAt: LessThanOrEqual(new Date()),
        },
        order: { createdAt: 'ASC' },
        take: 25,
      });
      for (const outboxMessage of messages) {
        await this.publishOne(outboxMessage);
      }
    } catch (error) {
      this.logger.error(`Error leyendo outbox Saga: ${errorMessage(error)}`);
    } finally {
      this.flushing = false;
    }
  }

  private async publishOne(outboxMessage: SagaOutboxMessageOrmEntity) {
    const attempts = outboxMessage.attempts + 1;
    outboxMessage.attempts = attempts;
    outboxMessage.nextAttemptAt = new Date(Date.now() + retryDelay(attempts));
    await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(SagaOutboxMessageOrmEntity).save({
        id: outboxMessage.id,
        attempts: outboxMessage.attempts,
        nextAttemptAt: outboxMessage.nextAttemptAt,
      });
    });

    try {
      await this.messages.publish(outboxMessage.payload as SagaMessage);
      outboxMessage.status = 'published';
      outboxMessage.publishedAt = new Date();
      outboxMessage.lastError = null;
    } catch (error) {
      outboxMessage.status =
        attempts >= outboxMessage.maxAttempts ? 'failed' : 'pending';
      outboxMessage.lastError = errorMessage(error).slice(0, 500);
      this.logger.error(
        `No se pudo publicar outbox id=${outboxMessage.id} attempt=${attempts}: ${outboxMessage.lastError}`,
      );
    }
    await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(SagaOutboxMessageOrmEntity).save({
        id: outboxMessage.id,
        status: outboxMessage.status,
        publishedAt: outboxMessage.publishedAt,
        lastError: outboxMessage.lastError,
      });
    });
  }
}

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function retryDelay(attempt: number) {
  return Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
