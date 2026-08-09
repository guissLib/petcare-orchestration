import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import amqp, {
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
} from 'amqplib';
import type {
  SagaMessage,
  SagaMessageHandler,
  SagaMessageName,
} from '../../application/contracts/saga-message.contract';
import type { MessageBus } from '../../application/ports/message-bus.port';

interface Registration {
  queue: string;
  routingKey: SagaMessageName;
  handler: SagaMessageHandler;
  started: boolean;
}

@Injectable()
export class RabbitMqMessageBus
  implements MessageBus, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RabbitMqMessageBus.name);
  private readonly url =
    process.env.CLOUDAMQP_URL?.trim() || process.env.RABBITMQ_URL?.trim() || '';
  private readonly exchange =
    process.env.RABBITMQ_EXCHANGE?.trim() ||
    process.env.AMQP_EXCHANGE?.trim() ||
    'petcare.events';
  private readonly deadLetterExchange =
    process.env.RABBITMQ_DEAD_LETTER_EXCHANGE?.trim() || 'petcare.events.dead';
  private readonly registrations = new Map<string, Registration>();

  private connection?: ChannelModel;
  private channel?: ConfirmChannel;
  private connecting?: Promise<void>;
  private reconnectTimer?: NodeJS.Timeout;
  private shuttingDown = false;

  async onModuleInit() {
    if (!this.url) {
      this.logger.warn(
        'RabbitMQ no configurado; el orquestador no procesará mensajes',
      );
      return;
    }
    try {
      await this.connect();
    } catch {
      this.logger.warn(
        'El orquestador inició sin RabbitMQ; las Sagas se conservarán pendientes',
      );
    }
    this.reconnectTimer = setInterval(() => {
      if (!this.connection && !this.shuttingDown) {
        void this.connect().catch(() => undefined);
      }
    }, 5000);
  }

  register(
    queue: string,
    routingKey: SagaMessageName,
    handler: SagaMessageHandler,
  ) {
    const registration: Registration = {
      queue,
      routingKey,
      handler,
      started: false,
    };
    this.registrations.set(queue, registration);
    void this.startRegistration(registration).catch((error) => {
      this.logger.error(
        `No se pudo iniciar queue=${queue}: ${errorMessage(error)}`,
      );
    });
  }

  async publish(message: SagaMessage) {
    await this.connect();
    if (!this.channel) {
      throw new Error('RabbitMQ no está disponible');
    }
    const published = this.channel.publish(
      this.exchange,
      message.eventName,
      Buffer.from(JSON.stringify(message)),
      {
        contentType: 'application/json',
        deliveryMode: 2,
        messageId: message.eventId,
        type: message.eventName,
      },
    );
    if (!published) {
      await waitForDrain(this.channel);
    }
    await this.channel.waitForConfirms();
    this.logger.log(
      `Publicado ${message.eventName} eventId=${message.eventId} sagaId=${message.sagaId}`,
    );
  }

  async onModuleDestroy() {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer);
    }
    try {
      await this.channel?.close();
    } catch {
      // The broker may already have closed the channel.
    }
    try {
      await this.connection?.close();
    } catch {
      // The broker may already have closed the connection.
    }
    this.channel = undefined;
    this.connection = undefined;
  }

  private async connect() {
    if (!this.url || this.connection) {
      return;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = this.openConnection().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async openConnection() {
    try {
      const connection = await amqp.connect(this.url);
      this.connection = connection;
      connection.on('error', (error) => {
        this.logger.error(`RabbitMQ connection error: ${error.message}`);
      });
      connection.on('close', () => {
        this.channel = undefined;
        this.connection = undefined;
        for (const registration of this.registrations.values()) {
          registration.started = false;
        }
        if (!this.shuttingDown) {
          this.logger.warn('RabbitMQ connection closed');
        }
      });
      const channel = await connection.createConfirmChannel();
      this.channel = channel;
      await this.configureInfrastructure(channel);
      for (const registration of this.registrations.values()) {
        await this.startRegistration(registration);
      }
      this.logger.log(`RabbitMQ conectado; exchange=${this.exchange}`);
    } catch (error) {
      this.channel = undefined;
      this.connection = undefined;
      this.logger.error(
        `No se pudo conectar a RabbitMQ: ${errorMessage(error)}`,
      );
      throw error;
    }
  }

  private async configureInfrastructure(channel: Channel) {
    await channel.assertExchange(this.exchange, 'topic', { durable: true });
    await channel.assertExchange(this.deadLetterExchange, 'topic', {
      durable: true,
    });
  }

  private async startRegistration(registration: Registration) {
    if (!this.channel || registration.started) {
      return;
    }
    const channel = this.channel;
    const deadLetterQueue = `${registration.queue}.dlq`;
    await channel.assertQueue(deadLetterQueue, { durable: true });
    await channel.bindQueue(
      deadLetterQueue,
      this.deadLetterExchange,
      registration.routingKey,
    );
    await channel.assertQueue(registration.queue, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': this.deadLetterExchange,
        'x-dead-letter-routing-key': registration.routingKey,
      },
    });
    await channel.bindQueue(
      registration.queue,
      this.exchange,
      registration.routingKey,
    );
    await channel.consume(
      registration.queue,
      (message) => void this.handleMessage(channel, registration, message),
      { noAck: false },
    );
    registration.started = true;
    this.logger.log(
      `Consumidor Saga activo queue=${registration.queue} routingKey=${registration.routingKey}`,
    );
  }

  private async handleMessage(
    channel: Channel,
    registration: Registration,
    message: ConsumeMessage | null,
  ) {
    if (!message) {
      return;
    }
    try {
      const parsed = JSON.parse(
        message.content.toString('utf8'),
      ) as SagaMessage;
      validateMessage(parsed);
      await registration.handler(parsed);
      channel.ack(message);
    } catch (error) {
      this.logger.error(
        `Mensaje ${registration.routingKey} rechazado: ${errorMessage(error)}`,
      );
      channel.nack(message, false, false);
    }
  }
}

function validateMessage(message: SagaMessage) {
  if (!message.eventId || !message.eventName || !message.occurredAt) {
    throw new Error('Mensaje Saga inválido');
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function waitForDrain(channel: Channel) {
  return new Promise<void>((resolve) => {
    channel.once('drain', resolve);
  });
}
