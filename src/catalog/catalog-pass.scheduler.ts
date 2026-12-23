import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Prisma } from '../generated/prisma/client';
import { SnapshotKind } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { bySlug, ProjectionService } from '../projection/projection.service';
import { isCatalogCapped } from '../source/animeav1.constants';
import { AnimeDetailFlight } from '../source/anime-detail-flight';
import { AnimeAv1Service } from '../source/animeav1.service';
import type {
  SourceAnimeSummary,
  SourceCategory,
} from '../source/source.types';
import { CATALOG_PASS_KEY, isDegenerateCatalogPage } from './catalog.service';

const LEASE_KEY = 'catalog-pass';
/** A pass takes about 8 minutes (245 pages in 2026); this is its deadline. */
const LEASE_MS = 30 * 60_000;
const PASS_INTERVAL_MS = 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
const CHECK_INTERVAL_MS = 10 * 60_000;
/** Pause after every source request: one at a time, never back to back. */
export const SOURCE_GAP_MS = 1_000;
export const CATALOG_PASS_STARTUP_DELAY_MS = 25_000;

/**
 * The year ranges that together list the whole source catalog, each under
 * its 1000-record cap. Its year filter starts at 1990: the older anime fit
 * in one range (134 in October 2026).
 */
export function yearRanges(lastYear: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [[1900, 1989]];
  for (let year = 1990; year <= lastYear; year++) ranges.push([year, year]);
  return ranges;
}

/** What a listed anime is compared with before it is written. */
const listedSelect = {
  sourceId: true,
  slug: true,
  title: true,
  synopsis: true,
  posterUrl: true,
  backdropUrl: true,
  sourceUrl: true,
  status: true,
  availability: true,
  notFoundCount: true,
  mature: true,
  startDate: true,
  category: { select: { slug: true } },
  genres: { select: { genre: { select: { slug: true } } } },
} satisfies Prisma.AnimeSelect;
type ListedAnime = Prisma.AnimeGetPayload<{ select: typeof listedSelect }>;

/**
 * Whether ProjectionService.upsertAnime would change this stored anime. Its
 * lastSeenAt is left out: nothing reads it, and rewriting every anime each
 * day only to move it is most of the pass's writes.
 */
export function listingChanged(
  summary: SourceAnimeSummary,
  stored: ListedAnime | undefined,
) {
  if (!stored) return true;
  const genres = new Set(stored.genres.map(({ genre }) => genre.slug));
  const listedGenres = new Set(summary.genres.map(({ slug }) => slug));
  return (
    stored.slug !== summary.slug ||
    stored.title !== summary.title ||
    stored.posterUrl !== summary.posterUrl ||
    stored.backdropUrl !== summary.backdropUrl ||
    stored.sourceUrl !== `https://animeav1.com/media/${summary.slug}` ||
    stored.availability !== 'AVAILABLE' ||
    stored.notFoundCount !== 0 ||
    // A summary missing a field keeps the stored value.
    (summary.synopsis !== null && summary.synopsis !== stored.synopsis) ||
    (summary.mature !== null && summary.mature !== stored.mature) ||
    (summary.status !== 'UNKNOWN' && summary.status !== stored.status) ||
    (summary.category !== null &&
      summary.category.slug !== stored.category?.slug) ||
    (summary.startDate !== null &&
      summary.startDate.getTime() !== stored.startDate?.getTime()) ||
    (listedGenres.size > 0 &&
      (listedGenres.size !== genres.size ||
        [...listedGenres].some((slug) => !genres.has(slug))))
  );
}

/** The categories or genres not stored as listed. */
function changedTaxonomy(
  listed: SourceCategory[],
  stored: Array<{ sourceId: string; name: string; slug: string }>,
) {
  const bySlug = new Map(stored.map((entry) => [entry.slug, entry]));
  return listed.filter(
    ({ id, name, slug }) =>
      bySlug.get(slug)?.sourceId !== id || bySlug.get(slug)?.name !== name,
  );
}

/**
 * Once a day, walks the source catalog year by year, stores every listed
 * anime (new ones get their detail from DetailRefreshScheduler; unchanged
 * ones are not rewritten) and, only
 * when it saw the whole catalog, asks the source about the stored anime it
 * no longer lists. A lease keeps it to one process.
 */
