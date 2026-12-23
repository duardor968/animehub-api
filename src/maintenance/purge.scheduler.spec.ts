import { ConfigService } from '@nestjs/config';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import {
  DOWNLOAD_JOB_PURGE_BATCH,
  DOWNLOAD_JOB_RETENTION_MS,
  PURGE_BATCH,
  PURGE_MAX_ROWS,
  PurgeScheduler,
  REMOTE_REQUEST_RETENTION_MS,
  SEARCH_RETENTION_MS,
} from './purge.scheduler';

/** A table holding `rows` expired rows, listed and deleted like PostgreSQL. */
function table(rows = 0, fail = false) {
  let left = rows;
  return {
    findMany: fail
      ? vi.fn().mockRejectedValue(new Error('offline'))
      : vi.fn(({ take }: { take: number }) =>
          Promise.resolve(
            Array.from({ length: Math.min(take, left) }, (_, index) => ({
              id: `${left - index}`,
            })),
          ),
        ),
    deleteMany: vi.fn(
      ({ where }: { where: { AND: [unknown, { id: { in: string[] } }] } }) => {
        const count = where.AND[1].id.in.length;
        left -= count;
        return Promise.resolve({ count });
      },
    ),
  };
}

function harness(jobs = 'true', fail = false, rows = 0) {
  const prisma = {
    snapshot: table(rows, fail),
    downloadJob: table(rows, fail),
    remoteRequest: table(rows, fail),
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
    const { prisma, scheduler } = harness('true', false, 2);
    const now = new Date('2026-12-23T12:00:00.000Z');
    const before = (ms: number) => new Date(now.getTime() - ms);
    await scheduler.purge(now);

    const expected = [
      [
        prisma.snapshot,
        {
          kind: 'CATALOG',
          key: { not: 'catalog:pass' },
          nextRefreshAt: { lt: before(SEARCH_RETENTION_MS) },
        },
        PURGE_BATCH,
      ],
      [
        prisma.downloadJob,
        { expiresAt: { lt: before(DOWNLOAD_JOB_RETENTION_MS) } },
        DOWNLOAD_JOB_PURGE_BATCH,
      ],
      [
        prisma.remoteRequest,
        {
          status: { in: ['accepted', 'cancelled', 'requires_attention'] },
          createdAt: { lt: before(REMOTE_REQUEST_RETENTION_MS) },
        },
        PURGE_BATCH,
      ],
    ] as const;
    for (const [model, where, take] of expected) {
      expect(model.findMany).toHaveBeenCalledExactlyOnceWith({
        where,
        select: { id: true },
        take,
      });
      // The delete repeats the filter: a row renewed since it was listed stays.
      expect(model.deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { AND: [where, { id: { in: ['2', '1'] } }] },
      });
    }
  });

  it('deletes a backlog larger than one batch in bounded statements', async () => {
    const { prisma, scheduler } = harness('true', false, 2 * PURGE_BATCH + 7);
    prisma.downloadJob = table(2 * DOWNLOAD_JOB_PURGE_BATCH + 7);
    expect(await scheduler.purge()).toEqual({
      snapshots: 2 * PURGE_BATCH + 7,
      downloadJobs: 2 * DOWNLOAD_JOB_PURGE_BATCH + 7,
      remoteRequests: 2 * PURGE_BATCH + 7,
    });
    const sizes = (model: ReturnType<typeof table>) =>
      model.deleteMany.mock.calls.map(
        ([{ where }]) => where.AND[1].id.in.length,
      );
    expect(sizes(prisma.snapshot)).toEqual([PURGE_BATCH, PURGE_BATCH, 7]);
    // A job cascades to an item per episode, so its statements take fewer.
    expect(DOWNLOAD_JOB_PURGE_BATCH).toBeLessThanOrEqual(25);
    expect(sizes(prisma.downloadJob)).toEqual([
      DOWNLOAD_JOB_PURGE_BATCH,
      DOWNLOAD_JOB_PURGE_BATCH,
      7,
    ]);
  });

  it('stops a run at its row cap, whatever the batch, and resumes in the next one', async () => {
    const { scheduler } = harness('true', false, PURGE_MAX_ROWS + 1);
    const capped = {
      snapshots: PURGE_MAX_ROWS,
      downloadJobs: PURGE_MAX_ROWS,
      remoteRequests: PURGE_MAX_ROWS,
    };
    expect(await scheduler.purge()).toEqual(capped);
    expect(await scheduler.purge()).toEqual({
      snapshots: 1,
      downloadJobs: 1,
      remoteRequests: 1,
    });
  });

  it('runs 5 minutes after start and then every 6 hours, also after a failure', async () => {
    const { prisma, scheduler } = harness('true', true);
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(prisma.snapshot.findMany).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(prisma.snapshot.findMany).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(prisma.snapshot.findMany).toHaveBeenCalledTimes(2);
    await scheduler.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(prisma.snapshot.findMany).toHaveBeenCalledTimes(2);
  });

  it('does not run with jobs disabled', async () => {
    const { prisma, scheduler } = harness('false');
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(prisma.snapshot.findMany).not.toHaveBeenCalled();
  });
});
