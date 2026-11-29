import {
  Equals,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { WagerTransactionKind } from '../domain/wager-transaction.js';

export class MoneyDto {
  @IsString()
  @Matches(/^(0|[1-9]\d*)\.\d{2}$/)
  amount!: string;

  @IsString()
  @Equals('BRL')
  currency!: string;
}

export class CreateWalletDto {
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  playerId!: string;

  @ValidateNested()
  @Type(() => MoneyDto)
  initialBalance!: MoneyDto;
}

export class SubmitWagerTransactionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  providerId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  externalTransactionId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  playerId!: string;

  @IsString()
  @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  walletId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  roundId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  gameId!: string;

  @IsIn([
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Loss,
    WagerTransactionKind.Refund,
    WagerTransactionKind.Rollback,
  ])
  kind!: WagerTransactionKind;

  @ValidateNested()
  @Type(() => MoneyDto)
  money!: MoneyDto;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  referenceExternalTransactionId?: string;
}

export class QueueWagerTransactionDto extends SubmitWagerTransactionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  idempotencyKey!: string;
}
