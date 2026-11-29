import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { DataSource } from 'typeorm';
import { DomainError, FailureCode } from './domain/failure-code.js';
import { InboxMessage } from './domain/inbox-message.js';
import { OutboxMessage } from './domain/outbox-message.js';
import {
  IntegrationEvent,
  WalletBalanceChanged,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
} from './domain/integration-event.js';
import { LedgerDirection, WalletLedgerEntry } from './domain/ledger-entry.js';
import { Money } from './domain/money.js';
import { Wallet } from './domain/wallet.js';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
  type WagerTransactionState,
} from './domain/wager-transaction.js';
import type { CreateWalletDto, SubmitWagerTransactionDto } from './http/wagering.dto.js';
import { WageringMetrics } from '../observability/wagering-metrics.service.js';

type DbRow = Record<string, unknown>;
type SubmitResult = { httpStatus: number; body: Record<string, unknown> };

const rowsOf = (value: unknown): DbRow[] => {
  if (!Array.isArray(value)) return [];
  // TypeORM 1.x returns [rows, affected] for PostgreSQL statements with RETURNING.
  if (value.length === 2 && Array.isArray(value[0]) && typeof value[1] === 'number') {
    return value[0] as DbRow[];
  }
  return value as DbRow[];
};
const asString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value) ?? '';
};
const asOptionalString = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : asString(value);
const asDate = (value: unknown): Date =>
  value instanceof Date ? new Date(value.getTime()) : new Date(String(value));

@Injectable()
export class WageringService {
  private readonly logger = new Logger(WageringService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly metrics: WageringMetrics,
  ) {}

