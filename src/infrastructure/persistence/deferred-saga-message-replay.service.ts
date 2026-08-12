import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SagaDeferredMessageOrmEntity } from './entities/saga-deferred-message.orm-entity';
import { SagaStateStoreService } from './saga-state.store';

@Injectable()
export class DeferredSagaMessageReplayService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(DeferredSagaMessageReplayService.name);
  private timer?: NodeJS.Timeout;
  private replaying = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly sagas: SagaStateStoreService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.replay(), 1000);
    void this.replay();
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  private async replay() {
    if (this.replaying || !this.dataSource.isInitialized) {
      return;
    }
    this.replaying = true;
    try {
      const messages = await this.dataSource
        .getRepository(SagaDeferredMessageOrmEntity)
        .find({ order: { createdAt: 'ASC' }, take: 25 });
      for (const message of messages) {
        await this.sagas.paymentTokenized(message.payload);
      }
    } catch (error) {
      this.logger.error(
        `No se pudieron reprocesar eventos Saga diferidos: ${errorMessage(error)}`,
      );
    } finally {
      this.replaying = false;
    }
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
