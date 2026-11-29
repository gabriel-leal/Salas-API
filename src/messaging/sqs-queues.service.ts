import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';

export const SQS_CLIENT = Symbol('SQS_CLIENT');

@Injectable()
export class SqsQueues implements OnModuleInit {
  private readonly logger = new Logger(SqsQueues.name);
  private readonly urls = new Map<string, string>();

  constructor(@Inject(SQS_CLIENT) private readonly client: SQSClient) {}

  async onModuleInit(): Promise<void> {
    if (process.env.SQS_CREATE_QUEUES !== 'true') return;

    let lastError: unknown;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        await this.createQueues();
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(1_000 * (attempt + 1), 5_000)));
      }
    }
    this.logger.error(JSON.stringify({ event: 'sqs_queue_setup_failed' }));
    throw lastError;
  }

  async queueUrl(name: string): Promise<string> {
    const cached = this.urls.get(name);
    if (cached) return cached;
    const response = await this.client.send(new GetQueueUrlCommand({ QueueName: this.physicalQueueName(name) }));
    if (!response.QueueUrl) throw new Error(`SQS queue URL not found: ${name}`);
    this.urls.set(name, response.QueueUrl);
    return response.QueueUrl;
  }

  async checkReady(): Promise<void> {
    const queueUrl = await this.queueUrl('wager-transactions.fifo');
    await this.client.send(new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['QueueArn'],
    }));
  }

  private async createQueues(): Promise<void> {
    const dlq = await this.client.send(new CreateQueueCommand({
      QueueName: this.physicalQueueName('wager-transactions-dlq.fifo'),
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        MessageRetentionPeriod: '1209600',
      },
    }));
    const dlqUrl = dlq.QueueUrl;
    if (!dlqUrl) throw new Error('SQS did not return the DLQ URL');
    const dlqAttributes = await this.client.send(new GetQueueAttributesCommand({
      QueueUrl: dlqUrl,
      AttributeNames: ['QueueArn'],
    }));
    const dlqArn = dlqAttributes.Attributes?.QueueArn;
    if (!dlqArn) throw new Error('SQS did not return the DLQ ARN');

    const transactionQueue = await this.client.send(new CreateQueueCommand({
      QueueName: this.physicalQueueName('wager-transactions.fifo'),
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        VisibilityTimeout: '30',
        ReceiveMessageWaitTimeSeconds: '20',
        RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: '5' }),
      },
    }));
    const eventsQueue = await this.client.send(new CreateQueueCommand({
      QueueName: this.physicalQueueName('wager-events.fifo'),
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        VisibilityTimeout: '30',
        ReceiveMessageWaitTimeSeconds: '20',
      },
    }));

    if (transactionQueue.QueueUrl) this.urls.set('wager-transactions.fifo', transactionQueue.QueueUrl);
    if (eventsQueue.QueueUrl) this.urls.set('wager-events.fifo', eventsQueue.QueueUrl);
    this.logger.log(JSON.stringify({ event: 'sqs_queues_ready' }));
  }

  private physicalQueueName(name: string): string {
    const prefix = process.env.SQS_QUEUE_PREFIX?.trim();
    return prefix ? `${prefix}-${name}` : name;
  }
}