  async createWallet(input: CreateWalletDto): Promise<Record<string, unknown>> {
    const initialBalance = Money.from(input.initialBalance);
    if (initialBalance.isNegative()) {
      throw new BadRequestException({ code: FailureCode.InvalidMoney });
    }

    const id = randomUUID();
    const now = new Date();
    const wallet = Wallet.open({ id, playerId: input.playerId, initialBalance, now });

    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 1, $5, $5)`,
          [wallet.id, wallet.playerId, wallet.currency, wallet.balance.toString(), now],
        );

        if (!initialBalance.isZero()) {
          const opening = WagerTransaction.createOpening({
            id: randomUUID(),
            walletId: wallet.id,
            playerId: wallet.playerId,
            money: initialBalance,
            createdAt: now,
          });
          const before = Money.zero(wallet.currency);
          const entry = WalletLedgerEntry.create({
            id: randomUUID(),
            walletId: wallet.id,
            transactionId: opening.id,
            direction: LedgerDirection.Credit,
            money: initialBalance,
            balanceBefore: before,
            balanceAfter: initialBalance,
            createdAt: now,
          });

          await this.insertTransaction(manager, opening, initialBalance);
          await this.insertLedgerEntry(manager, entry);
          await this.enqueue(manager, WagerTransactionProcessed.from({
            eventId: randomUUID(),
            aggregateId: wallet.id,
            correlationId: opening.id,
            causationId: opening.id,
            occurredAt: now,
            data: {
              transactionId: opening.id,
              providerId: opening.providerId,
              externalTransactionId: opening.externalTransactionId,
              kind: opening.kind,
              money: initialBalance.toJSON(),
              balance: initialBalance.toJSON(),
            },
          }));
          await this.enqueue(manager, WalletBalanceChanged.from({
            eventId: randomUUID(),
            aggregateId: wallet.id,
            correlationId: opening.id,
            causationId: opening.id,
            occurredAt: now,
            data: {
              walletId: wallet.id,
              transactionId: opening.id,
              direction: LedgerDirection.Credit,
              money: initialBalance.toJSON(),
              balanceBefore: before.toJSON(),
              balanceAfter: initialBalance.toJSON(),
              walletVersion: wallet.version,
            },
          }));
        }
      });
    } catch (error) {
      const pgError = this.postgresError(error);
      if (pgError?.code === '23505' && pgError.constraint === 'uq_wallet_player_currency') {
        throw new ConflictException({ code: FailureCode.WalletAlreadyExists });
      }
      this.rethrowDatabaseError(error);
    }

    if (!initialBalance.isZero()) this.metrics.recordTransaction(WagerTransactionStatus.Processed);

    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }

  async getWallet(walletId: string): Promise<Record<string, unknown>> {
    const result = await this.readQuery(
      `SELECT id, player_id, currency, balance::text AS balance, version, created_at, updated_at
       FROM wallets WHERE id = $1`,
      [walletId],
    );
    const row = rowsOf(result)[0];
    if (!row) throw new NotFoundException({ code: FailureCode.WalletNotFound });
    const wallet = this.walletFromRow(row);
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
      createdAt: wallet.createdAt.toISOString(),
      updatedAt: wallet.updatedAt.toISOString(),
    };
  }

  async getLedger(walletId: string, cursor?: string, limitInput?: string): Promise<Record<string, unknown>> {
    const wallet = rowsOf(await this.readQuery('SELECT id FROM wallets WHERE id = $1', [walletId]))[0];
    if (!wallet) throw new NotFoundException({ code: FailureCode.WalletNotFound });

    const limit = limitInput === undefined ? 50 : Number(limitInput);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException({ message: 'limit must be an integer between 1 and 100' });
    }
    const decoded = cursor ? this.decodeCursor(cursor) : undefined;
    const result = await this.readQuery(
      `SELECT id, transaction_id, direction, amount::text AS amount, currency,
              balance_before::text AS balance_before, balance_after::text AS balance_after, created_at
       FROM wallet_ledger_entries
       WHERE wallet_id = $1
         AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
       ORDER BY created_at DESC, id DESC
       LIMIT $4`,
      [walletId, decoded?.createdAt ?? null, decoded?.id ?? null, limit + 1],
    );
    const rows = rowsOf(result);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const entries = page.map((row) => ({
      id: asString(row.id),
      transactionId: asString(row.transaction_id),
      direction: asString(row.direction),
      money: Money.from({ amount: asString(row.amount), currency: asString(row.currency).trim() }).toJSON(),
      balanceBefore: Money.from({
        amount: asString(row.balance_before),
        currency: asString(row.currency).trim(),
      }).toJSON(),
      balanceAfter: Money.from({
        amount: asString(row.balance_after),
        currency: asString(row.currency).trim(),
      }).toJSON(),
      createdAt: asDate(row.created_at).toISOString(),
    }));
    const last = page.at(-1);
    return {
      items: entries,
      nextCursor:
        hasMore && last
          ? this.encodeCursor(asDate(last.created_at), asString(last.id))
          : null,
    };
  }

  async reconcileWallet(walletId: string): Promise<Record<string, unknown>> {
    const result = await this.readQuery(
      `SELECT w.currency, w.balance::text AS stored_balance,
              COALESCE(SUM(CASE WHEN l.direction = 'CREDIT' THEN l.amount ELSE -l.amount END), 0)
                ::numeric(20, 2)::text AS calculated_balance,
              COUNT(l.id)::text AS checked_entries
       FROM wallets w
       LEFT JOIN wallet_ledger_entries l ON l.wallet_id = w.id
       WHERE w.id = $1
       GROUP BY w.id, w.currency, w.balance`,
      [walletId],
    );
    const row = rowsOf(result)[0];
    if (!row) throw new NotFoundException({ code: FailureCode.WalletNotFound });

    const currency = asString(row.currency).trim();
    const storedBalance = Money.from({ amount: asString(row.stored_balance), currency });
    const calculatedBalance = Money.from({ amount: asString(row.calculated_balance), currency });
    const difference = storedBalance.subtract(calculatedBalance);
    const consistent = difference.isZero();
    const checkedEntries = Number(row.checked_entries);

    if (!consistent) {
      this.metrics.reconciliationMismatchObserved();
      this.logger.error(JSON.stringify({
        event: 'wallet_reconciliation_mismatch',
        walletId,
        checkedEntries,
      }));
    }

    return {
      walletId,
      storedBalance: storedBalance.toJSON(),
      calculatedBalance: calculatedBalance.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries,
    };
  }

  async submitTransaction(
    idempotencyKey: string | undefined,
    input: SubmitWagerTransactionDto,
    inboxContext?: { consumerName: string; messageId: string },
  ): Promise<SubmitResult> {
    const startedAt = Date.now();
    if (!idempotencyKey || idempotencyKey.trim().length === 0 || idempotencyKey.length > 256) {
      throw new BadRequestException({ message: 'Idempotency-Key is required and must be at most 256 characters' });
    }
    if (input.kind === WagerTransactionKind.Opening) {
      throw new BadRequestException({ code: FailureCode.InvalidTransactionState });
    }
    const money = Money.from(input.money);
    if (!money.isPositive()) {
      throw new BadRequestException({ code: FailureCode.AmountMustBePositive });
    }
    const payloadHash = this.hashPayload(input);

    try {
      const result = await this.dataSource.transaction(async (manager) => {
        if (inboxContext) {
          const inboxMessage = InboxMessage.receive({
            ...inboxContext,
            payloadHash,
          });
          const receivedRows = rowsOf(await manager.query(
            `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (consumer_name, message_id) DO NOTHING
             RETURNING message_id`,
            [
              inboxMessage.consumerName,
              inboxMessage.messageId,
              inboxMessage.payloadHash,
              inboxMessage.receivedAt,
            ],
          ));
          if (receivedRows.length === 0) {
            const priorInbox = rowsOf(await manager.query(
              `SELECT payload_hash FROM inbox_messages
               WHERE consumer_name = $1 AND message_id = $2`,
              [inboxMessage.consumerName, inboxMessage.messageId],
            ))[0];
            if (priorInbox && asString(priorInbox.payload_hash).trim() !== payloadHash) {
              throw new ConflictException({ code: FailureCode.IdempotencyPayloadConflict });
            }
            const priorTransaction = await this.findByIdempotencyKey(
              manager,
              input.providerId,
              idempotencyKey,
            );
            if (priorTransaction) {
              await this.markInboxProcessed(manager, inboxMessage.consumerName, inboxMessage.messageId, new Date());
              return this.replayResult(priorTransaction, payloadHash);
            }
            await this.markInboxProcessed(manager, inboxMessage.consumerName, inboxMessage.messageId, new Date());
            return { httpStatus: 200, body: { duplicateMessage: true, idempotentReplay: true } };
          }
        }

        const initialReplay = await this.findByIdempotencyKey(manager, input.providerId, idempotencyKey);
        if (initialReplay) {
          if (inboxContext) {
            await this.markInboxProcessed(manager, inboxContext.consumerName, inboxContext.messageId, new Date());
          }
          return this.replayResult(initialReplay, payloadHash);
        }

        const walletRows = rowsOf(await manager.query(
          `SELECT id, player_id, currency, balance::text AS balance, version, created_at, updated_at
           FROM wallets WHERE id = $1 FOR UPDATE`,
          [input.walletId],
        ));
        const walletRow = walletRows[0];
        if (!walletRow) throw new NotFoundException({ code: FailureCode.WalletNotFound });
        const wallet = this.walletFromRow(walletRow);
        if (wallet.playerId !== input.playerId) {
          throw new UnprocessableEntityException({ code: FailureCode.ReferenceMismatch });
        }
        if (wallet.currency !== money.currency) {
          throw new UnprocessableEntityException({ code: FailureCode.CurrencyMismatch });
        }

        const lockedReplay = await this.findByIdempotencyKey(manager, input.providerId, idempotencyKey);
        if (lockedReplay) {
          if (inboxContext) {
            await this.markInboxProcessed(manager, inboxContext.consumerName, inboxContext.messageId, new Date());
          }
          return this.replayResult(lockedReplay, payloadHash);
        }

        const externalDuplicate = rowsOf(await manager.query(
          `SELECT id FROM wager_transactions WHERE provider_id = $1 AND external_transaction_id = $2`,
          [input.providerId, input.externalTransactionId],
        ))[0];
        if (externalDuplicate) {
          throw new ConflictException({ code: FailureCode.IdempotencyPayloadConflict });
        }

        const now = new Date();
        const transaction = WagerTransaction.create({
          id: randomUUID(),
          providerId: input.providerId,
          externalTransactionId: input.externalTransactionId,
          idempotencyKey,
          payloadHash,
          walletId: input.walletId,
          playerId: input.playerId,
          roundId: input.roundId,
          gameId: input.gameId,
          kind: input.kind as Exclude<WagerTransactionKind, WagerTransactionKind.Opening>,
          money,
          referenceExternalTransactionId: input.referenceExternalTransactionId,
          createdAt: now,
        });

        let reference: WagerTransaction | undefined;
        let ledgerEntry: WalletLedgerEntry | undefined;

        if (transaction.requiresReference() || transaction.referenceExternalTransactionId) {
          const duplicateReversal = transaction.requiresReference()
            ? rowsOf(await manager.query(
                `SELECT id FROM wager_transactions
                 WHERE provider_id = $1 AND reference_external_transaction_id = $2
                   AND kind = $3 AND status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED')
                 LIMIT 1`,
                [input.providerId, transaction.referenceExternalTransactionId, transaction.kind],
              ))[0]
            : undefined;
          if (duplicateReversal) {
            transaction.reject(FailureCode.ReferenceAlreadyReversed);
          } else {
            const referenceRows = rowsOf(await manager.query(
              `SELECT * FROM wager_transactions
               WHERE provider_id = $1 AND external_transaction_id = $2`,
              [input.providerId, transaction.referenceExternalTransactionId],
            ));
            if (!referenceRows[0]) {
              transaction.markPendingReference();
            } else {
              reference = this.transactionFromRow(referenceRows[0]);
              if (
                reference.status === WagerTransactionStatus.Pending ||
                reference.status === WagerTransactionStatus.PendingReference
              ) {
                transaction.markPendingReference();
              } else if (reference.status !== WagerTransactionStatus.Processed) {
                transaction.reject(FailureCode.ReferenceNotProcessed);
              } else {
                try {
                  transaction.assertReferenceAllowed(reference);
                } catch (error) {
                  if (error instanceof DomainError) transaction.reject(error.code);
                  else throw error;
                }
              }
            }
          }
        }

        ledgerEntry = this.applyFinancialEffect(wallet, transaction, reference, now);

        const resultBalance = wallet.balance;
        await this.insertTransaction(manager, transaction, resultBalance);

        if (ledgerEntry) {
          const updated = rowsOf(await manager.query(
            `UPDATE wallets SET balance = $1, version = $2, updated_at = $3
             WHERE id = $4 AND version = $5 RETURNING id`,
            [wallet.balance.toString(), wallet.version, now, wallet.id, wallet.version - 1],
          ));
          if (updated.length !== 1) {
            this.logger.error(JSON.stringify({
              event: 'wallet_balance_update_failed',
              walletId: wallet.id,
              expectedVersion: wallet.version - 1,
            }));
            throw new ServiceUnavailableException({ code: FailureCode.InfrastructureFailure });
          }
          await this.insertLedgerEntry(manager, ledgerEntry);
        }

        await this.enqueueTransactionEvents(manager, wallet, transaction, ledgerEntry, now);
        if (inboxContext) {
          await this.markInboxProcessed(manager, inboxContext.consumerName, inboxContext.messageId, now);
        }
        return this.submitResult(transaction, resultBalance, false);
      });
      if (result.body.idempotentReplay !== true) {
        const status = typeof result.body.status === 'string' ? result.body.status : 'UNKNOWN';
        this.metrics.recordTransaction(status);
        this.logger.log(JSON.stringify({
          event: 'wager_transaction_committed',
          correlationId: idempotencyKey,
          transactionId: typeof result.body.transactionId === 'string' ? result.body.transactionId : '',
          walletId: input.walletId,
          providerId: input.providerId,
          status,
        }));
      }
      return result;
    } catch (error) {
      if (error instanceof ConflictException || error instanceof NotFoundException ||
          error instanceof BadRequestException || error instanceof UnprocessableEntityException ||
          error instanceof ServiceUnavailableException) {
        throw error;
      }
      const pgError = this.postgresError(error);
      this.logger.error(JSON.stringify({
        event: 'wager_transaction_infrastructure_failure',
        correlationId: idempotencyKey,
        providerId: input.providerId,
        walletId: input.walletId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        databaseCode: pgError?.code ?? 'UNKNOWN',
      }));
      if (pgError?.code && ['55P03', '40P01', '40001'].includes(pgError.code)) {
        this.metrics.lockConflictObserved();
      }
      if (pgError?.code === '23505') {
        const existing = rowsOf(await this.readQuery(
          `SELECT * FROM wager_transactions WHERE provider_id = $1 AND idempotency_key = $2`,
          [input.providerId, idempotencyKey],
        ))[0];
        if (existing) return this.replayResult(existing, payloadHash);
        throw new ConflictException({ code: FailureCode.IdempotencyPayloadConflict });
      }
      this.rethrowDatabaseError(error);
    } finally {
      this.metrics.recordProcessingLatency(Date.now() - startedAt);
    }
  }

  async getTransactionById(transactionId: string): Promise<Record<string, unknown>> {
    const result = await this.readQuery('SELECT * FROM wager_transactions WHERE id = $1', [transactionId]);
    const row = rowsOf(result)[0];
    if (!row) throw new NotFoundException({ message: 'Wager transaction not found' });
    return this.transactionResponse(row);
  }

  async reprocessPendingReferences(batchSize = 50): Promise<void> {
    const result = await this.readQuery(
      `SELECT id FROM wager_transactions
       WHERE status = 'PENDING_REFERENCE'
         AND (reference_next_attempt_at IS NULL OR reference_next_attempt_at <= now())
       ORDER BY COALESCE(reference_next_attempt_at, created_at), id
       LIMIT $1`,
      [batchSize],
    );
    await Promise.all(rowsOf(result).map(async (row) => {
      try {
        await this.reprocessPendingReference(asString(row.id));
      } catch {
        this.logger.warn(JSON.stringify({
          event: 'pending_reference_retry_failed',
          transactionId: asString(row.id),
        }));
      }
    }));
  }

  async getTransactionByProviderReference(
    providerId: string,
    externalTransactionId: string,
  ): Promise<Record<string, unknown>> {
    const result = await this.readQuery(
      `SELECT * FROM wager_transactions WHERE provider_id = $1 AND external_transaction_id = $2`,
      [providerId, externalTransactionId],
    );
    const row = rowsOf(result)[0];
    if (!row) throw new NotFoundException({ message: 'Wager transaction not found' });
    return this.transactionResponse(row);
  }

  private async findByIdempotencyKey(
    manager: EntityManager,
    providerId: string,
    idempotencyKey: string,
  ): Promise<DbRow | undefined> {
    return rowsOf(await manager.query(
      `SELECT * FROM wager_transactions WHERE provider_id = $1 AND idempotency_key = $2`,
      [providerId, idempotencyKey],
    ))[0];
  }

  private applyFinancialEffect(
    wallet: Wallet,
    transaction: WagerTransaction,
    reference: WagerTransaction | undefined,
    now: Date,
    allowPendingReference = false,
  ): WalletLedgerEntry | undefined {
    if (
      transaction.status !== WagerTransactionStatus.Pending &&
      !(allowPendingReference && transaction.status === WagerTransactionStatus.PendingReference)
    ) {
      return undefined;
    }

    let entry: WalletLedgerEntry | undefined;
    try {
      switch (transaction.kind) {
        case WagerTransactionKind.Bet:
          entry = wallet.debit(transaction.money, transaction.id, randomUUID(), now);
          break;
        case WagerTransactionKind.Win:
        case WagerTransactionKind.Refund:
          entry = wallet.credit(transaction.money, transaction.id, randomUUID(), now);
          break;
        case WagerTransactionKind.Rollback: {
          if (!reference) throw new DomainError(FailureCode.MissingReference, 'Reference is unresolved');
          if (transaction.ledgerDirectionFor(reference) === LedgerDirection.Credit) {
            entry = wallet.credit(transaction.money, transaction.id, randomUUID(), now);
          } else {
            entry = wallet.debit(
              transaction.money,
              transaction.id,
              randomUUID(),
              now,
              FailureCode.RollbackWouldOverdraw,
            );
          }
          break;
        }
        case WagerTransactionKind.Loss:
          break;
        case WagerTransactionKind.Opening:
          throw new DomainError(FailureCode.InvalidTransactionState, 'OPENING cannot be submitted');
      }
      transaction.markProcessed(reference?.id, now);
    } catch (error) {
      if (error instanceof DomainError) transaction.reject(error.code);
      else throw error;
    }
    return entry;
  }

  private async reprocessPendingReference(transactionId: string): Promise<void> {
    const committed = await this.dataSource.transaction(async (manager) => {
      const peek = rowsOf(await manager.query(
        `SELECT wallet_id FROM wager_transactions
         WHERE id = $1 AND status = 'PENDING_REFERENCE'
           AND (reference_next_attempt_at IS NULL OR reference_next_attempt_at <= now())`,
        [transactionId],
      ))[0];
      if (!peek) return;

      const walletRow = rowsOf(await manager.query(
        `SELECT id, player_id, currency, balance::text AS balance, version, created_at, updated_at
         FROM wallets WHERE id = $1 FOR UPDATE`,
        [peek.wallet_id],
      ))[0];
      if (!walletRow) return;
      const wallet = this.walletFromRow(walletRow);
      const transactionRow = rowsOf(await manager.query(
        `SELECT * FROM wager_transactions
         WHERE id = $1 AND status = 'PENDING_REFERENCE'
           AND (reference_next_attempt_at IS NULL OR reference_next_attempt_at <= now())
         FOR UPDATE`,
        [transactionId],
      ))[0];
      if (!transactionRow) return;

      const transaction = this.transactionFromRow(transactionRow);
      const attempts = Number(transactionRow.reference_attempts);
      const now = new Date();
      const ageMs = now.getTime() - transaction.createdAt.getTime();
      const referenceRows = rowsOf(await manager.query(
        `SELECT * FROM wager_transactions
         WHERE provider_id = $1 AND external_transaction_id = $2`,
        [transaction.providerId, transaction.referenceExternalTransactionId],
      ));
      const reference = referenceRows[0]
        ? this.transactionFromRow(referenceRows[0])
        : undefined;

      if (!reference) {
        if (attempts >= 10 || ageMs >= 24 * 60 * 60 * 1_000) {
          transaction.reject(FailureCode.ReferenceNotFound);
        } else {
          await this.scheduleReferenceRetry(manager, transactionId, attempts, now);
          return undefined;
        }
      } else if (
        reference.status === WagerTransactionStatus.Pending ||
        reference.status === WagerTransactionStatus.PendingReference
      ) {
        if (ageMs >= 24 * 60 * 60 * 1_000) {
          transaction.reject(FailureCode.ReferenceNotProcessed);
        } else {
          await this.scheduleReferenceRetry(manager, transactionId, attempts, now);
          return undefined;
        }
      } else if (reference.status !== WagerTransactionStatus.Processed) {
        transaction.reject(FailureCode.ReferenceNotProcessed);
      } else {
        const duplicateReversal = transaction.requiresReference()
          ? rowsOf(await manager.query(
              `SELECT id FROM wager_transactions
               WHERE id <> $1 AND provider_id = $2 AND reference_external_transaction_id = $3
                 AND kind = $4 AND status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED')
               LIMIT 1`,
              [transaction.id, transaction.providerId, transaction.referenceExternalTransactionId, transaction.kind],
            ))[0]
          : undefined;
        if (duplicateReversal) {
          transaction.reject(FailureCode.ReferenceAlreadyReversed);
        } else {
          try {
            transaction.assertReferenceAllowed(reference);
          } catch (error) {
            if (error instanceof DomainError) transaction.reject(error.code);
            else throw error;
          }
        }
      }

      const entry = transaction.status === WagerTransactionStatus.PendingReference
        ? this.applyFinancialEffect(wallet, transaction, reference, now, true)
        : undefined;
      const resultBalance = wallet.balance;
      const finalAttempts = attempts + 1;
      await manager.query(
        `UPDATE wager_transactions
         SET status = $2, reference_transaction_id = $3, failure_code = $4,
             processed_at = $5, result_balance = $6, reference_attempts = $7,
             reference_next_attempt_at = NULL
         WHERE id = $1`,
        [
          transaction.id,
          transaction.status,
          transaction.referenceTransactionId ?? null,
          transaction.failureCode ?? null,
          transaction.processedAt ?? null,
          resultBalance.toString(),
          finalAttempts,
        ],
      );

      if (entry) {
        const updated = rowsOf(await manager.query(
          `UPDATE wallets SET balance = $1, version = $2, updated_at = $3
           WHERE id = $4 AND version = $5 RETURNING id`,
          [wallet.balance.toString(), wallet.version, now, wallet.id, wallet.version - 1],
        ));
        if (updated.length !== 1) {
          throw new ServiceUnavailableException({ code: FailureCode.InfrastructureFailure });
        }
        await this.insertLedgerEntry(manager, entry);
      }
      await this.enqueueTransactionEvents(manager, wallet, transaction, entry, now);
      return {
        status: transaction.status,
        transactionId: transaction.id,
        walletId: wallet.id,
        providerId: transaction.providerId,
        attempts: finalAttempts,
      };
    });
    if (committed) {
      this.metrics.recordTransaction(committed.status);
      this.logger.log(JSON.stringify({
        event: 'pending_reference_resolved',
        transactionId: committed.transactionId,
        walletId: committed.walletId,
        providerId: committed.providerId,
        status: committed.status,
        attempts: committed.attempts,
      }));
    }
  }

  private async scheduleReferenceRetry(
    manager: EntityManager,
    transactionId: string,
    attempts: number,
    now: Date,
  ): Promise<void> {
    const nextAttempts = attempts + 1;
    const backoffMs = Math.min(5 * 60_000, 1_000 * 2 ** Math.min(nextAttempts - 1, 8));
    await manager.query(
      `UPDATE wager_transactions
       SET reference_attempts = $2, reference_next_attempt_at = $3
       WHERE id = $1`,
      [transactionId, nextAttempts, new Date(now.getTime() + backoffMs)],
    );
    this.metrics.retryScheduled();
  }

  private replayResult(row: DbRow, payloadHash: string): SubmitResult {
    const transaction = this.transactionFromRow(row);
    if (!transaction.matchesPayload(payloadHash)) {
      throw new ConflictException({ code: FailureCode.IdempotencyPayloadConflict });
    }
    this.metrics.duplicateDetected();
    return this.submitResult(transaction, this.moneyFromRow(row, 'result_balance'), true);
  }

  private submitResult(
    transaction: WagerTransaction,
    balance: Money,
    idempotentReplay: boolean,
  ): SubmitResult {
    const httpStatus =
      transaction.status === WagerTransactionStatus.Rejected
        ? 422
        : transaction.status === WagerTransactionStatus.Failed
          ? 503
          : transaction.status === WagerTransactionStatus.PendingReference ||
              transaction.status === WagerTransactionStatus.Pending
            ? 202
            : 200;
    return {
      httpStatus,
      body: {
        transactionId: transaction.id,
        status: transaction.status,
        balance: balance.toJSON(),
        idempotentReplay,
        ...(transaction.failureCode ? { failureCode: transaction.failureCode } : {}),
      },
    };
  }

  private transactionResponse(row: DbRow): Record<string, unknown> {
    const transaction = this.transactionFromRow(row);
    return {
      transactionId: transaction.id,
      providerId: transaction.providerId,
      externalTransactionId: transaction.externalTransactionId,
      playerId: transaction.playerId,
      walletId: transaction.walletId,
      roundId: transaction.roundId,
      gameId: transaction.gameId,
      kind: transaction.kind,
      status: transaction.status,
      money: transaction.money.toJSON(),
      balance: this.moneyFromRow(row, 'result_balance').toJSON(),
      ...(transaction.referenceExternalTransactionId
        ? { referenceExternalTransactionId: transaction.referenceExternalTransactionId }
        : {}),
      ...(transaction.referenceTransactionId
        ? { referenceTransactionId: transaction.referenceTransactionId }
        : {}),
      ...(transaction.failureCode ? { failureCode: transaction.failureCode } : {}),
      createdAt: transaction.createdAt.toISOString(),
      ...(transaction.processedAt ? { processedAt: transaction.processedAt.toISOString() } : {}),
    };
  }

  private async insertTransaction(
    manager: EntityManager,
    transaction: WagerTransaction,
    resultBalance: Money,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO wager_transactions (
         id, provider_id, external_transaction_id, idempotency_key, payload_hash,
         wallet_id, player_id, round_id, game_id, kind, amount, currency,
         reference_external_transaction_id, reference_transaction_id, status,
         failure_code, created_at, processed_at, result_balance, reference_next_attempt_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
      [
        transaction.id,
        transaction.providerId,
        transaction.externalTransactionId,
        transaction.idempotencyKey,
        transaction.payloadHash,
        transaction.walletId,
        transaction.playerId,
        transaction.roundId,
        transaction.gameId,
        transaction.kind,
        transaction.money.toString(),
        transaction.money.currency,
        transaction.referenceExternalTransactionId ?? null,
        transaction.referenceTransactionId ?? null,
        transaction.status,
        transaction.failureCode ?? null,
        transaction.createdAt,
        transaction.processedAt ?? null,
        resultBalance.toString(),
        transaction.status === WagerTransactionStatus.PendingReference
          ? new Date(transaction.createdAt.getTime() + 1_000)
          : null,
      ],
    );
  }

  private async insertLedgerEntry(manager: EntityManager, entry: WalletLedgerEntry): Promise<void> {
    await manager.query(
      `INSERT INTO wallet_ledger_entries (
         id, wallet_id, transaction_id, direction, amount, currency,
         balance_before, balance_after, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        entry.id,
        entry.walletId,
        entry.transactionId,
        entry.direction,
        entry.money.toString(),
        entry.money.currency,
        entry.balanceBefore.toString(),
        entry.balanceAfter.toString(),
        entry.createdAt,
      ],
    );
  }

  private async enqueue(
    manager: EntityManager,
    event: IntegrationEvent<unknown>,
  ): Promise<void> {
    const message = OutboxMessage.enqueue(event);
    await manager.query(
      `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [message.id, message.aggregateId, message.eventType, JSON.stringify(message.payload), message.occurredAt],
    );
  }

  private async markInboxProcessed(
    manager: EntityManager,
    consumerName: string,
    messageId: string,
    at: Date,
  ): Promise<void> {
    await manager.query(
      `UPDATE inbox_messages SET processed_at = $3 WHERE consumer_name = $1 AND message_id = $2`,
      [consumerName, messageId, at],
    );
  }

  private async enqueueTransactionEvents(
    manager: EntityManager,
    wallet: Wallet,
    transaction: WagerTransaction,
    entry: WalletLedgerEntry | undefined,
    now: Date,
  ): Promise<void> {
    const eventContext = {
      aggregateId: wallet.id,
      correlationId: transaction.idempotencyKey,
      causationId: transaction.id,
      occurredAt: now,
    };
    if (transaction.status === WagerTransactionStatus.Processed) {
      await this.enqueue(manager, WagerTransactionProcessed.from({
        ...eventContext,
        eventId: randomUUID(),
        data: {
          transactionId: transaction.id,
          providerId: transaction.providerId,
          externalTransactionId: transaction.externalTransactionId,
          kind: transaction.kind,
          money: transaction.money.toJSON(),
          balance: wallet.balance.toJSON(),
        },
      }));
    } else if (transaction.status === WagerTransactionStatus.Rejected && transaction.failureCode) {
      await this.enqueue(manager, WagerTransactionRejected.from({
        ...eventContext,
        eventId: randomUUID(),
        data: {
          transactionId: transaction.id,
          providerId: transaction.providerId,
          externalTransactionId: transaction.externalTransactionId,
          kind: transaction.kind,
          failureCode: transaction.failureCode,
        },
      }));
    } else if (transaction.status === WagerTransactionStatus.PendingReference) {
      await this.enqueue(manager, WagerTransactionPendingReference.from({
        ...eventContext,
        eventId: randomUUID(),
        data: {
          transactionId: transaction.id,
          providerId: transaction.providerId,
          referenceExternalTransactionId: transaction.referenceExternalTransactionId ?? '',
          kind: transaction.kind,
        },
      }));
    }

    if (entry) {
      await this.enqueue(manager, WalletBalanceChanged.from({
        ...eventContext,
        eventId: randomUUID(),
        data: {
          walletId: wallet.id,
          transactionId: transaction.id,
          direction: entry.direction,
          money: entry.money.toJSON(),
          balanceBefore: entry.balanceBefore.toJSON(),
          balanceAfter: entry.balanceAfter.toJSON(),
          walletVersion: wallet.version,
        },
      }));
    }
  }

  private walletFromRow(row: DbRow): Wallet {
    const currency = asString(row.currency).trim();
    return Wallet.rehydrate({
      id: asString(row.id),
      playerId: asString(row.player_id),
      currency,
      balance: Money.from({ amount: asString(row.balance), currency }),
      version: Number(row.version),
      createdAt: asDate(row.created_at),
      updatedAt: asDate(row.updated_at),
    });
  }

  private transactionFromRow(row: DbRow): WagerTransaction {
    const state: WagerTransactionState = {
      id: asString(row.id),
      providerId: asString(row.provider_id),
      externalTransactionId: asString(row.external_transaction_id),
      idempotencyKey: asString(row.idempotency_key),
      payloadHash: asString(row.payload_hash).trim(),
      walletId: asString(row.wallet_id),
      playerId: asString(row.player_id),
      roundId: asString(row.round_id),
      gameId: asString(row.game_id),
      kind: asString(row.kind) as WagerTransactionKind,
      money: this.moneyFromRow(row, 'amount'),
      referenceExternalTransactionId: asOptionalString(row.reference_external_transaction_id),
      createdAt: asDate(row.created_at),
      status: asString(row.status) as WagerTransactionStatus,
      referenceTransactionId: asOptionalString(row.reference_transaction_id),
      failureCode: asOptionalString(row.failure_code) as FailureCode | undefined,
      processedAt: row.processed_at ? asDate(row.processed_at) : undefined,
    };
    return WagerTransaction.rehydrate(state);
  }

  private moneyFromRow(row: DbRow, amountColumn: string): Money {
    return Money.from({
      amount: asString(row[amountColumn]),
      currency: asString(row.currency).trim(),
    });
  }

  private hashPayload(input: SubmitWagerTransactionDto): string {
    const payload = {
      providerId: input.providerId,
      externalTransactionId: input.externalTransactionId,
      playerId: input.playerId,
      walletId: input.walletId,
      roundId: input.roundId,
      gameId: input.gameId,
      kind: input.kind,
      money: { amount: input.money.amount, currency: input.money.currency },
      ...(input.referenceExternalTransactionId
        ? { referenceExternalTransactionId: input.referenceExternalTransactionId }
        : {}),
    };
    return createHash('sha256').update(this.canonicalJson(payload)).digest('hex');
  }

  private canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((item) => this.canonicalJson(item)).join(',')}]`;
    if (typeof value === 'object' && value !== null) {
      const object = value as Record<string, unknown>;
      const entries = Object.keys(object).sort().map(
        (key) => `${JSON.stringify(key)}:${this.canonicalJson(object[key])}`,
      );
      return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value);
  }

  private encodeCursor(createdAt: Date, id: string): string {
    return Buffer.from(JSON.stringify({ createdAt: createdAt.toISOString(), id })).toString('base64url');
  }

  private decodeCursor(cursor: string): { createdAt: string; id: string } {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (
        typeof parsed === 'object' && parsed !== null &&
        'createdAt' in parsed && 'id' in parsed &&
        typeof parsed.createdAt === 'string' && typeof parsed.id === 'string' &&
        !Number.isNaN(Date.parse(parsed.createdAt)) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.id)
      ) {
        return { createdAt: parsed.createdAt, id: parsed.id };
      }
    } catch {
      // Convert malformed cursors into a stable client error below.
    }
    throw new BadRequestException({ message: 'cursor is invalid' });
  }

  private postgresError(error: unknown): { code?: string; constraint?: string } | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const outer = error as Record<string, unknown>;
    const inner = typeof outer.driverError === 'object' && outer.driverError !== null
      ? outer.driverError as Record<string, unknown>
      : outer;
    return {
      code: typeof inner.code === 'string' ? inner.code : undefined,
      constraint: typeof inner.constraint === 'string' ? inner.constraint : undefined,
    };
  }

  private rethrowDatabaseError(error: unknown): never {
    if (error instanceof DomainError) {
      throw new BadRequestException({ code: error.code });
    }
    if (
      error instanceof BadRequestException ||
      error instanceof ConflictException ||
      error instanceof NotFoundException ||
      error instanceof UnprocessableEntityException ||
      error instanceof ServiceUnavailableException
    ) {
      throw error;
    }
    const pgError = this.postgresError(error);
    this.logger.error(JSON.stringify({
      event: 'database_operation_failed',
      errorName: error instanceof Error ? error.name : 'UnknownError',
      databaseCode: pgError?.code ?? 'UNKNOWN',
      constraint: pgError?.constraint ?? '',
    }));
    throw new ServiceUnavailableException({ code: FailureCode.InfrastructureFailure });
  }

  private async readQuery(sql: string, parameters: unknown[] = []): Promise<unknown> {
    try {
      return await this.dataSource.query(sql, parameters);
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }
}
