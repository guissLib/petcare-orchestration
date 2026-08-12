import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDeferredSagaMessages1772000000001 implements MigrationInterface {
  name = 'AddDeferredSagaMessages1772000000001';

  async up(queryRunner: QueryRunner) {
    await queryRunner.query(`
      CREATE TABLE saga_deferred_messages (
        event_id VARCHAR(64) NOT NULL,
        event_name VARCHAR(64) NOT NULL,
        booking_id VARCHAR(64) NOT NULL,
        payment_id VARCHAR(64) NOT NULL,
        payload JSON NOT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (event_id),
        KEY IDX_saga_deferred_booking_payment (booking_id, payment_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  }

  async down(queryRunner: QueryRunner) {
    await queryRunner.query('DROP TABLE saga_deferred_messages');
  }
}
