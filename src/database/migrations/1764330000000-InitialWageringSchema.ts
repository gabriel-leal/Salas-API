import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Initial PostgreSQL schema, including database-enforced money invariants. */
export class InitialWageringSchema1764330000000 implements MigrationInterface {
  name = 'InitialWageringSchema1764330000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE rooms (
        id varchar PRIMARY KEY,
        name varchar NOT NULL,
        "maxPlayers" integer NOT NULL
      )
    `);
    await queryRunner.query(`
      CREATE TABLE wallets (
        id uuid PRIMARY KEY,
        player_id varchar(128) NOT NULL,
        currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        balance numeric(20, 2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
        version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT uq_wallet_player_currency UNIQUE (player_id, currency),
        CONSTRAINT uq_wallet_id_player_currency UNIQUE (id, player_id, currency),
        CONSTRAINT uq_wallet_id_currency UNIQUE (id, currency)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE wager_transactions (
        id uuid PRIMARY KEY,
        provider_id varchar(128) NOT NULL,
        external_transaction_id varchar(256) NOT NULL,
        idempotency_key varchar(256) NOT NULL,
        payload_hash char(64) NOT NULL,
        wallet_id uuid NOT NULL,
        player_id varchar(128) NOT NULL,
        round_id varchar(256) NOT NULL,
        game_id varchar(256) NOT NULL,
        kind varchar(16) NOT NULL CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount numeric(20, 2) NOT NULL CHECK (amount > 0),
        currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        reference_external_transaction_id varchar(256),
        reference_transaction_id uuid REFERENCES wager_transactions(id),
        status varchar(24) NOT NULL CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code varchar(64),
        created_at timestamptz NOT NULL DEFAULT now(),
        processed_at timestamptz,
        CONSTRAINT uq_wager_provider_idempotency UNIQUE (provider_id, idempotency_key),
        CONSTRAINT uq_wager_provider_external UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT uq_wager_id_wallet_currency UNIQUE (id, wallet_id, currency),
        CONSTRAINT fk_wager_wallet_scope FOREIGN KEY (wallet_id, player_id, currency)
          REFERENCES wallets(id, player_id, currency),
        CONSTRAINT ck_wager_reference_required CHECK (
          (kind IN ('REFUND', 'ROLLBACK') AND reference_external_transaction_id IS NOT NULL)
          OR kind NOT IN ('REFUND', 'ROLLBACK')
        ),
        CONSTRAINT ck_wager_terminal_failure CHECK (
          (status IN ('REJECTED', 'FAILED') AND failure_code IS NOT NULL)
          OR status NOT IN ('REJECTED', 'FAILED')
        )
      )
    `);
    await queryRunner.query(`CREATE INDEX ix_wager_wallet_created ON wager_transactions(wallet_id, created_at, id)`);
    await queryRunner.query(`
      CREATE INDEX ix_wager_pending_reference ON wager_transactions(created_at)
      WHERE status = 'PENDING_REFERENCE'
    `);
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
    await queryRunner.query(`
      CREATE TABLE wallet_ledger_entries (
        id uuid PRIMARY KEY,
        wallet_id uuid NOT NULL,
        transaction_id uuid NOT NULL UNIQUE,
        direction varchar(6) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
        amount numeric(20, 2) NOT NULL CHECK (amount > 0),
        currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        balance_before numeric(20, 2) NOT NULL CHECK (balance_before >= 0),
        balance_after numeric(20, 2) NOT NULL CHECK (balance_after >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fk_ledger_wallet_scope FOREIGN KEY (wallet_id, currency)
          REFERENCES wallets(id, currency),
        CONSTRAINT fk_ledger_transaction_scope FOREIGN KEY (transaction_id, wallet_id, currency)
          REFERENCES wager_transactions(id, wallet_id, currency),
        CONSTRAINT ck_ledger_balances CHECK (
          (direction = 'CREDIT' AND balance_after = balance_before + amount)
          OR (direction = 'DEBIT' AND balance_after = balance_before - amount)
        )
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_ledger_wallet_cursor ON wallet_ledger_entries(wallet_id, created_at DESC, id DESC)
    `);
    await queryRunner.query(`
      CREATE FUNCTION prevent_ledger_mutation() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'wallet ledger entries are immutable';
      END;
      $$ LANGUAGE plpgsql
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_wallet_ledger_immutable
      BEFORE UPDATE OR DELETE ON wallet_ledger_entries
      FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation()
    `);
    await queryRunner.query(`
      CREATE TABLE inbox_messages (
        consumer_name varchar(128) NOT NULL,
        message_id varchar(256) NOT NULL,
        payload_hash char(64) NOT NULL,
        received_at timestamptz NOT NULL DEFAULT now(),
        processed_at timestamptz,
        PRIMARY KEY (consumer_name, message_id)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE outbox_messages (
        id uuid PRIMARY KEY,
        aggregate_id uuid NOT NULL,
        event_type varchar(128) NOT NULL,
        payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
        occurred_at timestamptz NOT NULL,
        attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at timestamptz,
        published_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_outbox_due ON outbox_messages(next_attempt_at, occurred_at, id)
      WHERE published_at IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE outbox_messages');
    await queryRunner.query('DROP TABLE inbox_messages');
    await queryRunner.query('DROP TRIGGER trg_wallet_ledger_immutable ON wallet_ledger_entries');
    await queryRunner.query('DROP FUNCTION prevent_ledger_mutation()');
    await queryRunner.query('DROP TABLE wallet_ledger_entries');
    await queryRunner.query('DROP TABLE wager_transactions');
    await queryRunner.query('DROP TABLE wallets');
    await queryRunner.query('DROP TABLE rooms');
  }
}
