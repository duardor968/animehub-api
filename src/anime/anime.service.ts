import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import pLimit from 'p-limit';
import {
  AnimeChangesResponseDto,
  AnimeResponseDto,
  EpisodePageResponseDto,
} from '../common/contracts';
import { CHANGES_STEP_MS, partialIf } from '../common/http-cache';
import { serializeDetail, serializeEpisode } from '../common/serializers';
import { PrismaService } from '../prisma/prisma.service';
import {
  AnimeDetailCooldownError,
  AnimeDetailFlight,
  detailKey,
  premiereRefreshDue,
} from '../source/anime-detail-flight';
import { AnimeAv1NotFoundError } from '../source/animeav1.service';
import { sourceDeadline, waitForSource } from '../source/source-wait';

/**
 * Related titles detailed at once, whoever opened their pages: a franchise
 * has dozens, and a person opening a new anime must not wait behind them.
 */
export const BACKFILL_CONCURRENCY = 2;

/** How far back GET /anime/changes answers, and with how many anime. */
export const CHANGES_WINDOW_DAYS = 30;
export const CHANGES_MAX_ANIME = 2_000;

const detailInclude = {
  category: true,
  genres: { include: { genre: true } },
  incomingRelations: {
    orderBy: [{ sourceAnimeId: 'asc' as const }, { position: 'asc' as const }],
    include: { sourceAnime: { include: { category: true } } },
  },
  outgoingRelations: {
    orderBy: { position: 'asc' as const },
    include: { targetAnime: { include: { category: true } } },
  },
};

const ensureSelect = {
  id: true,
  slug: true,
  title: true,
  availability: true,
  detailFetchedAt: true,
  nextRefreshAt: true,
} as const;

