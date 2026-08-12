import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SagaOrchestratorService } from './application/saga-orchestrator.service';
import { MESSAGE_BUS } from './application/ports/message-bus.port';
import { SAGA_STATE_STORE } from './application/ports/saga-state.store';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { SagaOutboxPublisherService } from './infrastructure/messaging/saga-outbox-publisher.service';
import { RabbitMqMessageBus } from './infrastructure/messaging/rabbitmq-message-bus.service';
import { SagaStateStoreService } from './infrastructure/persistence/saga-state.store';
import { SagaInstanceOrmEntity } from './infrastructure/persistence/entities/saga-instance.orm-entity';
import { SagaStepOrmEntity } from './infrastructure/persistence/entities/saga-step.orm-entity';
import { SagaOutboxMessageOrmEntity } from './infrastructure/persistence/entities/saga-outbox-message.orm-entity';
import { SagaDeferredMessageOrmEntity } from './infrastructure/persistence/entities/saga-deferred-message.orm-entity';
import { createTypeOrmOptions } from './infrastructure/persistence/typeorm.config';
import { DeferredSagaMessageReplayService } from './infrastructure/persistence/deferred-saga-message-replay.service';

@Module({
  imports: [
    TypeOrmModule.forRoot(createTypeOrmOptions()),
    TypeOrmModule.forFeature([
      SagaInstanceOrmEntity,
      SagaStepOrmEntity,
      SagaOutboxMessageOrmEntity,
      SagaDeferredMessageOrmEntity,
    ]),
  ],
  controllers: [AppController],
  providers: [
    AppService,
    RabbitMqMessageBus,
    {
      provide: MESSAGE_BUS,
      useExisting: RabbitMqMessageBus,
    },
    SagaStateStoreService,
    DeferredSagaMessageReplayService,
    {
      provide: SAGA_STATE_STORE,
      useExisting: SagaStateStoreService,
    },
    SagaOrchestratorService,
    SagaOutboxPublisherService,
  ],
})
export class AppModule {}
