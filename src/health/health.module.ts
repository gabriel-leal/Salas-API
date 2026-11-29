import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { SqsModule } from '../messaging/sqs.module.js';
import { HealthController } from './health.controller.js';

@Module({
  imports: [TerminusModule, SqsModule],
  controllers: [HealthController],
})
export class HealthModule {}
