import { DomainError, FailureCode } from './failure-code.js';
import { LedgerDirection, WalletLedgerEntry } from './ledger-entry.js';
import { Money } from './money.js';

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  now?: Date;
}

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Aggregate root: all balance changes pass through debit/credit. */
export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    private readonly _createdAt: Date,
    private _updatedAt: Date,
  ) {}

  get createdAt(): Date {
    return new Date(this._createdAt.getTime());
  }

  static open(props: OpenWalletProps): Wallet {
    if (!props.id || !props.playerId) {
      throw new DomainError(FailureCode.WalletNotFound, 'Wallet and player identifiers are required');
    }
    if (props.initialBalance.isNegative()) {
      throw new DomainError(FailureCode.InvalidMoney, 'Initial balance cannot be negative');
    }
    const now = new Date((props.now ?? new Date()).getTime());
    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      now,
      now,
    );
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      new Date(state.createdAt.getTime()),
      new Date(state.updatedAt.getTime()),
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return new Date(this._updatedAt.getTime());
  }

  debit(
    money: Money,
    transactionId: string,
    ledgerEntryId: string,
    at: Date,
    insufficientFundsCode: FailureCode = FailureCode.InsufficientFunds,
  ): WalletLedgerEntry {
    this.assertPositiveAndSameCurrency(money);
    const balanceAfter = this._balance.subtract(money);
    if (balanceAfter.isNegative()) {
      throw new DomainError(insufficientFundsCode, 'Wallet has insufficient funds');
    }

    const entry = WalletLedgerEntry.create({
      id: ledgerEntryId,
      walletId: this.id,
      transactionId,
      direction: LedgerDirection.Debit,
      money,
      balanceBefore: this._balance,
      balanceAfter,
      createdAt: at,
    });
    this.applyBalance(balanceAfter, at);
    return entry;
  }

  credit(
    money: Money,
    transactionId: string,
    ledgerEntryId: string,
    at: Date,
  ): WalletLedgerEntry {
    this.assertPositiveAndSameCurrency(money);
    const balanceAfter = this._balance.add(money);
    const entry = WalletLedgerEntry.create({
      id: ledgerEntryId,
      walletId: this.id,
      transactionId,
      direction: LedgerDirection.Credit,
      money,
      balanceBefore: this._balance,
      balanceAfter,
      createdAt: at,
    });
    this.applyBalance(balanceAfter, at);
    return entry;
  }

  private assertPositiveAndSameCurrency(money: Money): void {
    if (!money.isPositive()) {
      throw new DomainError(FailureCode.AmountMustBePositive, 'Wallet movements must be positive');
    }
    if (money.currency !== this.currency) {
      throw new DomainError(FailureCode.CurrencyMismatch, 'Wallet and movement currencies differ');
    }
  }

  private applyBalance(balance: Money, at: Date): void {
    this._balance = balance;
    this._version += 1;
    this._updatedAt = new Date(at.getTime());
  }
}
