import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Supports ordered claiming of the oldest unpublished event for each aggregate. */
export class OutboxAggregateOrderingIndex1764330300000 implements MigrationInterface {
  name = 'OutboxAggregateOrderingIndex1764330300000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX ix_outbox_aggregate_due
      ON outbox_messages(aggregate_id, occurred_at, id)
      WHERE published_at IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX ix_outbox_aggregate_due');
  }
}
