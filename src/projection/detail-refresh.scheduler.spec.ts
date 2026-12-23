import { vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import {
  AnimeAv1NotFoundError,
  AnimeAv1Service,
} from '../source/animeav1.service';
import {
  AnimeDetailFlight,
  DUE_PREMIERE_COOLDOWN_MS,
} from '../source/anime-detail-flight';
import { ProjectionService } from './projection.service';
import {
  DETAIL_REFRESH_STARTUP_DELAY_MS,
  DetailRefreshScheduler,
} from './detail-refresh.scheduler';

// The pauses resolve at once; each is recorded.
const pause = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('node:timers/promises', () => ({ setTimeout: pause }));

function harness(batches: string[][]) {
  const findMany = vi.fn().mockResolvedValue([]);
  for (const batch of batches)
    findMany.mockResolvedValueOnce(batch.map((slug) => ({ slug })));
  const prisma = { anime: { findMany } };
  const source = {
    getAnime: vi.fn((slug: string) => Promise.resolve({ slug, relations: [] })),
  };
  const projection = {
    upsertDetail: vi.fn().mockResolvedValue({}),
    markNotFound: vi.fn().mockResolvedValue(undefined),
  };
  const flight = new AnimeDetailFlight(
    source as unknown as AnimeAv1Service,
    projection as unknown as ProjectionService,
  );
  const scheduler = new DetailRefreshScheduler(
    new ConfigService({ JOBS_ENABLED: 'false' }),
    prisma as unknown as PrismaService,
    flight,
  );
  return { prisma, source, projection, scheduler, flight };
}

describe('detail refresh over the whole catalog', () => {
  beforeEach(() => pause.mockClear());

  it('picks the never fetched first, then those due, one at a time with a pause', async () => {
    const h = harness([['new', 'other'], ['due']]);
    await h.scheduler.refreshDue();

    expect(h.source.getAnime.mock.calls.map(([slug]) => slug)).toEqual([
      'new',
      'other',
      'due',
    ]);
    expect(h.projection.upsertDetail).toHaveBeenCalledTimes(3);
    expect(pause).toHaveBeenCalledTimes(3);
    expect(pause).toHaveBeenCalledWith(1_000, undefined, expect.anything());
    expect(h.prisma.anime.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          slug: { notIn: [] },
          availability: 'AVAILABLE',
          OR: [
            { detailFetchedAt: null },
            {
              status: { not: 'AIRING' },
              nextRefreshAt: { lte: expect.any(Date) as unknown },
            },
            {
              status: { in: ['UPCOMING', 'PAUSED'] },
              nextEpisodeAt: {
                gt: expect.any(Date) as unknown,
                lte: expect.any(Date) as unknown,
              },
              detailFetchedAt: { lte: expect.any(Date) as unknown },
            },
            {
              status: { in: ['UPCOMING', 'PAUSED'] },
              nextEpisodeAt: { lte: expect.any(Date) as unknown },
              detailFetchedAt: { lte: expect.any(Date) as unknown },
            },
            {
              status: 'AIRING',
              detailFetchedAt: { lte: expect.any(Date) as unknown },
            },
          ],
        },
        orderBy: [
          { detailFetchedAt: { sort: 'asc', nulls: 'first' } },
          { id: 'asc' },
        ],
      }),
    );
  });

  it('counts a not-found answer, backs off failures and goes on with the rest', async () => {
    const h = harness([['gone', 'broken', 'fine']]);
    h.source.getAnime
      .mockRejectedValueOnce(new AnimeAv1NotFoundError('/media/gone'))
      .mockRejectedValueOnce(new Error('offline'));
    await h.scheduler.refreshDue();

    expect(h.projection.markNotFound).toHaveBeenCalledWith('gone');
    expect(h.projection.upsertDetail).toHaveBeenCalledTimes(1);
    expect(h.prisma.anime.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          slug: { notIn: ['gone', 'broken', 'fine'] },
        }) as unknown,
      }),
    );
    // On the next pass only the backed-off failures remain excluded.
    await h.scheduler.refreshDue();
    expect(h.prisma.anime.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          slug: { notIn: ['gone', 'broken'] },
        }) as unknown,
      }),
    );
  });

  it('honors disabled jobs and cancels active source work on shutdown', async () => {
    const h = harness([['new']]);
    h.scheduler.onModuleInit();
    expect(h.prisma.anime.findMany).not.toHaveBeenCalled();
    let upstream: AbortSignal | undefined;
    h.source.getAnime.mockImplementation(
      (_slug: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          upstream = signal;
          signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        }),
    );
    const pending = h.scheduler.refreshDue();
    await vi.waitFor(() => expect(h.source.getAnime).toHaveBeenCalled());
    await h.scheduler.onModuleDestroy();
    await pending;
    // The shared fetch belongs to AnimeDetailFlight, which cancels it on its
    // own shutdown.
    h.flight.onModuleDestroy();
    expect(upstream?.aborted).toBe(true);
    expect(h.projection.upsertDetail).not.toHaveBeenCalled();
  });

  it('staggers initial startup and cancels cleanly if destroyed before firing', async () => {
    vi.useFakeTimers();
    try {
      const findMany = vi.fn().mockResolvedValue([]);
      const scheduler = new DetailRefreshScheduler(
        new ConfigService({ JOBS_ENABLED: 'true' }),
        { anime: { findMany } } as unknown as PrismaService,
        new AnimeDetailFlight(
          { getAnime: vi.fn() } as unknown as AnimeAv1Service,
          {
            upsertDetail: vi.fn(),
            markNotFound: vi.fn(),
          } as unknown as ProjectionService,
        ),
      );

      scheduler.onModuleInit();
      expect(findMany).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(DETAIL_REFRESH_STARTUP_DELAY_MS - 1);
      expect(findMany).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(findMany).toHaveBeenCalledTimes(1);

      await scheduler.onModuleDestroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cools down a stuck due premiere across passes and never fetches a slug twice in one pass', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-12-23T12:00:00.000Z');
      vi.setSystemTime(start);
      const row = {
        slug: 'delayed-premiere',
        availability: 'AVAILABLE',
        status: 'UPCOMING',
        nextEpisodeAt: new Date(start.getTime() - 2 * 60 * 60_000),
        detailFetchedAt: new Date(start.getTime() - 2 * 60 * 60_000),
        nextRefreshAt: new Date(start.getTime() + 4 * 60 * 60_000),
      };
      const matches = (where: {
        slug: { notIn: string[] };
        OR: Array<{
          detailFetchedAt?: null | { lte: Date };
          status?: string | { not?: string; in?: string[] };
          nextRefreshAt?: { lte: Date };
          nextEpisodeAt?: { gt?: Date; lte: Date };
        }>;
      }) => {
        if (where.slug.notIn.includes(row.slug)) return false;
        return where.OR.some((clause) => {
          if (clause.detailFetchedAt === null) {
            return row.detailFetchedAt === null;
          }
          if (
            clause.status &&
            typeof clause.status === 'object' &&
            clause.status.not === 'AIRING' &&
            clause.nextRefreshAt
          ) {
            return (
              row.status !== 'AIRING' &&
              row.nextRefreshAt <= clause.nextRefreshAt.lte
            );
          }
          if (
            clause.status &&
            typeof clause.status === 'object' &&
            clause.status.in &&
            clause.nextEpisodeAt &&
            clause.detailFetchedAt
          ) {
            return (
              clause.status.in.includes(row.status) &&
              row.nextEpisodeAt <= clause.nextEpisodeAt.lte &&
              (!clause.nextEpisodeAt.gt ||
                row.nextEpisodeAt > clause.nextEpisodeAt.gt) &&
              row.detailFetchedAt <= clause.detailFetchedAt.lte
            );
          }
          if (clause.status === 'AIRING' && clause.detailFetchedAt) {
            return (
              row.status === 'AIRING' &&
              row.detailFetchedAt <= clause.detailFetchedAt.lte
            );
          }
          return false;
        });
      };

      const findMany = vi.fn(
        ({ where }: { where: Parameters<typeof matches>[0] }) =>
          Promise.resolve(matches(where) ? [{ slug: row.slug }] : []),
      );
      const source = {
        getAnime: vi.fn((slug: string) =>
          Promise.resolve({ slug, relations: [] }),
        ),
      };
      const projection = {
        // Source still reports the same past nextEpisodeAt and UPCOMING status.
        upsertDetail: vi.fn(() => {
          const now = new Date();
          row.detailFetchedAt = now;
          row.nextRefreshAt = new Date(now.getTime() + 6 * 60 * 60_000);
          return Promise.resolve({});
        }),
        markNotFound: vi.fn(),
      };
      const scheduler = new DetailRefreshScheduler(
        new ConfigService({ JOBS_ENABLED: 'false' }),
        { anime: { findMany } } as unknown as PrismaService,
        new AnimeDetailFlight(
          source as unknown as AnimeAv1Service,
          projection as unknown as ProjectionService,
        ),
      );

      // First pass fetches it once and exits without looping.
      await scheduler.refreshDue();
      expect(source.getAnime).toHaveBeenCalledTimes(1);

      // Consecutive passes inside the cooldown window make zero upstream calls.
      vi.advanceTimersByTime(5 * 60_000);
      await scheduler.refreshDue();
      vi.advanceTimersByTime(DUE_PREMIERE_COOLDOWN_MS - 5 * 60_000 - 1_000);
      await scheduler.refreshDue();
      expect(source.getAnime).toHaveBeenCalledTimes(1);

      // Once the cooldown elapses, the next pass checks it once again.
      vi.advanceTimersByTime(1_000);
      await scheduler.refreshDue();
      expect(source.getAnime).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
