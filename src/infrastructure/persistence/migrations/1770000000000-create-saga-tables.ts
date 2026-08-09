import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateSagaTables1770000000000 implements MigrationInterface {
  name = 'CreateSagaTables1770000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE saga_instances (
        id VARCHAR(64) NOT NULL,
        booking_id VARCHAR(64) NOT NULL,
        payment_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        provider_id VARCHAR(64) NOT NULL,
        amount INT UNSIGNED NOT NULL,
        currency CHAR(3) NOT NULL,
        status VARCHAR(64) NOT NULL,
        last_error VARCHAR(500) NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
          ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (id),
        UNIQUE KEY UQ_saga_booking_payment (booking_id, payment_id),
        CONSTRAINT CHK_saga_status CHECK (
          status IN (
            'booking-confirmation-pending',
            'notification-pending',
            'compensating',
            'completed',
            'completed-with-notification-failure',
            'compensated',
            'failed'
          )
        )
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await queryRunner.query(`
      CREATE TABLE saga_steps (
        id VARCHAR(64) NOT NULL,
        saga_id VARCHAR(64) NOT NULL,
        name VARCHAR(64) NOT NULL,
        transaction_type VARCHAR(64) NOT NULL,
        status VARCHAR(16) NOT NULL,
        attempts INT UNSIGNED NOT NULL DEFAULT 0,
        max_attempts INT UNSIGNED NOT NULL DEFAULT 5,
        last_error VARCHAR(500) NULL,
        completed_at DATETIME(3) NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
          ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (id),
        UNIQUE KEY UQ_saga_step (saga_id, name),
        CONSTRAINT FK_saga_step_instance
          FOREIGN KEY (saga_id) REFERENCES saga_instances (id)
          ON UPDATE CASCADE ON DELETE CASCADE,
        CONSTRAINT CHK_saga_step_status CHECK (
          status IN ('pending', 'retrying', 'completed', 'failed', 'compensated')
        )
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await queryRunner.query(`
      CREATE TABLE saga_outbox_messages (
        id VARCHAR(64) NOT NULL,
        saga_id VARCHAR(64) NULL,
        event_name VARCHAR(64) NOT NULL,
        payload JSON NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'pending',
        attempts INT UNSIGNED NOT NULL DEFAULT 0,
        max_attempts INT UNSIGNED NOT NULL DEFAULT 10,
        next_attempt_at DATETIME(3) NOT NULL,
        last_error VARCHAR(500) NULL,
        published_at DATETIME(3) NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
          ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (id),
        KEY IDX_saga_outbox_pending (status, next_attempt_at),
        CONSTRAINT FK_saga_outbox_instance
          FOREIGN KEY (saga_id) REFERENCES saga_instances (id)
          ON UPDATE CASCADE ON DELETE SET NULL,
        CONSTRAINT CHK_saga_outbox_status CHECK (
          status IN ('pending', 'published', 'failed')
        )
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS saga_outbox_messages');
    await queryRunner.query('DROP TABLE IF EXISTS saga_steps');
    await queryRunner.query('DROP TABLE IF EXISTS saga_instances');
  }
}
