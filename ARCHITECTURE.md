# Architecture decisions

## Domain boundaries

Financial rules live in `src/wagering/domain` and do not depend on NestJS or TypeORM. `Money` stores integer minor units as `bigint`; API and event contracts use decimal strings. PostgreSQL stores monetary values in exact `numeric` columns. ORM entities and persistence mapping must convert database decimal strings through `Money.from`.

Factories create valid domain objects; `rehydrate` reconstructs persisted state. `Wallet` is the aggregate root for balance changes, and every debit or credit creates a matching immutable ledger entry. `LOSS` records a processed transaction without a ledger entry.

## ORM and database

The project uses TypeORM because it is already part of the repository and is explicitly accepted by the challenge. PostgreSQL is the required database. Schema synchronization is disabled; versioned migrations own all schema changes.

The schema enforces wallet uniqueness by `(player_id, currency)`, nonnegative balances, transaction idempotency uniqueness, one ledger entry per transaction, matching wallet/player/currency foreign keys, balanced ledger arithmetic, and append-only ledger rows through a database trigger. Partial unique indexes reserve a reference against a duplicate refund or rollback, including while an operation is pending.

## Transaction and concurrency strategy

The application processes one wallet at a time using a PostgreSQL row lock (`SELECT ... FOR UPDATE`) inside the same SQL transaction that stores the wager, wallet balance, ledger entry, inbox receipt (for SQS), and outbox events. This lock is scoped to one wallet, so different wallets can proceed in parallel. Unique constraints remain the final defense against duplicate requests across application instances.

Outbox publication happens only after the financial database transaction commits. Multiple publishers claim rows with `FOR UPDATE SKIP LOCKED`, while a `NOT EXISTS` check permits only the oldest unpublished row for each aggregate to be claimed. A partial index supports that ordering query. A publish crash after SQS accepts an event can create a duplicate, so each event has a stable `eventId` used as the FIFO deduplication ID and consumers must remain idempotent. Publish failures get persisted exponential backoff. SQS delivery and publication are treated as at-least-once; persistent inbox deduplication and idempotent consumers provide recovery.

Transactions waiting on a reference store a due time and attempt count in PostgreSQL. A scheduled worker locks the wallet before rechecking the transaction, retries with exponential backoff, and rejects after 10 attempts or 24 hours. Missing references use `REFERENCE_NOT_FOUND`; an existing but terminally unprocessable reference uses `REFERENCE_NOT_PROCESSED`.

## Idempotency and payload hash

The `Idempotency-Key` header is authoritative and is unique within a provider. The payload hash is SHA-256 over canonical JSON containing only business fields: provider, external transaction ID, player, wallet, round, game, kind, money amount/currency, and reference external transaction ID. Keys are sorted recursively; transport headers and timestamps are excluded. Reusing a key with a different hash is an idempotency conflict.

Each wager stores `result_balance`, the balance included in its original response. A replay reads this snapshot instead of returning the wallet's newer current balance.

## Currency scope

The domain can represent different three-letter currency codes and rejects cross-currency arithmetic. The API currently restricts accepted operations to BRL to keep the challenge scope bounded. External contracts reject negative amounts and malformed decimal strings.

## Authentication

Authentication is intentionally out of scope for this challenge. No local username/password system will be added. The HTTP boundary will keep an explicit guard/provider identity extension point so a hosted OIDC provider such as Keycloak or Zitadel can be integrated later. Health endpoints and the internal SQS channel follow the challenge's stated trust boundary.

## Known implementation sequence

The migrations establish the PostgreSQL schema, including inbox/outbox storage and the aggregate-ordering index. The application service uses parameterized TypeORM SQL so it can keep the wallet row lock and all writes on one transaction manager. `/health/live` checks only the process; `/health/ready` checks PostgreSQL and SQS. `/metrics` exposes process-local Prometheus counters and latency/outbox gauges for scraping per instance; these metrics never participate in financial decisions. Tests cover domain behavior, three-process wagering concurrency, schema constraints, atomic inbox/outbox writes, worker death between commit and ack, redelivery, concurrent ordered publishers, restart recovery, and retry/DLQ behavior. The Vitest suite and both container-backed integration scenarios have passed in the local environment.
