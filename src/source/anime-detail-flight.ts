import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ProjectionService } from '../projection/projection.service';
import {
  AnimeAv1NotFoundError,
  AnimeAv1Service,
  AnimeAv1UnavailableError,
} from './animeav1.service';
import type { SourceAnimeDetail } from './source.types';

/** Wait after a failed detail fetch (a 404 included) before the next one. */
export const DETAIL_COOLDOWN_MS = 30 * 60_000;
/** Each further failure in a row doubles the wait, up to this. */
export const DETAIL_COOLDOWN_MAX_MS = 6 * 60 * 60_000;
/**
 * A completed fetch answers later callers for this long: it covers a caller
 * that read the stored anime before that fetch stored it.
 */
export const DETAIL_REUSE_MS = 60_000;
/** Wait between two fetches of a premiere whose source date stays past. */
export const DUE_PREMIERE_COOLDOWN_MS = 60 * 60_000;
/** Bounds the memory of failures and of recent results (oldest go first). */
const MAX_FAILURES = 10_000;
const MAX_RECENT = 500;
const PRUNE_EVERY_MS = 60_000;

/** A due premiere is fetched again only once per DUE_PREMIERE_COOLDOWN_MS. */
export function premiereRefreshDue(
  anime: {
    status: string;
    nextEpisodeAt: Date | null;
    detailFetchedAt: Date | null;
  },
  now: Date,
) {
  return (
    (anime.status === 'UPCOMING' || anime.status === 'PAUSED') &&
    anime.nextEpisodeAt !== null &&
    anime.nextEpisodeAt <= now &&
    (anime.detailFetchedAt === null ||
      anime.detailFetchedAt.getTime() <=
        now.getTime() - DUE_PREMIERE_COOLDOWN_MS)
  );
}

/** The detail of this anime failed recently; nothing was asked upstream. */
export class AnimeDetailCooldownError extends AnimeAv1UnavailableError {
  constructor(
    readonly slug: string,
    readonly retryAt: Date,
  ) {
    super(
      `AnimeAV1 detail of ${slug} failed recently; next attempt after ${retryAt.toISOString()}`,
    );
  }
}

/** A fetched detail and the anime row it was stored as. */
export interface StoredDetail {
  detail: SourceAnimeDetail;
  anime: Awaited<ReturnType<ProjectionService['upsertDetail']>>;
}

interface Flight {
  promise: Promise<StoredDetail>;
  controller: AbortController;
  startedAt: number;
}

interface Failure {
  count: number;
  retryAt: number;
  notFound: boolean;
}

/**
 * The only way to AnimeAV1's anime detail (`/media/:slug`). Every caller goes
 * through it: AnimeService (detail, episodes, ensureAnime, related backfill),
 * DetailRefreshScheduler, HomeService (enrichment and new-episode refresh),
 * ScheduleService, CatalogService search and CatalogPassScheduler.
 *
 * Invariant, per slug and whoever asks:
 * - at most one upstream fetch in flight; concurrent callers share it;
 * - a fetch always runs to completion under this owner's policy (AnimeAv1Service
 *   with a signal: 2 attempts of at most 6 s each, whichever caller came first)
 *   and its result is stored here, so a caller that stops waiting (its own
 *   budget or abort) never throws the work away for the next one to repeat;
 * - after a failure (a 404, a source error or a failed store), no new fetch
 *   before DETAIL_COOLDOWN_MS, doubling on each failure in a row up to
 *   DETAIL_COOLDOWN_MAX_MS; callers get an immediate rejection meanwhile;
 * - a 404 marks the anime not found once per real upstream answer (two in a
 *   row make it unavailable), never once per waiting caller;
 * - after a success, no new fetch before the stored anime's own freshness
 *   rule asks for one (DETAIL_REUSE_MS covers callers that read it earlier).
 * Only shutdown aborts a fetch.
 */
@Injectable()
export class AnimeDetailFlight implements OnModuleDestroy {
  private readonly logger = new Logger(AnimeDetailFlight.name);
  private readonly inFlight = new Map<string, Flight>();
  private readonly failures = new Map<string, Failure>();
  private readonly recent = new Map<
    string,
    { stored: StoredDetail; startedAt: number }
  >();
  private prunedAt = 0;
  private stopped = false;

  constructor(
    private readonly source: AnimeAv1Service,
    private readonly projection: ProjectionService,
  ) {}

  onModuleDestroy() {
    this.stopped = true;
    for (const flight of this.inFlight.values()) flight.controller.abort();
  }

