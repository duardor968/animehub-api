import {
  Injectable,
  Logger,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { SnapshotKind } from '../generated/prisma/enums';
import { ScheduleResponseDto } from '../common/contracts';
import { serializeAnime, serializeEpisode } from '../common/serializers';
import { HomeStore } from '../home/home-store';
import { PrismaService } from '../prisma/prisma.service';
import {
  latestEpisodeUpdate,
  ProjectionService,
} from '../projection/projection.service';
import { AnimeDetailFlight } from '../source/anime-detail-flight';
import { AnimeAv1Service } from '../source/animeav1.service';
import { waitForSource } from '../source/source-wait';
import { SourceAnimeDetail, SourceEpisode } from '../source/source.types';

// Bound transient omissions per series, never against a season-wide count.
export const SCHEDULE_RETENTION_MS = 6 * 60 * 60_000;
// The API is timezone-neutral. Clients keep finales only on their local date.
const FINALE_WINDOW_MS = 48 * 60 * 60_000;
// AnimeAV1 keeps listing series on /horario long after their weekly cadence
// stops (seasonal breaks, theatrical-chapter releases such as Yamato 3199 last
// published 11 months earlier). After three missed weekly slots an entry no
// longer describes a weekly airing, so it is left out instead of reading as
// "delayed" forever. A new publication brings it back automatically.
export const SCHEDULE_STALE_AFTER_MS = 21 * 24 * 60 * 60_000;

/**
 * The longest one refresh spends on details of newly published episodes;
 * past it the snapshot is published with what is stored (a started fetch
 * still completes and stores for the next refresh).
 */
export const SCHEDULE_DETAIL_BUDGET_MS = 30_000;
/** Pause after every detail request: one at a time, never back to back. */
export const SCHEDULE_SOURCE_GAP_MS = 1_000;

export function isStaleScheduleEntry(publishedAt: Date, now: Date) {
  return now.getTime() - publishedAt.getTime() > SCHEDULE_STALE_AFTER_MS;
}

export interface RetainableScheduleItem {
  animeId: string;
  episodeId: string | null;
  label: string | null;
}

export function retainOmittedEntries(
  seenAnimeIds: Set<string>,
  previousItems: RetainableScheduleItem[],
  previousFetchedAt: Date,
  now: Date,
  retentionMs: number = SCHEDULE_RETENTION_MS,
): Array<{ animeId: string; episodeId?: string; label: string }> {
  return previousItems.flatMap((item) => {
    if (seenAnimeIds.has(item.animeId)) return [];
    const parsed = item.label ? new Date(item.label) : null;
    const lastSeen =
      parsed && Number.isFinite(parsed.getTime()) ? parsed : previousFetchedAt;
    if (now.getTime() - lastSeen.getTime() >= retentionMs) return [];
    return [
      {
        animeId: item.animeId,
        episodeId: item.episodeId ?? undefined,
        label: lastSeen.toISOString(),
      },
    ];
  });
}

function isFinalEpisode(
  anime: { status: string; episodeCount: number | null },
  episode: { number: number },
) {
  return (
    anime.status === 'FINISHED' &&
    anime.episodeCount !== null &&
    anime.episodeCount > 0 &&
    episode.number >= anime.episodeCount
  );
}

@Injectable()
export class ScheduleService implements OnModuleDestroy {
  private readonly logger = new Logger(ScheduleService.name);
  private refreshPromise?: Promise<void>;
  private refreshController?: AbortController;

  constructor(
    private readonly prisma: PrismaService,
    private readonly projection: ProjectionService,
    private readonly source: AnimeAv1Service,
    private readonly homeStore: HomeStore,
    private readonly detailFlight: AnimeDetailFlight,
  ) {}

  onModuleDestroy() {
    this.refreshController?.abort();
  }

  async getSchedule(): Promise<ScheduleResponseDto> {
    let snapshot = await this.load();
    if (!snapshot || snapshot.nextRefreshAt <= new Date()) {
      // A visitor after expiry should see the refreshed roster, not another
      // stale response. A failing/slow source can still use the stored snapshot.
      try {
        if (!(await waitForSource(this.refresh()))) {
          this.logger.warn('Schedule refresh ran late; serving stored data.');
        }
      } catch (error) {
        this.logger.warn(
          error instanceof Error ? error.message : String(error),
        );
      }
      snapshot = await this.load();
    }
    // An empty, successfully fetched week is valid between seasons.
    if (!snapshot)
      throw new ServiceUnavailableException('Schedule is unavailable.');
    const now = new Date();
    return {
      data: snapshot.items.flatMap(({ anime, episode }) =>
        episode?.publishedAt && !isStaleScheduleEntry(episode.publishedAt, now)
          ? [
              {
                anime: serializeAnime(anime),
                latestEpisode: serializeEpisode(episode),
                basisPublishedAt: episode.publishedAt.toISOString(),
                isFinalEpisode: isFinalEpisode(anime, episode),
              },
            ]
          : [],
      ),
      meta: {
        fetchedAt: snapshot.fetchedAt.toISOString(),
        nextRefreshAt: snapshot.nextRefreshAt.toISOString(),
        stale: snapshot.nextRefreshAt <= now,
      },
    };
  }

  async refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.refreshSnapshot().finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  private async refreshSnapshot() {
    const controller = new AbortController();
    this.refreshController = controller;
    const budget = setTimeout(
      () =>
        controller.abort(
          new DOMException('Schedule detail budget', 'TimeoutError'),
        ),
      SCHEDULE_DETAIL_BUDGET_MS,
    );
    budget.unref?.();
    try {
      await this.buildSnapshot(controller.signal);
    } finally {
      clearTimeout(budget);
      if (this.refreshController === controller)
        this.refreshController = undefined;
    }
  }

  /**
   * The detail of an anime whose newer episode just published, or null when
   * it waits out a recent failure, fails now or the budget is spent.
   */
  private async refreshDetail(
    slug: string,
    publishedAt: Date,
    signal: AbortSignal,
  ): Promise<SourceAnimeDetail | null> {
    if (signal.aborted || this.detailFlight.isCoolingDown(slug)) return null;
    try {
      // The flight stores the detail, logs a failure and keeps its cooldown.
      return await this.detailFlight.get(slug, signal, publishedAt);
    } catch {
      return null;
    } finally {
      await sleep(SCHEDULE_SOURCE_GAP_MS, undefined, { signal }).catch(
        () => undefined,
      );
    }
  }

  private async buildSnapshot(signal: AbortSignal) {
    // Invalid responses/network failures throw in the source parser. A valid
    // smaller (even empty) roster is not evidence of an outage.
    const source = await this.source.getSchedule();
    const previous = await this.load();
    const now = new Date();
    const entries = new Map<
      string,
      { animeId: string; episodeId?: string; label: string }
    >();
    for (const item of source) {
      const anime = await this.projection.upsertAnime(item.anime);
      const episode = item.episode?.publishedAt
        ? await this.observeEpisode(anime.id, item.episode)
        : await this.prisma.episode.findFirst({
            where: { animeId: anime.id, publishedAt: { not: null } },
            orderBy: { number: 'desc' },
          });
      if (
        item.episode?.publishedAt &&
        item.episode.publishedAt <= now &&
        (!anime.detailFetchedAt ||
          anime.detailFetchedAt < item.episode.publishedAt)
      ) {
        await this.refreshDetail(anime.slug, item.episode.publishedAt, signal);
      }
      if (!episode) continue;
      entries.set(anime.id, {
        animeId: anime.id,
        episodeId: episode.id,
        label: now.toISOString(),
      });
    }

    // The source removes completed shows from /horario on their final day.
    // The stored HomeStore recent-episodes snapshot supplies the final episode
    // timestamp without duplicating upstream Home fetches.
    // Refresh details only after a new publication, including an early FINISHED
    // flag that still points at the penultimate episode.
    const recent = await this.homeStore.read().then(
      (snapshots) =>
        snapshots.find(
          (snapshot) => snapshot.kind === SnapshotKind.HOME_RECENT_EPISODES,
        )?.items ?? [],
      (error: unknown) => {
        this.logger.warn(
          `Recent schedule releases unavailable: ${String(error)}`,
        );
        return [];
      },
    );
    for (const item of recent) {
      const { anime, episode } = item;
      const publishedAt = episode?.publishedAt;
      if (
        !episode ||
        !publishedAt ||
        publishedAt > now ||
        now.getTime() - publishedAt.getTime() >= FINALE_WINDOW_MS
      )
        continue;
      let metadata: { status: string; episodeCount: number | null } = anime;
      if (!anime.detailFetchedAt || anime.detailFetchedAt < publishedAt) {
        const detail = await this.refreshDetail(
          anime.slug,
          publishedAt,
          signal,
        );
        if (detail) metadata = detail;
      }
      if (isFinalEpisode(metadata, episode) || entries.has(anime.id)) {
        // Never regress to an earlier episode when a batch contains several.
        const current = entries.get(anime.id);
        const latest = await this.prisma.episode.findFirst({
          where: { animeId: anime.id, publishedAt: { not: null } },
          orderBy: { number: 'desc' },
        });
        entries.set(anime.id, {
          animeId: anime.id,
          episodeId: latest?.id ?? episode.id,
          label: current?.label ?? now.toISOString(),
        });
      }
    }

    if (previous) {
      for (const item of previous.items) {
        if (entries.has(item.animeId)) continue;
        if (
          item.episode?.publishedAt &&
          isFinalEpisode(item.anime, item.episode)
        ) {
          if (
            now.getTime() - item.episode.publishedAt.getTime() <
            FINALE_WINDOW_MS
          ) {
            entries.set(item.animeId, {
              animeId: item.animeId,
              episodeId: item.episode.id,
              label: item.label ?? previous.fetchedAt.toISOString(),
            });
          }
        } else if (item.anime.status !== 'FINISHED') {
          for (const retained of retainOmittedEntries(
            new Set(entries.keys()),
            [item],
            previous.fetchedAt,
            now,
          )) {
            entries.set(retained.animeId, retained);
          }
        }
      }
    }
    await this.projection.replaceSnapshot(
      'schedule:weekly',
      SnapshotKind.SCHEDULE,
      [...entries.values()],
      { ttlMinutes: 15 },
    );
  }

  private load() {
    return this.prisma.snapshot.findUnique({
      where: { key: 'schedule:weekly' },
      include: {
        items: {
          orderBy: { position: 'asc' },
          include: { anime: { include: { category: true } }, episode: true },
        },
      },
    });
  }

  private async observeEpisode(animeId: string, source: SourceEpisode) {
    const episode = await this.projection.upsertEpisode(animeId, source);
    if (source.publishedAt) {
      await this.prisma.anime.updateMany(
        latestEpisodeUpdate(animeId, source.publishedAt),
      );
    }
    return episode;
  }
}
