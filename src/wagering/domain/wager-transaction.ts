import { DomainError, FailureCode } from './failure-code.js';
import { LedgerDirection } from './ledger-entry.js';
import { Money } from './money.js';

export enum WagerTransactionKind {
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  Pending = 'PENDING',
  PendingReference = 'PENDING_REFERENCE',
  Processed = 'PROCESSED',
  Rejected = 'REJECTED',
  Failed = 'FAILED',
}

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: Exclude<WagerTransactionKind, WagerTransactionKind.Opening>;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt?: Date;
}

export interface CreateOpeningTransactionProps {
  id: string;
  walletId: string;
  playerId: string;
  money: Money;
  createdAt?: Date;
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
}

/** Domain record for one provider operation and its explicit state transitions. */
export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    private readonly _createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
  ) {}

  get createdAt(): Date {
    return new Date(this._createdAt.getTime());
  }

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (!props.id || !props.providerId || !props.externalTransactionId || !props.idempotencyKey) {
      throw new DomainError(FailureCode.InvalidTransactionState, 'Transaction identifiers are required');
    }
    if (!props.payloadHash || !props.walletId || !props.playerId || !props.roundId || !props.gameId) {
      throw new DomainError(FailureCode.InvalidTransactionState, 'Transaction business fields are required');
    }
    if (!props.money.isPositive()) {
      throw new DomainError(FailureCode.AmountMustBePositive, 'Wager transaction amount must be positive');
    }
    this.assertReferenceRequirement(props.kind, props.referenceExternalTransactionId);

    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      new Date((props.createdAt ?? new Date()).getTime()),
      WagerTransactionStatus.Pending,
    );
  }

  /** Creates the internal opening record already applied during wallet creation. */
  static createOpening(props: CreateOpeningTransactionProps): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new DomainError(FailureCode.AmountMustBePositive, 'Opening transaction amount must be positive');
    }
    const createdAt = new Date((props.createdAt ?? new Date()).getTime());
    const opening = new WagerTransaction(
      props.id,
      'internal',
      `opening:${props.walletId}`,
      `opening:${props.walletId}`,
      `opening:${props.walletId}:${props.money.toString()}:${props.money.currency}`,
      props.walletId,
      props.playerId,
      `opening:${props.walletId}`,
      'internal',
      WagerTransactionKind.Opening,
      props.money,
      undefined,
      createdAt,
      WagerTransactionStatus.Processed,
    );
    opening._processedAt = createdAt;
    return opening;
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      new Date(state.createdAt.getTime()),
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt ? new Date(state.processedAt.getTime()) : undefined,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt ? new Date(this._processedAt.getTime()) : undefined;
  }

  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.assertNotTerminal();
    if ((this.requiresReference() || this.referenceExternalTransactionId) && !referenceTransactionId) {
      throw new DomainError(FailureCode.MissingReference, 'A resolved reference transaction is required');
    }
    this._referenceTransactionId = referenceTransactionId;
    this._status = WagerTransactionStatus.Processed;
    this._processedAt = new Date(at.getTime());
  }

  markPendingReference(): void {
    this.assertStatus(WagerTransactionStatus.Pending);
    this._status = WagerTransactionStatus.PendingReference;
  }

  reject(code: FailureCode): void {
    this.assertNotTerminal();
    this._failureCode = code;
    this._status = WagerTransactionStatus.Rejected;
  }

  fail(code: FailureCode): void {
    this.assertNotTerminal();
    this._failureCode = code;
    this._status = WagerTransactionStatus.Failed;
  }

  isTerminal(): boolean {
    return [
      WagerTransactionStatus.Processed,
      WagerTransactionStatus.Rejected,
      WagerTransactionStatus.Failed,
    ].includes(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return (
      this.kind === WagerTransactionKind.Refund ||
      this.kind === WagerTransactionKind.Rollback
    );
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /** Checks the reference rules shared by all providers and transaction kinds. */
  assertReferenceAllowed(reference: WagerTransaction): void {
    if (reference.status !== WagerTransactionStatus.Processed) {
      throw new DomainError(FailureCode.ReferenceNotProcessed, 'Referenced transaction is not processed');
    }
    if (
      reference.providerId !== this.providerId ||
      reference.playerId !== this.playerId ||
      reference.walletId !== this.walletId ||
      reference.roundId !== this.roundId ||
      reference.money.currency !== this.money.currency ||
      reference.externalTransactionId !== this.referenceExternalTransactionId
    ) {
      throw new DomainError(FailureCode.ReferenceMismatch, 'Reference belongs to a different transaction scope');
    }
    if (this.kind === WagerTransactionKind.Refund) {
      if (reference.kind !== WagerTransactionKind.Bet) {
        throw new DomainError(FailureCode.ReferenceKindNotAllowed, 'REFUND must reference a BET');
      }
    } else if (this.kind === WagerTransactionKind.Rollback) {
      if (
        ![
          WagerTransactionKind.Bet,
          WagerTransactionKind.Win,
          WagerTransactionKind.Refund,
        ].includes(reference.kind)
      ) {
        throw new DomainError(FailureCode.ReferenceKindNotAllowed, 'ROLLBACK cannot reference this kind');
      }
    } else if (this.kind === WagerTransactionKind.Win && reference.kind !== WagerTransactionKind.Bet) {
      throw new DomainError(FailureCode.ReferenceKindNotAllowed, 'WIN may reference only a BET');
    }

    if (
      (this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback) &&
      !this.money.equals(reference.money)
    ) {
      throw new DomainError(FailureCode.ReferenceMismatch, 'Reversal amount must equal reference amount');
    }
  }

  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection | undefined {
    switch (this.kind) {
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Loss:
        return undefined;
      case WagerTransactionKind.Rollback:
        if (!reference) {
          throw new DomainError(FailureCode.MissingReference, 'ROLLBACK requires a resolved reference');
        }
        this.assertReferenceAllowed(reference);
        const referencedDirection = reference.ledgerDirectionFor();
        if (!referencedDirection) {
          throw new DomainError(FailureCode.ReferenceKindNotAllowed, 'Cannot reverse a transaction without a ledger entry');
        }
        return referencedDirection === LedgerDirection.Credit
          ? LedgerDirection.Debit
          : LedgerDirection.Credit;
    }
  }

  private assertNotTerminal(): void {
    if (this.isTerminal()) {
      throw new DomainError(FailureCode.InvalidTransactionState, 'Terminal transaction cannot transition');
    }
  }

  private assertStatus(expected: WagerTransactionStatus): void {
    if (this._status !== expected) {
      throw new DomainError(
        FailureCode.InvalidTransactionState,
        `Expected ${expected}, received ${this._status}`,
      );
    }
  }

  private static assertReferenceRequirement(
    kind: WagerTransactionKind,
    referenceExternalTransactionId: string | undefined,
  ): void {
    const required =
      kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
    if (required && !referenceExternalTransactionId) {
      throw new DomainError(FailureCode.MissingReference, `${kind} requires a reference`);
    }
    if (!required && referenceExternalTransactionId && kind !== WagerTransactionKind.Win) {
      throw new DomainError(FailureCode.ReferenceKindNotAllowed, `${kind} cannot carry a reference`);
    }
  }
}
