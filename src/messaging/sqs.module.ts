import { Module } from '@nestjs/common';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SQS_CLIENT, SqsQueues } from './sqs-queues.service.js';

@Module({
  providers: [
    {
      provide: SQS_CLIENT,
      useFactory: () => {
        const endpoint = process.env.SQS_ENDPOINT;
        const credentials = endpoint
          ? {
              accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
              secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
            }
          : process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
            ? {
                accessKeyId: process.env.AWS_ACCESS_KEY_ID,
                secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
              }
            : undefined;
        return new SQSClient({
          region: process.env.AWS_REGION ?? 'us-east-1',
          ...(endpoint ? { endpoint } : {}),
          ...(credentials ? { credentials } : {}),
          maxAttempts: 3,
        });
      },
    },
    SqsQueues,
  ],
  exports: [SQS_CLIENT, SqsQueues],
})
export class SqsModule {}
