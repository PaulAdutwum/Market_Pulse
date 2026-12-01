import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service';
import { HealthReport, HealthService } from './health/health.service';

@ApiTags('Health')
@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly healthService: HealthService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Get welcome message' })
  getHello(): string {
    return this.appService.getHello();
  }

  /**
   * Liveness + dependency check. Returns 200 only when Postgres, Mongo and Redis
   * all answer; otherwise 503 with the per-dependency report, so Docker's
   * healthcheck (and any load balancer) can act on it.
   */
  @Get('health')
  @ApiOperation({ summary: 'Check API and dependency health' })
  async health(): Promise<HealthReport> {
    const report = await this.healthService.check();
    if (report.status !== 'ok') {
      throw new ServiceUnavailableException(report);
    }
    return report;
  }
}
