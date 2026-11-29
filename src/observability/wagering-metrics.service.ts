import { Injectable } from '@nestjs/common';

const LATENCY_BUCKETS_MS = [10, 50, 100, 250, 500, 1_000, 2_500, 5_000];

/** Process-local telemetry only; never used to enforce financial correctness. */
@Injectable()
export class WageringMetrics {
  private readonly transactionCounts = new Map<string, number>();
  private readonly latencyCounts = new Map<number, number>();
  private readonly counters = {
    duplicateRequests: 0,
    retries: 0,
    deadLetterMessages: 0,
    lockConflicts: 0,
    reconciliationMismatches: 0,
  };
  private latencySumMs = 0;
  private latencyCount = 0;
  private outboxLagSeconds = 0;

  recordTransaction(status: string): void {
    this.transactionCounts.set(status, (this.transactionCounts.get(status) ?? 0) + 1);
  }

  duplicateDetected(): void {
    this.counters.duplicateRequests += 1;
  }

  retryScheduled(): void {
    this.counters.retries += 1;
  }

  deadLetterObserved(): void {
    this.counters.deadLetterMessages += 1;
  }

  lockConflictObserved(): void {
    this.counters.lockConflicts += 1;
  }

  reconciliationMismatchObserved(): void {
    this.counters.reconciliationMismatches += 1;
  }

  recordProcessingLatency(milliseconds: number): void {
    this.latencyCount += 1;
    this.latencySumMs += milliseconds;
    for (const bucket of LATENCY_BUCKETS_MS) {
      if (milliseconds <= bucket) {
        this.latencyCounts.set(bucket, (this.latencyCounts.get(bucket) ?? 0) + 1);
        break;
      }
    }
  }

  setOutboxLag(seconds: number): void {
    this.outboxLagSeconds = Math.max(0, seconds);
  }

  renderPrometheus(): string {
    const lines: string[] = [
      '# HELP wager_transactions_total Financial operations committed by status.',
      '# TYPE wager_transactions_total counter',
    ];
    for (const [status, count] of this.transactionCounts) {
      lines.push(`wager_transactions_total{status="${status}"} ${count}`);
    }
    lines.push(
      '# HELP wager_duplicate_requests_total Idempotent replays detected.',
      '# TYPE wager_duplicate_requests_total counter',
      `wager_duplicate_requests_total ${this.counters.duplicateRequests}`,
      '# HELP wager_retries_total Queue, reference, and outbox retries scheduled.',
      '# TYPE wager_retries_total counter',
      `wager_retries_total ${this.counters.retries}`,
      '# HELP wager_dlq_messages_total Messages observed at the redrive threshold.',
      '# TYPE wager_dlq_messages_total counter',
      `wager_dlq_messages_total ${this.counters.deadLetterMessages}`,
      '# HELP wager_lock_conflicts_total Database lock or serialization conflicts.',
      '# TYPE wager_lock_conflicts_total counter',
      `wager_lock_conflicts_total ${this.counters.lockConflicts}`,
      '# HELP wallet_reconciliation_mismatches_total Wallets whose materialized balance differs from the ledger.',
      '# TYPE wallet_reconciliation_mismatches_total counter',
      `wallet_reconciliation_mismatches_total ${this.counters.reconciliationMismatches}`,
      '# HELP wager_processing_duration_ms Processing latency in milliseconds.',
      '# TYPE wager_processing_duration_ms histogram',
    );
    let cumulative = 0;
    for (const bucket of LATENCY_BUCKETS_MS) {
      cumulative += this.latencyCounts.get(bucket) ?? 0;
      lines.push(`wager_processing_duration_ms_bucket{le="${bucket}"} ${cumulative}`);
    }
    lines.push(
      `wager_processing_duration_ms_bucket{le="+Inf"} ${this.latencyCount}`,
      `wager_processing_duration_ms_sum ${this.latencySumMs}`,
      `wager_processing_duration_ms_count ${this.latencyCount}`,
      '# HELP wager_outbox_lag_seconds Age of the oldest pending outbox event.',
      '# TYPE wager_outbox_lag_seconds gauge',
      `wager_outbox_lag_seconds ${this.outboxLagSeconds}`,
    );
    return `${lines.join('\n')}\n`;
  }
}