  /**
   * The source detail of `slug`, already stored. `freshAfter` asks for one
   * fetched after that moment (a newly published episode): an earlier result
   * is not reused, and an earlier flight is awaited before a new one starts.
   * `signal` only stops this caller's wait.
   */
  get(
    slug: string,
    signal?: AbortSignal,
    freshAfter?: Date,
  ): Promise<SourceAnimeDetail> {
    return this.getStored(slug, signal, freshAfter).then(
      ({ detail }) => detail,
    );
  }

  /** As get(), with the anime row the detail was stored as. */
  getStored(
    slug: string,
    signal?: AbortSignal,
    freshAfter?: Date,
  ): Promise<StoredDetail> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (this.stopped) {
      return Promise.reject(new Error('AnimeDetailFlight is shutting down'));
    }
    const key = detailKey(slug);
    const now = Date.now();
    this.prune(now);
    const failure = this.failures.get(key);
    if (failure && now < failure.retryAt) {
      return Promise.reject(
        failure.notFound
          ? new AnimeAv1NotFoundError(`/media/${key}`)
          : new AnimeDetailCooldownError(key, new Date(failure.retryAt)),
      );
    }
    const after = Math.min(freshAfter?.getTime() ?? -Infinity, now);
    const recent = this.recent.get(key);
    if (
      recent &&
      now - recent.startedAt < DETAIL_REUSE_MS &&
      recent.startedAt >= after
    ) {
      return Promise.resolve(recent.stored);
    }
    const flight = this.inFlight.get(key);
    if (flight && flight.startedAt < after) {
      return this.wait(
        flight.promise.then(
          () => undefined,
          () => undefined,
        ),
        signal,
      ).then(() => this.getStored(slug, signal, freshAfter));
    }
    return this.wait((flight ?? this.start(key)).promise, signal);
  }

  /** Whether `slug` is waiting out a failure (callers skip it quietly). */
  isCoolingDown(slug: string) {
    const failure = this.failures.get(detailKey(slug));
    return failure !== undefined && Date.now() < failure.retryAt;
  }

  /** The slugs waiting out a failure now. */
  coolingDown(): string[] {
    const now = Date.now();
    return [...this.failures]
      .filter(([, failure]) => now < failure.retryAt)
      .map(([key]) => key);
  }

  private start(key: string): Flight {
    const controller = new AbortController();
    const startedAt = Date.now();
    const promise = this.fetchAndStore(
      key,
      controller.signal,
      startedAt,
    ).finally(() => {
      if (this.inFlight.get(key)?.controller === controller) {
        this.inFlight.delete(key);
      }
    });
    // Callers may all stop waiting before it settles.
    void promise.catch(() => undefined);
    const flight = { promise, controller, startedAt };
    this.inFlight.set(key, flight);
    return flight;
  }

  private async fetchAndStore(
    key: string,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<StoredDetail> {
    try {
      const detail = await this.source.getAnime(key, signal);
      signal.throwIfAborted();
      const stored = {
        detail,
        anime: await this.projection.upsertDetail(detail),
      };
      this.failures.delete(key);
      this.remember(this.recent, key, { stored, startedAt }, MAX_RECENT);
      return stored;
    } catch (error) {
      // Shutdown says nothing about the anime or the source.
      if (signal.aborted) throw error;
      const notFound = error instanceof AnimeAv1NotFoundError;
      if (notFound) {
        await this.projection.markNotFound(key).catch((markError: unknown) => {
          this.logger.warn(
            `Could not mark ${key} not found: ${String(markError)}`,
          );
        });
      }
      this.recordFailure(key, notFound, error);
      throw error;
    }
  }

  private recordFailure(key: string, notFound: boolean, error: unknown) {
    const now = Date.now();
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    const wait = Math.min(
      DETAIL_COOLDOWN_MS * 2 ** (count - 1),
      DETAIL_COOLDOWN_MAX_MS,
    );
    this.recent.delete(key);
    this.remember(
      this.failures,
      key,
      { count, retryAt: now + wait, notFound },
      MAX_FAILURES,
    );
    this.logger.warn(
      `Detail of ${key} failed (${count} in a row), next attempt in ${Math.round(
        wait / 60_000,
      )} min: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  private remember<T>(
    map: Map<string, T>,
    key: string,
    value: T,
    limit: number,
  ) {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /** A failure is forgotten once quiet for a full cap after its wait. */
  private prune(now: number) {
    if (now - this.prunedAt < PRUNE_EVERY_MS) return;
    this.prunedAt = now;
    for (const [key, failure] of this.failures) {
      if (now >= failure.retryAt + DETAIL_COOLDOWN_MAX_MS) {
        this.failures.delete(key);
      }
    }
    for (const [key, entry] of this.recent) {
      if (now - entry.startedAt >= DETAIL_REUSE_MS) this.recent.delete(key);
    }
  }

  private wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }
}

function detailKey(slug: string) {
  return slug.trim().toLowerCase();
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Aborted');
}
