import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Persisted exponential retry schedule for out-of-order wager references. */
export class PendingReferenceRetry1764330200000 implements MigrationInterface {
  name = 'PendingReferenceRetry1764330200000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE wager_transactions
      ADD COLUMN reference_attempts integer NOT NULL DEFAULT 0 CHECK (reference_attempts >= 0),
      ADD COLUMN reference_next_attempt_at timestamptz
    `);
    await queryRunner.query(`
      CREATE INDEX ix_wager_reference_retry
      ON wager_transactions(reference_next_attempt_at, created_at, id)
      WHERE status = 'PENDING_REFERENCE'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX ix_wager_reference_retry');
    await queryRunner.query(`
      ALTER TABLE wager_transactions
      DROP COLUMN reference_next_attempt_at,
      DROP COLUMN reference_attempts
    `);
  }
}
