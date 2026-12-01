import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { HealthReport, HealthService } from './health/health.service';

const up = { status: 'up' as const, latencyMs: 1 };
const report = (
  overrides: Partial<HealthReport['dependencies']> = {},
): HealthReport => {
  const dependencies = { postgres: up, mongo: up, redis: up, ...overrides };
  const ok = Object.values(dependencies).every((d) => d.status === 'up');
  return {
    status: ok ? 'ok' : 'degraded',
    timestamp: 't',
    version: 'v',
    dependencies,
  };
};

describe('AppController', () => {
  let controller: AppController;
  const healthService = { check: jest.fn<Promise<HealthReport>, []>() };

  beforeEach(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        { provide: HealthService, useValue: healthService },
      ],
    }).compile();
    controller = moduleRef.get(AppController);
  });

  it('returns the service name at /', () => {
    expect(controller.getHello()).toBe('Market Pulse API');
  });

  it('returns the report when every dependency is up', async () => {
    healthService.check.mockResolvedValue(report());
    await expect(controller.health()).resolves.toMatchObject({ status: 'ok' });
  });

  it('throws 503 with the report when any dependency is down', async () => {
    healthService.check.mockResolvedValue(
      report({
        redis: { status: 'down', latencyMs: 3, error: 'ECONNREFUSED' },
      }),
    );
    const err = await controller.health().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getStatus()).toBe(503);
    expect((err as ServiceUnavailableException).getResponse()).toMatchObject({
      status: 'degraded',
      dependencies: { redis: { status: 'down' } },
    });
  });
});
