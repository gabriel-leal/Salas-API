import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Stores the original response balance and protects processed reversals. */
export class WagerReplaySnapshot1764330100000 implements MigrationInterface {
  name = 'WagerReplaySnapshot1764330100000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE wager_transactions
      ADD COLUMN result_balance numeric(20, 2) NOT NULL DEFAULT 0 CHECK (result_balance >= 0)
    `);
    await queryRunner.query('DROP INDEX uq_wager_refund_external_reference');
    await queryRunner.query('DROP INDEX uq_wager_rollback_external_reference');
    await queryRunner.query('DROP INDEX uq_wager_refund_reference');
    await queryRunner.query('DROP INDEX uq_wager_rollback_reference');
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_refund_external_reference
      ON wager_transactions(provider_id, reference_external_transaction_id)
      WHERE kind = 'REFUND' AND status = 'PROCESSED'
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_rollback_external_reference
      ON wager_transactions(provider_id, reference_external_transaction_id)
      WHERE kind = 'ROLLBACK' AND status = 'PROCESSED'
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_refund_reference ON wager_transactions(reference_transaction_id)
      WHERE kind = 'REFUND' AND reference_transaction_id IS NOT NULL AND status = 'PROCESSED'
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_rollback_reference ON wager_transactions(reference_transaction_id)
      WHERE kind = 'ROLLBACK' AND reference_transaction_id IS NOT NULL AND status = 'PROCESSED'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX uq_wager_refund_external_reference');
    await queryRunner.query('DROP INDEX uq_wager_rollback_external_reference');
    await queryRunner.query('DROP INDEX uq_wager_refund_reference');
    await queryRunner.query('DROP INDEX uq_wager_rollback_reference');
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_refund_external_reference
      ON wager_transactions(provider_id, reference_external_transaction_id)
      WHERE kind = 'REFUND' AND status NOT IN ('REJECTED', 'FAILED')
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_rollback_external_reference
      ON wager_transactions(provider_id, reference_external_transaction_id)
      WHERE kind = 'ROLLBACK' AND status NOT IN ('REJECTED', 'FAILED')
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_refund_reference ON wager_transactions(reference_transaction_id)
      WHERE kind = 'REFUND' AND reference_transaction_id IS NOT NULL AND status NOT IN ('REJECTED', 'FAILED')
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_wager_rollback_reference ON wager_transactions(reference_transaction_id)
      WHERE kind = 'ROLLBACK' AND reference_transaction_id IS NOT NULL AND status NOT IN ('REJECTED', 'FAILED')
    `);
    await queryRunner.query('ALTER TABLE wager_transactions DROP COLUMN result_balance');
  }
}
