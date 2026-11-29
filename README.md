# Distributed Wagering Processor

NestJS service for processing wagering operations with exact money values, a persistent wallet ledger, PostgreSQL, and at-least-once messaging.

## Requirements

- Bun 1.4.5
- Docker Compose

## Local setup

```bash
bun install
cp .env.example .env
docker compose up -d
bun run migration:run
bun run start:dev
```

The API listens on `http://localhost:3000`. The local PostgreSQL credentials in `.env.example` are for development only.

## Wagering API

- `POST /wallets` creates a wallet and records a positive opening balance in the ledger.
- `GET /wallets/:walletId` reads the current balance.
- `GET /wallets/:walletId/ledger?cursor=...&limit=50` reads an immutable ledger page.
- `POST /wallets/:walletId/reconciliation` compares the stored balance with the ledger.
- `POST /wagering/transactions` submits an operation. Send the required `Idempotency-Key` header.
- `GET /wagering/transactions/:transactionId` and `GET /providers/:providerId/wagering/transactions/:externalTransactionId` read transaction results.

Processed operations return `200`; pending-reference operations return `202`; idempotency conflicts return `409`; business-rule rejections return `422`; malformed requests return `400`; transient infrastructure failures return `503`. Duplicate wallet creation returns `409`.

## Database migrations

Migrations are versioned TypeORM classes. Schema synchronization is disabled. Run pending migrations with:

```bash
bun run migration:run
```

Revert the latest migration with:

```bash
bun run migration:revert
```

Review migration state with `bun run migration:show`.

## Required tests

Run the isolated PostgreSQL test service and MiniStack, then run the three-process concurrency scenario:

```powershell
docker compose --profile test up -d postgres-test ministack
$env:DATABASE_URL="postgres://salas:localdev@localhost:5433/salas_api_test"
bun run test
bun run test:distributed
bun run test:messaging
```

Both integration commands refuse to start unless the database name ends in `_test`. The distributed test starts three independent API processes and checks 50 concurrent copies of one wager, conflicting payload reuse, concurrent bets against one balance, parallel activity on separate wallets, pending REFUND resolution after its BET arrives, ledger entries, and reconciliation. The messaging test uses MiniStack and PostgreSQL to check atomic inbox/outbox persistence, a worker killed after commit but before ack, redelivery, concurrent publishers with per-wallet event ordering, restart recovery, retry, and DLQ behavior. Unit tests cover the domain without a database.

## Current scope

Domain unit tests and container-backed scenarios for three-process concurrency, SQS recovery, outbox publisher races, ordered event publication, and DLQ delivery are implemented and passed. The Vitest suite reports 20 passing tests; the distributed and messaging integration commands also passed against the isolated PostgreSQL and MiniStack containers.

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for persistence choices, transactional boundaries, concurrency strategy, and authentication scope.
