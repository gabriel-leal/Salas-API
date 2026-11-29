import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
  type Message,
} from '@aws-sdk/client-sqs';
import { plainToInstance } from 'class-transformer';
import {
  BeforeApplicationShutdown,
  ConflictException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { validate } from 'class-validator';
import { SQS_CLIENT, SqsQueues } from './sqs-queues.service.js';
import { QueueWagerTransactionDto } from '../wagering/http/wagering.dto.js';
import { WageringService } from '../wagering/wagering.service.js';
import { WageringMetrics } from '../observability/wagering-metrics.service.js';

const CONSUMER_NAME = 'wager-transaction-consumer';
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

@Injectable()
export class WagerTransactionConsumer implements BeforeApplicationShutdown {
  private readonly logger = new Logger(WagerTransactionConsumer.name);
  private stopping = false;
  private loop?: Promise<void>;

  constructor(
    @Inject(SQS_CLIENT) private readonly client: SQSClient,
    private readonly queues: SqsQueues,
    private readonly wagering: WageringService,
    private readonly metrics: WageringMetrics,
  ) {}

  onModuleInit(): void {
    if (process.env.SQS_CONSUMER_ENABLED === 'true') {
      this.loop = this.consumeForever();
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await this.loop;
  }

  private async consumeForever(): Promise<void> {
    while (!this.stopping) {
      try {
        const queueUrl = await this.queues.queueUrl('wager-transactions.fifo');
        const response = await this.client.send(new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 20,
          VisibilityTimeout: this.visibilityTimeoutSeconds(),
          MessageSystemAttributeNames: ['MessageGroupId', 'ApproximateReceiveCount'],
        }));
        const messages = response.Messages ?? [];
        if (this.stopping) {
          await Promise.all(messages.map((message) => this.returnVisibility(queueUrl, message)));
          break;
        }
        await this.processBatch(queueUrl, messages);
      } catch {
        if (this.stopping) break;
        this.logger.error(JSON.stringify({ event: 'sqs_receive_failed' }));
        await sleep(2_000);
      }
    }
  }

  private async processBatch(queueUrl: string, messages: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const groupId = message.Attributes?.MessageGroupId ?? message.MessageId ?? 'unknown';
      const group = groups.get(groupId) ?? [];
      group.push(message);
      groups.set(groupId, group);
    }

    await Promise.all([...groups.entries()].map(async ([, group]) => {
      for (const message of group) {
        if (this.stopping) {
          await this.returnVisibility(queueUrl, message);
          break;
        }
        const acknowledged = await this.processMessage(queueUrl, message);
        if (!acknowledged) break;
      }
    }));
  }

  private async processMessage(queueUrl: string, message: Message): Promise<boolean> {
    if (!message.Body || !message.ReceiptHandle) return false;
    let applicationMessageId: string | undefined;

    try {
      const envelope: unknown = JSON.parse(message.Body);
      if (!this.isRecord(envelope) || envelope.type !== 'WagerTransactionRequested') {
        throw new Error('Unsupported SQS message envelope');
      }
      if (typeof envelope.messageId !== 'string' || envelope.messageId.length === 0) {
        throw new Error('Message messageId is required');
      }
      applicationMessageId = envelope.messageId;

      const data = plainToInstance(QueueWagerTransactionDto, envelope.data);
      const errors = await validate(data, { whitelist: true, forbidNonWhitelisted: true });
      if (errors.length > 0) throw new Error('Invalid wager transaction message');

      const result = await this.wagering.submitTransaction(data.idempotencyKey, data, {
        consumerName: CONSUMER_NAME,
        messageId: applicationMessageId,
      });
      await this.pauseBeforeAckForTest(applicationMessageId);
      await this.client.send(new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: message.ReceiptHandle,
      }));
      this.logger.log(JSON.stringify({
        event: 'wager_message_acknowledged',
        messageId: applicationMessageId,
        transactionId: typeof result.body.transactionId === 'string' ? result.body.transactionId : '',
        providerId: data.providerId,
        walletId: data.walletId,
      }));
      return true;
    } catch (error) {
      if (error instanceof ConflictException) {
        try {
          await this.client.send(new DeleteMessageCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
          }));
          this.logger.warn(JSON.stringify({
            event: 'wager_message_terminal_conflict',
            messageId: applicationMessageId ?? message.MessageId,
          }));
          return true;
        } catch {
          await this.returnVisibility(queueUrl, message);
          return false;
        }
      }

      this.logger.warn(JSON.stringify({
        event: 'wager_message_retrying',
        messageId: applicationMessageId ?? message.MessageId,
        receiveCount: message.Attributes?.ApproximateReceiveCount,
      }));
      const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
      const retryDelay = Math.min(300, 2 ** Math.min(Math.max(receiveCount - 1, 0), 8));
      this.metrics.retryScheduled();
      if (receiveCount >= 5) this.metrics.deadLetterObserved();
      await this.returnVisibility(queueUrl, message, retryDelay);
      return false;
    }
  }

  private async returnVisibility(queueUrl: string, message: Message, seconds = 0): Promise<void> {
    if (!message.ReceiptHandle) return;
    try {
      await this.client.send(new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: seconds,
      }));
    } catch {
      // SQS will restore visibility after the configured timeout if this call fails.
    }
  }

  private visibilityTimeoutSeconds(): number {
    const configured = Number(process.env.SQS_VISIBILITY_TIMEOUT_SECONDS ?? '30');
    return Number.isInteger(configured) && configured >= 0 && configured <= 43_200
      ? configured
      : 30;
  }

  private async pauseBeforeAckForTest(messageId: string): Promise<void> {
    if (process.env.NODE_ENV !== 'test') return;
    const milliseconds = Number(process.env.WAGER_TEST_PAUSE_BEFORE_ACK_MS ?? '0');
    if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) return;
    this.logger.warn(JSON.stringify({ event: 'wager_test_commit_waiting_before_ack', messageId }));
    await sleep(milliseconds);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}
