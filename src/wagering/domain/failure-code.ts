/** Stable machine-readable codes persisted with rejected or failed transactions. */
export enum FailureCode {
  InvalidMoney = 'INVALID_MONEY',
  InvalidLedgerEntry = 'INVALID_LEDGER_ENTRY',
  InvalidCurrency = 'INVALID_CURRENCY',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  AmountMustBePositive = 'AMOUNT_MUST_BE_POSITIVE',
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  RollbackWouldOverdraw = 'ROLLBACK_WOULD_OVERDRAW',
  MissingReference = 'MISSING_REFERENCE',
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  IdempotencyPayloadConflict = 'IDEMPOTENCY_PAYLOAD_CONFLICT',
  InvalidTransactionState = 'INVALID_TRANSACTION_STATE',
  WalletAlreadyExists = 'WALLET_ALREADY_EXISTS',
  WalletNotFound = 'WALLET_NOT_FOUND',
  InfrastructureFailure = 'INFRASTRUCTURE_FAILURE',
}

export class DomainError extends Error {
  constructor(
    public readonly code: FailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}
