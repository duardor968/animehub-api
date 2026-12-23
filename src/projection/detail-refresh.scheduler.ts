import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrismaService } from '../prisma/prisma.service';
import {
  AnimeDetailFlight,
  DUE_PREMIERE_COOLDOWN_MS,
  DUE_PREMIERE_WINDOW_MS,
  OVERDUE_PREMIERE_COOLDOWN_MS,
} from '../source/anime-detail-flight';

const INTERVAL_MS = 5 * 60_000;
const BUDGET_MS = 2 * 60_000;
const BATCH_SIZE = 20;
/** Pause after every source request: one at a time, never back to back. */
const SOURCE_GAP_MS = 1_000;
const DAY_MS = 86_400_000;
export const DETAIL_REFRESH_STARTUP_DELAY_MS = 20_000;

/**
 * Keeps the detail (status, genres, dates, score, votes, episodes and
 * relations) of every available anime: the never fetched first, then those
 * due at their status's cadence and due premieres. Airing series are renewed
 * once a day here; Home and Schedule trigger immediate event-driven refreshes
 * whenever a new episode publishes.
 */
@Injectable()
export class DetailRefreshScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DetailRefreshScheduler.name);
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private active?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly detailFlight: AnimeDetailFlight,
  ) {}

  onModuleInit() {
    if (this.config.get<string>('JOBS_ENABLED', 'true') === 'false') return;
    this.timer = setTimeout(() => {
      void this.run();
    }, DETAIL_REFRESH_STARTUP_DELAY_MS);
    this.timer.unref?.();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
    await this.active;
  }

  refreshDue() {
    this.active = this.refresh().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async refresh() {
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), BUDGET_MS);
    const processed = new Set<string>();
    try {
      for (;;) {
        const now = new Date();
        const before = (ms: number) => new Date(now.getTime() - ms);
        // Anime waiting out a failure (shared with every other caller).
        const excluded = [
          ...new Set([...this.detailFlight.coolingDown(), ...processed]),
        ];
        const candidates = await this.prisma.anime.findMany({
          where: {
            slug: { notIn: excluded },
            availability: 'AVAILABLE',
            OR: [
              { detailFetchedAt: null },
              { status: { not: 'AIRING' }, nextRefreshAt: { lte: now } },
              // As premiereRefreshDue: just past its date, then overdue.
              {
                status: { in: ['UPCOMING', 'PAUSED'] },
                nextEpisodeAt: { gt: before(DUE_PREMIERE_WINDOW_MS), lte: now },
                detailFetchedAt: { lte: before(DUE_PREMIERE_COOLDOWN_MS) },
              },
              {
                status: { in: ['UPCOMING', 'PAUSED'] },
                nextEpisodeAt: { lte: before(DUE_PREMIERE_WINDOW_MS) },
                detailFetchedAt: { lte: before(OVERDUE_PREMIERE_COOLDOWN_MS) },
              },
              {
                status: 'AIRING',
                detailFetchedAt: { lte: before(DAY_MS) },
              },
            ],
          },
          orderBy: [
            { detailFetchedAt: { sort: 'asc', nulls: 'first' } },
            { id: 'asc' },
          ],
          take: BATCH_SIZE,
          select: { slug: true },
        });
        if (candidates.length === 0) return;
        for (const { slug } of candidates) {
          processed.add(slug);
          // The flight stores the detail, marks a 404, logs and keeps the
          // cooldown that the query above excludes.
          await this.detailFlight.get(slug, signal).catch(() => undefined);
          if (signal.aborted) return;
          await sleep(SOURCE_GAP_MS, undefined, { signal }).catch(
            () => undefined,
          );
          if (signal.aborted) return;
        }
      }
    } finally {
      clearTimeout(timeout);
      this.controller = undefined;
    }
  }

  private async run() {
    try {
      await this.refreshDue();
    } catch (error) {
      this.logger.warn(`Detail refresh unavailable: ${String(error)}`);
    }
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.run();
    }, INTERVAL_MS);
    this.timer.unref?.();
  }
}