@Injectable()
export class AnimeService implements OnModuleDestroy {
  private readonly logger = new Logger(AnimeService.name);
  private readonly backfillLimit = pLimit(BACKFILL_CONCURRENCY);
  /** Related titles queued or being detailed. */
  private readonly backfills = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly detailFlight: AnimeDetailFlight,
  ) {}

  onModuleDestroy() {
    this.backfillLimit.clearQueue();
  }

  /** The anime whose stored information changed at or after `since`. */
  async getChanges(since: Date): Promise<AnimeChangesResponseDto> {
    const { now, settled } = await this.settledMoment();
    if (since > now) {
      throw new BadRequestException('since must not be in the future');
    }
    const answer = (changes: AnimeChangesResponseDto['data'] | null) => ({
      data: changes ?? [],
      meta: {
        since: since.toISOString(),
        // Rounded down, the next question is one that every client shares,
        // and this answer keeps its ETag until something changes.
        until: new Date(
          Math.floor(settled.getTime() / CHANGES_STEP_MS) * CHANGES_STEP_MS,
        ).toISOString(),
        complete: changes !== null,
      },
    });
    if (now.getTime() - since.getTime() > CHANGES_WINDOW_DAYS * 86_400_000) {
      return answer(null);
    }
    const changed = await this.prisma.anime.findMany({
      where: { changedAt: { gte: since } },
      orderBy: [{ changedAt: 'asc' }, { slug: 'asc' }],
      take: CHANGES_MAX_ANIME + 1,
      select: {
        slug: true,
        changedAt: true,
        latestEpisodePublishedAt: true,
        status: true,
      },
    });
    if (changed.length > CHANGES_MAX_ANIME) return answer(null);
    return answer(
      changed.map((anime) => ({
        slug: anime.slug,
        changedAt: anime.changedAt.toISOString(),
        latestEpisodePublishedAt:
          anime.latestEpisodePublishedAt?.toISOString() ?? null,
        status: anime.status,
      })),
    );
  }

  /**
   * A moment with nothing left to appear before it. A change is stamped when
   * it is written and seen when it commits, so the oldest transaction still
   * open holds the moment back. It is read before the changes, in its own
   * statement: a transaction that ends in between is then in the answer, and
   * one that starts in between stamps later. PostgreSQL shows this role its
   * own transactions, and every writer connects with it; one made by hand with
   * another role is not waited for.
   */
  private async settledMoment() {
    const [row] = await this.prisma.$queryRaw<
      { now: bigint; settled: bigint }[]
    >`
      SELECT (extract(epoch FROM statement_timestamp()) * 1000)::bigint AS "now",
             (extract(epoch FROM least(statement_timestamp(), min("xact_start"))) * 1000)::bigint AS "settled"
      FROM pg_stat_activity
      WHERE "datname" = current_database() AND "backend_type" = 'client backend'
    `;
    return {
      now: new Date(Number(row.now)),
      settled: new Date(Number(row.settled)),
    };
  }

  async getAnime(requested: string): Promise<AnimeResponseDto> {
    const deadline = sourceDeadline();
    const find = (slug: string) =>
      this.prisma.anime.findUnique({ where: { slug }, include: detailInclude });
    const located = await this.locate(requested, find);
    const { slug } = located;
    let { anime } = located;
    if (!anime) {
      await this.fetchUnknown(slug, deadline);
      ({ anime } = await this.locate(requested, find));
    } else if (!anime.detailFetchedAt) {
      await this.refreshWithin(slug, deadline);
      anime = await find(slug);
    } else if (anime.nextRefreshAt <= new Date()) {
      this.refreshInBackground(slug, 'expired detail');
    }
    if (!anime) throw new NotFoundException('Anime not found.');
    if (anime.availability === 'UNAVAILABLE') {
      throw new NotFoundException(
        'Anime is no longer available at the source.',
      );
    }
    // The source omits synopsis/category from relation references, so a related
    // title only has them once it has been detailed on its own. Backfill any
    // that haven't been — non-blocking, deduped and a few at a time — so every
    // related card can consistently reveal its description on a later view.
    for (const relation of anime.outgoingRelations) {
      const target = relation.targetAnime;
      if (target && !target.detailFetchedAt) {
        this.backfillDetail(target.slug);
      }
    }
    return partialIf(!anime.detailFetchedAt, {
      data: serializeDetail(anime),
      meta: {
        fetchedAt: (anime.detailFetchedAt ?? anime.lastFetchedAt).toISOString(),
        nextRefreshAt: anime.nextRefreshAt.toISOString(),
        stale: !anime.detailFetchedAt || anime.nextRefreshAt <= new Date(),
      },
    });
  }

  async getEpisodes(
    requested: string,
    page: number,
    order: 'asc' | 'desc' = 'asc',
  ): Promise<EpisodePageResponseDto> {
    const deadline = sourceDeadline();
    const find = (slug: string) =>
      this.prisma.anime.findUnique({ where: { slug } });
    const located = await this.locate(requested, find);
    const { slug } = located;
    let { anime } = located;
    if (!anime) {
      await this.fetchUnknown(slug, deadline);
      ({ anime } = await this.locate(requested, find));
    } else if (!anime.detailFetchedAt) {
      await this.refreshWithin(slug, deadline);
      anime = await find(slug);
    }
    if (!anime) throw new NotFoundException('Anime not found.');
    if (anime.availability === 'UNAVAILABLE') {
      throw new NotFoundException(
        'Anime is no longer available at the source.',
      );
    }
    // Home and Schedule trigger event-driven refreshes when a new episode
    // publishes, and DetailRefreshScheduler catches due premieres. Serve the
    // stored episode list immediately and revalidate stale details in the
    // background; only the first-ever detail fetch above blocks. A premiere
    // still due after its fetch waits the scheduler's cooldown, not a request.
    const now = new Date();
    const premiereIsDue = premiereRefreshDue(anime, now);
    const canStillGainEpisodes = anime.status !== 'FINISHED';
    if (
      anime.detailFetchedAt &&
      canStillGainEpisodes &&
      (anime.nextRefreshAt <= now || premiereIsDue)
    ) {
      this.refreshInBackground(anime.slug, 'expired episodes');
    }
    const perPage = 50;
    const [episodes, bounds] = await Promise.all([
      this.prisma.episode.findMany({
        where: { animeId: anime.id },
        orderBy: { number: order },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      // The count and the bounds in one query. Bounds span every episode of
      // the anime, not just this page, so clients can default ranges
      // correctly (movies are often a single episode 0).
      this.prisma.episode.aggregate({
        where: { animeId: anime.id },
        _count: { _all: true },
        _min: { number: true },
        _max: { number: true },
      }),
    ]);
    const totalRecords = bounds._count._all;
    // Without a detail, no stored episode means nobody knows them yet, not
    // that there are none.
    if (!anime.detailFetchedAt && totalRecords === 0) throw unavailable();
    return partialIf(!anime.detailFetchedAt, {
      data: episodes.map(serializeEpisode),
      meta: {
        page,
        perPage,
        totalPages: Math.ceil(totalRecords / perPage),
        totalRecords,
        firstNumber: bounds._min.number ?? null,
        lastNumber: bounds._max.number ?? null,
      },
    });
  }

  async ensureAnime(
    requested: string,
  ): Promise<{ id: string; slug: string; title: string }> {
    const deadline = sourceDeadline();
    const find = (slug: string) =>
      this.prisma.anime.findUnique({ where: { slug }, select: ensureSelect });
    const located = await this.locate(requested, find);
    const { slug } = located;
    let { anime } = located;
    if (!anime) {
      await this.fetchUnknown(slug, deadline);
      ({ anime } = await this.locate(requested, find));
    } else if (!anime.detailFetchedAt) {
      await this.refreshWithin(slug, deadline);
      anime = await find(slug);
    } else if (anime.nextRefreshAt <= new Date()) {
      this.refreshInBackground(slug, 'expired detail');
    }
    if (!anime) throw new NotFoundException('Anime not found.');
    if (anime.availability === 'UNAVAILABLE') {
      throw new NotFoundException(
        'Anime is no longer available at the source.',
      );
    }
    return { id: anime.id, slug: anime.slug, title: anime.title };
  }

  /**
   * The stored anime a requested slug names, and its slug as the source spells
   * it. Whatever the case typed, one anime is one slug: nearly all are
   * lowercase, and the few that are not ("Castlevania") keep their own
   * spelling, which the source insists on. Not stored, it is the slug as it
   * was requested.
   */
  private async locate<T>(
    requested: string,
    find: (slug: string) => Promise<T | null>,
  ): Promise<{ slug: string; anime: T | null }> {
    const key = detailKey(requested);
    const anime = await find(key);
    if (anime) return { slug: key, anime };
    const unknown = { slug: requested.trim(), anime: null };
    // LIKE wildcards never appear in a slug and would match other anime.
    if (/[%_\\]/.test(key)) return unknown;
    const spelled = await this.prisma.anime.findFirst({
      where: { slug: { equals: key, mode: 'insensitive' } },
      select: { slug: true },
    });
    return spelled
      ? { slug: spelled.slug, anime: await find(spelled.slug) }
      : unknown;
  }

  /**
   * Waits for the flight, which stores the detail, marks a 404 and keeps the
   * cooldown. `signal` ends this caller's wait.
   */
  private async refresh(slug: string, signal?: AbortSignal) {
    try {
      await this.detailFlight.get(slug, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const stored = await this.prisma.anime.findUnique({
        where: { slug },
        select: { id: true },
      });
      if (error instanceof AnimeAv1NotFoundError) {
        if (!stored) throw new NotFoundException('Anime not found.');
        return;
      }
      if (!stored) throw unavailable();
      // A stored record is the fallback, not evidence that the refresh
      // succeeded. Propagate so the request-side bounded wait or background
      // catch can log the source failure before serving that record.
      throw error;
    }
  }

  private refreshInBackground(slug: string, operation: string) {
    // A recent failure already logged; the stored data is served meanwhile.
    if (this.detailFlight.isCoolingDown(slug)) return;
    void this.refresh(slug).catch((error) =>
      this.logBackgroundFailure(slug, operation, error),
    );
  }

  private backfillDetail(slug: string) {
    if (this.backfills.has(slug) || this.detailFlight.isCoolingDown(slug)) {
      return;
    }
    this.backfills.add(slug);
    void this.backfillLimit(async () => {
      // It may have waited long enough for someone else to detail it.
      const stored = await this.prisma.anime.findUnique({
        where: { slug },
        select: { detailFetchedAt: true },
      });
      if (!stored || stored.detailFetchedAt) return;
      if (this.detailFlight.isCoolingDown(slug)) return;
      await this.refresh(slug);
    })
      .catch((error) =>
        this.logBackgroundFailure(slug, 'related detail backfill', error),
      )
      .finally(() => this.backfills.delete(slug));
  }

  private logBackgroundFailure(
    slug: string,
    operation: string,
    error: unknown,
  ) {
    this.logger.warn(
      `${operation} refresh failed for ${slug}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  /**
   * Whether the refresh finished before `deadline`. Past it the request stops
   * waiting: a fetch already started still fills the cache for later ones, and
   * one still queued is dropped if nobody else waits for it.
   */
  private async refreshUntil(slug: string, deadline: number) {
    const waiting = new AbortController();
    try {
      return await waitForSource(this.refresh(slug, waiting.signal), deadline);
    } finally {
      waiting.abort();
    }
  }

  // Nothing is stored to answer with: past the deadline the request fails as
  // an unavailable source would (503). A slug the source does not have as it
  // was typed is tried once in lowercase, as nearly all are.
  private async fetchUnknown(slug: string, deadline: number) {
    const lowercase = detailKey(slug);
    const done = await this.refreshUntil(slug, deadline).catch(
      (error: unknown) => {
        if (!(error instanceof NotFoundException) || slug === lowercase) {
          throw error;
        }
        return this.refreshUntil(lowercase, deadline);
      },
    );
    if (!done) throw unavailable();
  }

  // A stored anime is served as it is when its refresh fails or runs late.
  private async refreshWithin(slug: string, deadline: number) {
    try {
      if (await this.refreshUntil(slug, deadline)) return;
      this.logger.warn(`Refresh of ${slug} ran late; serving stored data.`);
    } catch (error) {
      if (error instanceof AnimeDetailCooldownError) return;
      this.logger.warn(
        `Refresh failed for ${slug}; serving stored data: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

function unavailable() {
  return new ServiceUnavailableException(
    'AnimeAV1 is temporarily unavailable.',
  );
}
