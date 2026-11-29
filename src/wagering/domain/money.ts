import { DomainError, FailureCode } from './failure-code.js';

export interface MoneyProps {
  amount: string;
  currency: string;
}

/** Exact, immutable monetary value represented internally as integer cents. */
export class Money {
  private constructor(
    private readonly minorUnits: bigint,
    public readonly currency: string,
  ) {}

  static from(props: MoneyProps): Money {
    const { amount, currency } = props;

    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
      throw new DomainError(FailureCode.InvalidCurrency, 'Currency must be a three-letter uppercase ISO-4217 code');
    }

    if (typeof amount !== 'string' || !/^-?(0|[1-9]\d*)(\.\d{1,2})?$/.test(amount)) {
      throw new DomainError(FailureCode.InvalidMoney, 'Amount must be a decimal string with at most two fractional digits');
    }

    const negative = amount.startsWith('-');
    const unsigned = negative ? amount.slice(1) : amount;
    const [whole, fraction = ''] = unsigned.split('.');
    const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));

    return new Money(negative ? -cents : cents, currency);
  }

  static zero(currency: string): Money {
    return Money.from({ amount: '0.00', currency });
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits + other.minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits < other.minorUnits;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

  toJSON(): MoneyProps {
    return { amount: this.toString(), currency: this.currency };
  }

  toString(): string {
    const absolute = this.minorUnits < 0n ? -this.minorUnits : this.minorUnits;
    const whole = absolute / 100n;
    const fraction = (absolute % 100n).toString().padStart(2, '0');
    return `${this.minorUnits < 0n ? '-' : ''}${whole}.${fraction}`;
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new DomainError(
        FailureCode.CurrencyMismatch,
        `Currency mismatch: ${this.currency} and ${other.currency}`,
      );
    }
  }
}