@Injectable()
export class CatalogPassScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CatalogPassScheduler.name);
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private active?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly source: AnimeAv1Service,
    private readonly projection: ProjectionService,
    private readonly detailFlight: AnimeDetailFlight,
  ) {}

  onModuleInit() {
    if (this.config.get<string>('JOBS_ENABLED', 'true') === 'false') return;
    this.timer = setTimeout(() => {
      void this.run();
    }, CATALOG_PASS_STARTUP_DELAY_MS);
    this.timer.unref?.();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
    await this.active;
  }

  /** Runs the pass when it is due and no other process holds it. */
  runDue() {
    this.active = this.leased().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async leased() {
    const token = await this.acquire();
    if (!token) return;
    const controller = new AbortController();
    this.controller = controller;
    const deadline = setTimeout(() => controller.abort(), LEASE_MS);
    let complete = false;
    try {
      complete = await this.pass(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted)
        this.logger.warn(`Catalog pass failed: ${String(error)}`);
    } finally {
      clearTimeout(deadline);
      this.controller = undefined;
      await this.release(token, complete);
    }
  }

  private async pass(signal: AbortSignal) {
    const started = Date.now();
    const seen = new Set<string>();
    let requests = 0;
    let complete = true;
    let taxonomyStored = false;
    const ranges = yearRanges(new Date().getUTCFullYear() + 1);
    for (const [minYear, maxYear] of ranges) {
      for (let page = 1, pages = 1; page <= pages; page++) {
        // Newest first: an anime added meanwhile pushes the rest down a
        // place, which repeats one on the next page instead of skipping one.
        const params = new URLSearchParams({
          maxYear: String(maxYear),
          minYear: String(minYear),
          order: 'latest_added',
          page: String(page),
        });
        requests++;
        const result = await this.source
          .getCatalog(params, signal)
          .catch((error: unknown) => {
            signal.throwIfAborted();
            this.logger.warn(
              `Catalog pass page ${minYear}-${maxYear}/${page} failed: ${String(error)}`,
            );
            return null;
          });
        await sleep(SOURCE_GAP_MS, undefined, { signal });
        if (
          !result ||
          isDegenerateCatalogPage(
            result.results.length,
            result.totalRecords,
            result.totalPages,
            page,
          ) ||
          // A capped range lists only part of its anime.
          isCatalogCapped(result.totalRecords)
        ) {
          complete = false;
          break;
        }
        pages = result.totalPages;
        if (!taxonomyStored) {
          const [categories, genres] = await Promise.all([
            this.prisma.category.findMany(),
            this.prisma.genre.findMany(),
          ]);
          for (const category of changedTaxonomy(result.categories, categories))
            await this.prisma.category.upsert(bySlug(category));
          for (const genre of changedTaxonomy(result.genres, genres))
            await this.prisma.genre.upsert(bySlug(genre));
          taxonomyStored = true;
        }
        const stored = new Map(
          (
            await this.prisma.anime.findMany({
              where: {
                sourceId: { in: result.results.map((entry) => entry.id) },
              },
              select: listedSelect,
            })
          ).map((anime) => [anime.sourceId, anime]),
        );
        for (const entry of result.results) {
          if (listingChanged(entry, stored.get(entry.id)))
            await this.projection.upsertAnime(entry);
          seen.add(entry.id);
        }
      }
    }
    let unlisted = 0;
    if (complete) {
      // Stored anime the whole listing no longer shows: the source decides
      // (two not-found answers make one unavailable).
      const missing = await this.prisma.anime.findMany({
        where: { availability: 'AVAILABLE', sourceId: { notIn: [...seen] } },
        select: { slug: true },
      });
      unlisted = missing.length;
      for (const { slug } of missing) {
        // A recent failure is the answer until its cooldown ends.
        if (this.detailFlight.isCoolingDown(slug)) continue;
        requests++;
        // The flight stores the detail, marks a 404 (two make it
        // unavailable), logs a failure and keeps its cooldown.
        await this.detailFlight
          .get(slug, signal)
          .catch(() => signal.throwIfAborted());
        await sleep(SOURCE_GAP_MS, undefined, { signal });
      }
      await this.projection.replaceSnapshot(
        CATALOG_PASS_KEY,
        SnapshotKind.CATALOG,
        [],
        { ttlMinutes: PASS_INTERVAL_MS / 60_000, totalRecords: seen.size },
      );
    }
    this.logger.log({
      event: 'catalog.pass',
      complete,
      listed: seen.size,
      unlisted,
      requests,
      durationMs: Date.now() - started,
    });
    return complete;
  }

  private async acquire() {
    const now = new Date();
    await this.prisma.homeRefreshLease.createMany({
      data: [{ key: LEASE_KEY, expiresAt: now, nextAttemptAt: now }],
      skipDuplicates: true,
    });
    const token = randomUUID();
    const { count } = await this.prisma.homeRefreshLease.updateMany({
      where: {
        key: LEASE_KEY,
        expiresAt: { lte: now },
        nextAttemptAt: { lte: now },
      },
      data: { token, expiresAt: new Date(now.getTime() + LEASE_MS) },
    });
    return count ? token : null;
  }

  private async release(token: string, complete: boolean) {
    const now = new Date();
    await this.prisma.homeRefreshLease.updateMany({
      where: { key: LEASE_KEY, token },
      data: {
        token: null,
        expiresAt: now,
        nextAttemptAt: new Date(
          now.getTime() + (complete ? PASS_INTERVAL_MS : RETRY_MS),
        ),
      },
    });
  }

  private async run() {
    try {
      await this.runDue();
    } catch (error) {
      this.logger.warn(`Catalog pass unavailable: ${String(error)}`);
    }
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.run();
    }, CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }
}
