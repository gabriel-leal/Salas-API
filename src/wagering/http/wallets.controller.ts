import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { WageringService } from '../wagering.service.js';
import { CreateWalletDto, SubmitWagerTransactionDto } from './wagering.dto.js';
import { ProviderAuthGuard } from './provider-auth.guard.js';

@Controller()
@UseGuards(ProviderAuthGuard)
export class WageringController {
  constructor(private readonly wagering: WageringService) {}

  @Post('wallets')
  createWallet(@Body() input: CreateWalletDto) {
    return this.wagering.createWallet(input);
  }

  @Get('wallets/:walletId')
  getWallet(@Param('walletId', ParseUUIDPipe) walletId: string) {
    return this.wagering.getWallet(walletId);
  }

  @Get('wallets/:walletId/ledger')
  getLedger(
    @Param('walletId', ParseUUIDPipe) walletId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.wagering.getLedger(walletId, cursor, limit);
  }

  @Post('wallets/:walletId/reconciliation')
  @HttpCode(200)
  reconcileWallet(@Param('walletId', ParseUUIDPipe) walletId: string) {
    return this.wagering.reconcileWallet(walletId);
  }

  @Post('wagering/transactions')
  async submitTransaction(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() input: SubmitWagerTransactionDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.wagering.submitTransaction(idempotencyKey, input);
    response.status(result.httpStatus);
    return result.body;
  }

  @Get('wagering/transactions/:transactionId')
  getTransaction(@Param('transactionId', ParseUUIDPipe) transactionId: string) {
    return this.wagering.getTransactionById(transactionId);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  getProviderTransaction(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ) {
    return this.wagering.getTransactionByProviderReference(providerId, externalTransactionId);
  }
}
