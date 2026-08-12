import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddEarlySagaPaymentState1772000000000 implements MigrationInterface {
  name = 'AddEarlySagaPaymentState1772000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE saga_instances
        ADD COLUMN payment_method VARCHAR(16) NULL AFTER currency,
        ADD COLUMN mock_payment_token VARCHAR(255) NULL AFTER payment_method
    `);
    await queryRunner.query(`
      ALTER TABLE saga_instances DROP CHECK CHK_saga_status
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE saga_instances
        DROP COLUMN mock_payment_token,
        DROP COLUMN payment_method
    `);
    await queryRunner.query(`
      ALTER TABLE saga_instances
        ADD CONSTRAINT CHK_saga_status CHECK (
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
    `);
  }
}
