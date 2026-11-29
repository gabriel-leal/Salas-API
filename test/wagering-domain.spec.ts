import { describe, expect, it } from 'vitest';
import { DomainError, FailureCode } from '../src/wagering/domain/failure-code.js';
import { LedgerDirection } from '../src/wagering/domain/ledger-entry.js';
import { Money } from '../src/wagering/domain/money.js';
import { Wallet } from '../src/wagering/domain/wallet.js';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../src/wagering/domain/wager-transaction.js';

const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const instant = new Date('2026-01-01T00:00:00.000Z');

function transaction(
  kind: Exclude<WagerTransactionKind, WagerTransactionKind.Opening>,
  options: { id?: string; externalTransactionId?: string; reference?: string; amount?: string } = {},
): WagerTransaction {
  return WagerTransaction.create({
    id: options.id ?? `tx-${kind.toLowerCase()}`,
    providerId: 'provider-a',
    externalTransactionId: options.externalTransactionId ?? `external-${kind.toLowerCase()}`,
    idempotencyKey: `key-${options.id ?? kind}`,
    payloadHash: `hash-${options.id ?? kind}`,
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: brl(options.amount ?? '25.00'),
    referenceExternalTransactionId: options.reference,
    createdAt: instant,
  });
}

function expectDomainError(action: () => unknown, code: FailureCode): void {
  let actual: unknown;
  try {
    action();
  } catch (error) {
    actual = error;
  }
  expect(actual).toBeInstanceOf(DomainError);
  expect((actual as DomainError).code).toBe(code);
}

function processedReference(
  kind: Exclude<WagerTransactionKind, WagerTransactionKind.Opening>,
  amount = '25.00',
): WagerTransaction {
  const reference = transaction(kind, { id: `reference-${kind}`, amount });
  reference.markProcessed(undefined, instant);
  return reference;
}

