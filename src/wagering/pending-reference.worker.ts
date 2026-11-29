import { Cron } from '@nestjs/schedule';
import { Injectable, Logger } from '@nestjs/common';
import { WageringService } from './wagering.service.js';

@Injectable()
export class PendingReferenceWorker {
  private readonly logger = new Logger(PendingReferenceWorker.name);
  private running = false;

  constructor(private readonly wagering: WageringService) {}

  @Cron('*/5 * * * * *')
  async reprocessDue(): Promise<void> {
    if (process.env.REFERENCE_WORKER_ENABLED === 'false' || this.running) return;
    this.running = true;
    try {
      await this.wagering.reprocessPendingReferences(50);
    } catch {
      this.logger.error(JSON.stringify({ event: 'pending_reference_worker_cycle_failed' }));
    } finally {
      this.running = false;
    }
  }
}
