import { Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller.js';
import { WageringMetrics } from './wagering-metrics.service.js';

@Module({
  controllers: [MetricsController],
  providers: [WageringMetrics],
  exports: [WageringMetrics],
})
export class MetricsModule {}
