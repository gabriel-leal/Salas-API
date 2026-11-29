import {
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Cron } from '@nestjs/schedule';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { OutboxMessage } from '../wagering/domain/outbox-message.js';
import type { OutboxMessageState } from '../wagering/domain/outbox-message.js';
import { SQS_CLIENT, SqsQueues } from './sqs-queues.service.js';
import { WageringMetrics } from '../observability/wagering-metrics.service.js';

type DbRow = Record<string, unknown>;
const rowsOf = (value: unknown): DbRow[] => {
  if (!Array.isArray(value)) return [];
  if (value.length === 2 && Array.isArray(value[0]) && typeof value[1] === 'number') {
    return value[0] as DbRow[];
  }
  return value as DbRow[];
};
const asString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value) ?? '';
};

@Injectable()
export class OutboxPublisher {
  private readonly logger = new Logger(OutboxPublisher.name);
  private running = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly queues: SqsQueues,
    @Inject(SQS_CLIENT) private readonly client: SQSClient,
    private readonly metrics: WageringMetrics,
  ) {}

  @Cron('*/2 * * * * *')
  async publishDue(): Promise<void> {
    if (process.env.OUTBOX_PUBLISHER_ENABLED !== 'true' || this.running) return;
    this.running = true;
    const publishedEvents: Array<{ eventId: string; eventType: string; aggregateId: string }> = [];
    const retryEvents: Array<{ eventId: string; eventType: string; attempts: number }> = [];
    try {
      const queueUrl = await this.queues.queueUrl('wager-events.fifo');
      await this.dataSource.transaction(async (manager) => {
        const rows = rowsOf(await manager.query(
          `SELECT o.id, o.aggregate_id, o.event_type, o.payload::text AS payload, o.occurred_at,
                  o.attempts, o.next_attempt_at, o.published_at
           FROM outbox_messages o
           WHERE o.published_at IS NULL
             AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= now())
             AND NOT EXISTS (
               SELECT 1 FROM outbox_messages earlier
               WHERE earlier.aggregate_id = o.aggregate_id
                 AND earlier.published_at IS NULL
                 AND (earlier.occurred_at, earlier.id) < (o.occurred_at, o.id)
             )
           ORDER BY o.occurred_at, o.id
           LIMIT 10
           FOR UPDATE OF o SKIP LOCKED`,
        ));

        for (const row of rows) {
          const outboxMessage = OutboxMessage.rehydrate(this.mapState(row));
          try {
            await this.client.send(new SendMessageCommand({
              QueueUrl: queueUrl,
              MessageBody: JSON.stringify(outboxMessage.payload),
              MessageGroupId: outboxMessage.aggregateId,
              MessageDeduplicationId: outboxMessage.id,
            }));
            outboxMessage.markPublished(new Date());
            await this.markPublished(manager, outboxMessage);
            publishedEvents.push({
              eventId: outboxMessage.id,
              eventType: outboxMessage.eventType,
              aggregateId: outboxMessage.aggregateId,
            });
          } catch {
            outboxMessage.scheduleRetry(new Date());
            await this.scheduleRetry(manager, outboxMessage);
            retryEvents.push({
              eventId: outboxMessage.id,
              eventType: outboxMessage.eventType,
              attempts: outboxMessage.attempts,
            });
          }
        }
      });
      for (const event of publishedEvents) {
        this.logger.log(JSON.stringify({ event: 'outbox_event_published', ...event }));
      }
      for (const event of retryEvents) {
        this.metrics.retryScheduled();
        this.logger.warn(JSON.stringify({ event: 'outbox_publish_retry_scheduled', ...event }));
      }
      const lagRows = rowsOf(await this.dataSource.query(
        `SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM now() - MIN(occurred_at)), 0), 0)::text AS lag
         FROM outbox_messages WHERE published_at IS NULL`,
      ));
      this.metrics.setOutboxLag(Number(lagRows[0]?.lag ?? 0));
    } catch {
      this.logger.error(JSON.stringify({ event: 'outbox_publisher_cycle_failed' }));
    } finally {
      this.running = false;
    }
  }

  private mapState(row: DbRow): OutboxMessageState {
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) as Record<string, unknown> : row.payload as Record<string, unknown>;
    return {
      id: String(row.id),
      aggregateId: String(row.aggregate_id),
      eventType: String(row.event_type),
      payload,
      occurredAt: row.occurred_at instanceof Date ? row.occurred_at : new Date(String(row.occurred_at)),
      attempts: Number(row.attempts),
      nextAttemptAt: row.next_attempt_at
        ? row.next_attempt_at instanceof Date ? row.next_attempt_at : new Date(asString(row.next_attempt_at))
        : undefined,
      publishedAt: row.published_at
        ? row.published_at instanceof Date ? row.published_at : new Date(asString(row.published_at))
        : undefined,
    };
  }

  private async markPublished(manager: EntityManager, message: OutboxMessage): Promise<void> {
    await manager.query(
      `UPDATE outbox_messages SET published_at = $2, next_attempt_at = NULL WHERE id = $1`,
      [message.id, message.publishedAt],
    );
  }

  private async scheduleRetry(manager: EntityManager, message: OutboxMessage): Promise<void> {
    await manager.query(
      `UPDATE outbox_messages SET attempts = $2, next_attempt_at = $3 WHERE id = $1`,
      [message.id, message.attempts, message.nextAttemptAt],
    );
  }
}
