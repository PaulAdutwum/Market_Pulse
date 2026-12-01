import { HealthService, probe } from './health.service';

describe('probe', () => {
  it('reports up when the check resolves', async () => {
    await expect(probe(() => Promise.resolve('PONG'))).resolves.toMatchObject({
      status: 'up',
    });
  });

  it('reports down with the error message when the check rejects', async () => {
    const result = await probe(() => Promise.reject(new Error('ECONNREFUSED')));
    expect(result).toMatchObject({ status: 'down', error: 'ECONNREFUSED' });
  });

  it('reports down when the check exceeds its time budget', async () => {
    const hang = () => new Promise(() => undefined);
    const result = await probe(hang, 20);
    expect(result).toMatchObject({
      status: 'down',
      error: 'timed out after 20ms',
    });
  });
});

describe('HealthService.check', () => {
  const build = (opts: { pg?: boolean; mongo?: boolean; redis?: boolean }) => {
    const prisma = {
      $queryRaw: jest.fn(() =>
        opts.pg === false
          ? Promise.reject(new Error('pg down'))
          : Promise.resolve(1),
      ),
    };
    const redis = {
      ping: jest.fn(() =>
        opts.redis === false
          ? Promise.reject(new Error('redis down'))
          : Promise.resolve('PONG'),
      ),
    };
    const mongo = {
      db:
        opts.mongo === false
          ? undefined
          : { admin: () => ({ ping: () => Promise.resolve({ ok: 1 }) }) },
    };
    return new HealthService(prisma as never, redis as never, mongo as never);
  };

  it('is ok when all dependencies answer', async () => {
    const report = await build({}).check();
    expect(report.status).toBe('ok');
    expect(Object.values(report.dependencies).map((d) => d.status)).toEqual([
      'up',
      'up',
      'up',
    ]);
  });

  it('is degraded and names the failing dependency', async () => {
    const report = await build({ mongo: false }).check();
    expect(report.status).toBe('degraded');
    expect(report.dependencies.mongo).toMatchObject({
      status: 'down',
      error: 'not connected',
    });
    expect(report.dependencies.postgres.status).toBe('up');
  });
});