describe('Money', () => {
  it('keeps decimal strings exact and always serializes two fractional digits', () => {
    const value = brl('9007199254740993.09');

    expect(value.add(brl('0.91')).toString()).toBe('9007199254740994.00');
    expect(brl('25').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(brl('0.01').subtract(brl('0.02')).toString()).toBe('-0.01');
  });

  it.each(['', ' 1.00', '01.00', '1.', '.10', '1.001', '1e2', 'NaN', 'Infinity']) (
    'rejects malformed decimal amount %j',
    (amount) => {
      expectDomainError(() => brl(amount), FailureCode.InvalidMoney);
    },
  );

  it('rejects unsupported currency codes and arithmetic across currencies', () => {
    expectDomainError(() => Money.from({ amount: '1.00', currency: 'brl' }), FailureCode.InvalidCurrency);
    expectDomainError(
      () => brl('1.00').add(Money.from({ amount: '1.00', currency: 'USD' })),
      FailureCode.CurrencyMismatch,
    );
  });

  it('is immutable and compares sign and equality by exact minor units', () => {
    const original = brl('2.50');
    const increased = original.add(brl('0.50'));

    expect(original.toString()).toBe('2.50');
    expect(increased.toString()).toBe('3.00');
    expect(brl('-0.01').isNegative()).toBe(true);
    expect(brl('0').isZero()).toBe(true);
    expect(brl('3.00').equals(brl('3'))).toBe(true);
  });
});

describe('Wallet aggregate', () => {
  it('opens at version 1 and increments only when a debit or credit changes balance', () => {
    const wallet = Wallet.open({ id: 'wallet-1', playerId: 'player-1', initialBalance: brl('100.00'), now: instant });

    expect(wallet.version).toBe(1);
    const debit = wallet.debit(brl('80.00'), 'tx-bet', 'ledger-bet', instant);
    expect(wallet.balance.toString()).toBe('20.00');
    expect(wallet.version).toBe(2);
    expect(debit.direction).toBe(LedgerDirection.Debit);
    expect(debit.isBalanced()).toBe(true);

    const credit = wallet.credit(brl('5.00'), 'tx-win', 'ledger-win', instant);
    expect(wallet.balance.toString()).toBe('25.00');
    expect(wallet.version).toBe(3);
    expect(credit.direction).toBe(LedgerDirection.Credit);
    expect(credit.isBalanced()).toBe(true);
  });

  it('prevents negative balances, nonpositive movements and currency mismatches', () => {
    const wallet = Wallet.open({ id: 'wallet-1', playerId: 'player-1', initialBalance: brl('10.00'), now: instant });

    expectDomainError(() => wallet.debit(brl('10.01'), 'tx', 'ledger', instant), FailureCode.InsufficientFunds);
    expect(wallet.balance.toString()).toBe('10.00');
    expect(wallet.version).toBe(1);
    expectDomainError(() => wallet.credit(brl('0.00'), 'tx', 'ledger', instant), FailureCode.AmountMustBePositive);
    expectDomainError(
      () => wallet.debit(Money.from({ amount: '1.00', currency: 'USD' }), 'tx', 'ledger', instant),
      FailureCode.CurrencyMismatch,
    );
  });

  it('rejects a negative opening balance', () => {
    expectDomainError(
      () => Wallet.open({ id: 'wallet-1', playerId: 'player-1', initialBalance: brl('-0.01') }),
      FailureCode.InvalidMoney,
    );
  });
});

describe('WagerTransaction rules', () => {
  it('models BET as debit, WIN and REFUND as credit, and LOSS without a ledger entry', () => {
    expect(transaction(WagerTransactionKind.Bet).ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(transaction(WagerTransactionKind.Win).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(transaction(WagerTransactionKind.Loss).ledgerDirectionFor()).toBeUndefined();

    const refund = transaction(WagerTransactionKind.Refund, { reference: 'external-reference-bet' });
    const bet = processedReference(WagerTransactionKind.Bet);
    expectDomainError(() => refund.assertReferenceAllowed(bet), FailureCode.ReferenceMismatch);

    const matchingBet = transaction(WagerTransactionKind.Bet, {
      id: 'reference-bet',
      externalTransactionId: 'external-reference-bet',
    });
    matchingBet.markProcessed(undefined, instant);
    expect(refund.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(() => refund.assertReferenceAllowed(matchingBet)).not.toThrow();
  });

  it('requires valid references for refunds and rollbacks and reverses the original ledger direction', () => {
    expectDomainError(() => transaction(WagerTransactionKind.Refund), FailureCode.MissingReference);
    expectDomainError(() => transaction(WagerTransactionKind.Rollback), FailureCode.MissingReference);

    const rollbackBet = transaction(WagerTransactionKind.Rollback, {
      id: 'rollback-1',
      reference: 'external-reference-bet',
    });
    const bet = transaction(WagerTransactionKind.Bet, {
      id: 'reference-bet',
      externalTransactionId: 'external-reference-bet',
    });
    bet.markProcessed(undefined, instant);
    expect(rollbackBet.ledgerDirectionFor(bet)).toBe(LedgerDirection.Credit);

    const rollbackWin = transaction(WagerTransactionKind.Rollback, {
      id: 'rollback-2',
      reference: 'external-reference-win',
    });
    const win = transaction(WagerTransactionKind.Win, {
      id: 'reference-win',
      externalTransactionId: 'external-reference-win',
    });
    win.markProcessed(undefined, instant);
    expect(rollbackWin.ledgerDirectionFor(win)).toBe(LedgerDirection.Debit);
  });

  it('keeps terminal states immutable and compares the stored idempotency payload hash', () => {
    const wager = transaction(WagerTransactionKind.Bet);
    expect(wager.status).toBe(WagerTransactionStatus.Pending);
    expect(wager.matchesPayload(`hash-${WagerTransactionKind.Bet}`)).toBe(true);
    expect(wager.matchesPayload('different-hash')).toBe(false);

    wager.markProcessed(undefined, instant);
    expect(wager.isTerminal()).toBe(true);
    expectDomainError(() => wager.reject(FailureCode.InsufficientFunds), FailureCode.InvalidTransactionState);
  });

  it('rejects a WIN reference to a non-BET transaction', () => {
    const win = transaction(WagerTransactionKind.Win, { reference: 'external-reference-loss' });
    const loss = transaction(WagerTransactionKind.Loss, {
      id: 'reference-loss',
      externalTransactionId: 'external-reference-loss',
    });
    loss.markProcessed(undefined, instant);

    expectDomainError(() => win.assertReferenceAllowed(loss), FailureCode.ReferenceKindNotAllowed);
  });
});
