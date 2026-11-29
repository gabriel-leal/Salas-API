import { DomainError, FailureCode } from './failure-code.js';
import { Money } from './money.js';

export enum LedgerDirection {
  Debit = 'DEBIT',
  Credit = 'CREDIT',
}

export interface CreateLedgerEntryProps {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt?: Date;
}

export interface LedgerEntryState extends CreateLedgerEntryProps {
  createdAt: Date;
}

/** An immutable audit record. It can be rehydrated, but never changed. */
export class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    private readonly _createdAt: Date,
  ) {}

  get createdAt(): Date {
    return new Date(this._createdAt.getTime());
  }

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    this.assertValid(props);
    const entry = new WalletLedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      props.direction,
      props.money,
      props.balanceBefore,
      props.balanceAfter,
      new Date((props.createdAt ?? new Date()).getTime()),
    );

    if (!entry.isBalanced()) {
      throw new DomainError(FailureCode.InvalidLedgerEntry, 'Ledger entry does not balance');
    }
    return entry;
  }

  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      new Date(state.createdAt.getTime()),
    );
  }

  isBalanced(): boolean {
    if (
      this.money.currency !== this.balanceBefore.currency ||
      this.money.currency !== this.balanceAfter.currency ||
      !this.money.isPositive()
    ) {
      return false;
    }

    const expected =
      this.direction === LedgerDirection.Credit
        ? this.balanceBefore.add(this.money)
        : this.balanceBefore.subtract(this.money);
    return expected.equals(this.balanceAfter);
  }

  private static assertValid(props: CreateLedgerEntryProps): void {
    if (!props.id || !props.walletId || !props.transactionId) {
      throw new DomainError(FailureCode.InvalidLedgerEntry, 'Ledger identifiers are required');
    }
    if (!Object.values(LedgerDirection).includes(props.direction)) {
      throw new DomainError(FailureCode.InvalidLedgerEntry, 'Unknown ledger direction');
    }
  }
}
