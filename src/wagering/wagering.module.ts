import { Module } from '@nestjs/common';
import { WageringController } from './http/wallets.controller.js';
import { WageringService } from './wagering.service.js';
import { SqsModule } from '../messaging/sqs.module.js';
import { WagerTransactionConsumer } from '../messaging/wager-transaction.consumer.js';
import { OutboxPublisher } from '../messaging/outbox.publisher.js';
import { PendingReferenceWorker } from './pending-reference.worker.js';
import { ProviderAuthGuard } from './http/provider-auth.guard.js';
import { MetricsModule } from '../observability/metrics.module.js';

@Module({
  imports: [SqsModule, MetricsModule],
  controllers: [WageringController],
  providers: [
    WageringService,
    WagerTransactionConsumer,
    OutboxPublisher,
    PendingReferenceWorker,
    ProviderAuthGuard,
  ],
})
export class WageringModule {}
