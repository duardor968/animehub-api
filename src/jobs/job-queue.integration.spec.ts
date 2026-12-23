import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { JobQueue } from './job-queue';

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `jobs_test_${randomUUID().replaceAll('-', '')}`;

describe.skipIf(!testUrl)('job queue PostgreSQL integration', () => {
  let admin: Pool;
  let queue: JobQueue;

  beforeAll(() => {
    // ConfigService reads the environment first; CI runs with jobs off.
    vi.stubEnv('JOBS_ENABLED', 'true');
    admin = new Pool({ connectionString: testUrl });
    const url = new URL(testUrl!);
    url.searchParams.set('schema', schema);
    queue = new JobQueue(new ConfigService({ DATABASE_URL: url.toString() }));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await queue?.onModuleDestroy();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it('starts a job of a notify queue at once despite a slow poll', async () => {
    const boss = (await queue.open('notify-test', 'standard', {
      notify: true,
    }))!;
    let resolve!: (at: number) => void;
    const started = new Promise<number>((done) => (resolve = done));
    await boss.work(
      'notify-test',
      { pollingIntervalSeconds: 10, notifyPollingIntervalSeconds: 30 },
      () => {
        resolve(Date.now());
        return Promise.resolve();
      },
    );
    // Let the worker's first (empty) fetch pass, so only NOTIFY can wake it.
    await new Promise((done) => setTimeout(done, 1_500));
    const sent = Date.now();
    await boss.send('notify-test', {});
    expect((await started) - sent).toBeLessThan(2_000);
  }, 20_000);
});
