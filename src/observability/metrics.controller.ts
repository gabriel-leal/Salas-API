import { Controller, Get, Header } from '@nestjs/common';
import { WageringMetrics } from './wagering-metrics.service.js';

@Controller('metrics')
export class MetricsController {
  constructor(private readonly metrics: WageringMetrics) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  scrape(): string {
    return this.metrics.renderPrometheus();
  }
}
