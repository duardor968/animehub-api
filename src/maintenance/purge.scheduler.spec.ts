import { ConfigService } from '@nestjs/config';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import {
  DOWNLOAD_JOB_RETENTION_MS,
  PurgeScheduler,
  REMOTE_REQUEST_RETENTION_MS,
  SEARCH_RETENTION_MS,
} from './purge.scheduler';

function harness(jobs = 'true', fail = false) {
  const deleted = () =>
    fail
      ? vi.fn().mockRejectedValue(new Error('offline'))
      : vi.fn().mockResolvedValue({ count: 0 });
  const prisma = {
    snapshot: { deleteMany: deleted() },
    downloadJob: { deleteMany: deleted() },
    remoteRequest: { deleteMany: deleted() },
  };
  const scheduler = new PurgeScheduler(
    new ConfigService({ JOBS_ENABLED: jobs }),
    prisma as unknown as PrismaService,
  );
  return { prisma, scheduler };
}

describe('PurgeScheduler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('deletes by retention, never the catalog pass record or pending requests', async () => {
    const { prisma, scheduler } = harness();
    const now = new Date('2026-12-23T12:00:00.000Z');
    const before = (ms: number) => new Date(now.getTime() - ms);
    await scheduler.purge(now);

    expect(prisma.snapshot.deleteMany).toHaveBeenCalledWith({
      where: {
        kind: 'CATALOG',
        key: { not: 'catalog:pass' },
        nextRefreshAt: { lt: before(SEARCH_RETENTION_MS) },
      },
    });
    expect(prisma.downloadJob.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: before(DOWNLOAD_JOB_RETENTION_MS) } },
    });
    expect(prisma.remoteRequest.deleteMany).toHaveBeenCalledWith({
      where: {
        status: { not: 'pending' },
        createdAt: { lt: before(REMOTE_REQUEST_RETENTION_MS) },
      },
    });
  });

  it('runs 5 minutes after start and then every 6 hours, also after a failure', async () => {
    const { prisma, scheduler } = harness('true', true);
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(prisma.snapshot.deleteMany).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(prisma.snapshot.deleteMany).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(prisma.snapshot.deleteMany).toHaveBeenCalledTimes(2);
    await scheduler.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(prisma.snapshot.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('does not run with jobs disabled', async () => {
    const { prisma, scheduler } = harness('false');
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(prisma.snapshot.deleteMany).not.toHaveBeenCalled();
  });
});
