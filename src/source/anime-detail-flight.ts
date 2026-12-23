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
/**
 * Wait between two fetches of a premiere whose source date is past, during
 * the first DUE_PREMIERE_WINDOW_MS after that date.
 */
export const DUE_PREMIERE_COOLDOWN_MS = 60 * 60_000;
export const DUE_PREMIERE_WINDOW_MS = 6 * 60 * 60_000;
/** The same wait from then on: the source left the date behind. */
export const OVERDUE_PREMIERE_COOLDOWN_MS = 6 * 60 * 60_000;
/**
 * Detail fetches at once, half of AnimeAv1Service's 16 slots: however many
 * details a slow source holds up, home, schedule, catalog and download links
 * still get through.
 */
export const DETAIL_CONCURRENCY = 8;
/** Bounds the memory of failures and of recent results (oldest go first). */
const MAX_FAILURES = 10_000;
const MAX_RECENT = 500;
const PRUNE_EVERY_MS = 60_000;

/**
 * Whether a premiere past its date is fetched again now. DetailRefreshScheduler
 * asks the database for the same.
 */
export function premiereRefreshDue(
  anime: {
    status: string;
    nextEpisodeAt: Date | null;
    detailFetchedAt: Date | null;
  },
  now: Date,
) {
  if (anime.status !== 'UPCOMING' && anime.status !== 'PAUSED') return false;
  if (anime.nextEpisodeAt === null) return false;
  const overdue = now.getTime() - anime.nextEpisodeAt.getTime();
  if (overdue < 0) return false;
  const cooldown =
    overdue < DUE_PREMIERE_WINDOW_MS
      ? DUE_PREMIERE_COOLDOWN_MS
      : OVERDUE_PREMIERE_COOLDOWN_MS;
  return (
    anime.detailFetchedAt === null ||
    anime.detailFetchedAt.getTime() <= now.getTime() - cooldown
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
  /** The anime as the caller that opened the flight spelled it. */
  slug: string;
  promise: Promise<StoredDetail>;
  resolve: (stored: StoredDetail) => void;
  reject: (error: unknown) => void;
  controller: AbortController;
  /** null while it waits for a slot: nothing was asked upstream yet. */
  startedAt: number | null;
  /** Callers still waiting for it. */
  waiters: number;
}

interface Failure {
  slug: string;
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
 * - at most DETAIL_CONCURRENCY fetches across all slugs; the rest queue in
 *   order, and one whose callers all stop waiting before its fetch starts is
 *   dropped: no request, no failure recorded;
 * - a started fetch always runs to completion under this owner's policy
 *   (AnimeAv1Service with a signal: 2 attempts of at most 6 s each, whichever
 *   caller came first) and its result is stored here, so a caller that stops
 *   waiting (its own budget or abort) never throws the work away for the next
 *   one to repeat;
 * - after a failure (a 404, a source error or a failed store), no new fetch
 *   before DETAIL_COOLDOWN_MS, doubling on each failure in a row up to
 *   DETAIL_COOLDOWN_MAX_MS; callers get an immediate rejection meanwhile;
 * - a 404 marks the anime not found once per real upstream answer (two in a
 *   row make it unavailable), never once per waiting caller;
 * - after a success, no new fetch before the stored anime's own freshness
 *   rule asks for one (DETAIL_REUSE_MS covers callers that read it earlier).
 * Only shutdown aborts a started fetch.
 *
 * Slugs share a flight, a result and a failure whatever their case, but the
 * source is case-sensitive ("Castlevania" exists, "castlevania" is a 404), so
 * a 404 speaks only for the spelling asked: it blocks no other one, and a
 * caller that shared the flight of another spelling then asks with its own.
 * Callers pass a slug as the source or the stored anime spells it, and
 * AnimeService resolves the ones people type.
 */
@Injectable()
export class AnimeDetailFlight implements OnModuleDestroy {
  private readonly logger = new Logger(AnimeDetailFlight.name);
  private readonly inFlight = new Map<string, Flight>();
  /** The flights waiting for a slot, oldest first. */
  private readonly queue = new Set<Flight>();
  private active = 0;
  /** By failureKey: a 404 under its spelling, any other under its anime. */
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
    for (const flight of [...this.queue]) this.drop(flight, shutdownError());
    for (const flight of this.inFlight.values()) flight.controller.abort();
  }

  /**
   * The source detail of `slug`, already stored. `freshAfter` asks for one
   * fetched after that moment (a newly published episode): an earlier result
   * is not reused, and an earlier flight is awaited before a new one starts.
   * `signal` only stops this caller's wait (see the class about a fetch that
   * has not started).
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
      return Promise.reject(shutdownError());
    }
    const key = detailKey(slug);
    const spelling = slug.trim();
    const now = Date.now();
    this.prune(now);
    const current = this.inFlight.get(key);
    const failure = this.activeFailure(slug, now);
    // Another spelling being fetched may still turn out to be this anime.
    if (failure && (!current || current.slug === spelling)) {
      return Promise.reject(
        failure.notFound
          ? new AnimeAv1NotFoundError(`/media/${failure.slug}`)
          : new AnimeDetailCooldownError(
              failure.slug,
              new Date(failure.retryAt),
            ),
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
    // One still queued will be fetched after any moment asked for.
    if (current && current.startedAt !== null && current.startedAt < after) {
      return this.wait(
        current.promise.then(
          () => undefined,
          () => undefined,
        ),
        signal,
      ).then(() => this.getStored(slug, signal, freshAfter));
    }
    const flight = current ?? this.open(spelling);
    flight.waiters++;
    const result = this.wait(flight.promise, signal, () => {
      flight.waiters--;
      if (flight.waiters === 0 && flight.startedAt === null) {
        this.drop(flight, abortError(signal));
      }
    });
    if (flight.slug === spelling) return result;
    return result.catch((error: unknown) => {
      if (!(error instanceof AnimeAv1NotFoundError)) throw error;
      return this.getStored(slug, signal, freshAfter);
    });
  }

  /** Whether `slug` is waiting out a failure (callers skip it quietly). */
  isCoolingDown(slug: string) {
    return this.activeFailure(slug, Date.now()) !== undefined;
  }

  /** The slugs waiting out a failure now. */
  coolingDown(): string[] {
    const now = Date.now();
    return [...this.failures.values()]
      .filter((failure) => now < failure.retryAt)
      .map((failure) => failure.slug);
  }

  /** What `slug` failed of: its anime's failure and the 404 of its spelling. */
  private failuresOf(slug: string): Failure[] {
    return [false, true].flatMap(
      (notFound) => this.failures.get(failureKey(slug, notFound)) ?? [],
    );
  }

  private activeFailure(slug: string, now: number) {
    return this.failuresOf(slug).find((failure) => now < failure.retryAt);
  }

  private open(slug: string): Flight {
    let resolve!: Flight['resolve'];
    let reject!: Flight['reject'];
    const promise = new Promise<StoredDetail>((onStored, onError) => {
      resolve = onStored;
      reject = onError;
    });
    // Callers may all stop waiting before it settles.
    void promise.catch(() => undefined);
    const flight: Flight = {
      slug,
      promise,
      resolve,
      reject,
      controller: new AbortController(),
      startedAt: null,
      waiters: 0,
    };
    this.inFlight.set(detailKey(slug), flight);
    if (this.active < DETAIL_CONCURRENCY) this.start(flight);
    else this.queue.add(flight);
    return flight;
  }

  private start(flight: Flight) {
    this.active++;
    flight.startedAt = Date.now();
    void this.fetchAndStore(
      flight.slug,
      flight.controller.signal,
      flight.startedAt,
    )
      .finally(() => {
        this.inFlight.delete(detailKey(flight.slug));
        this.active--;
        const [next] = this.queue;
        if (next) {
          this.queue.delete(next);
          this.start(next);
        }
      })
      .then(flight.resolve, flight.reject);
  }

  /** Forgets a flight that never started; it says nothing about the anime. */
  private drop(flight: Flight, reason: Error) {
    this.queue.delete(flight);
    this.inFlight.delete(detailKey(flight.slug));
    flight.reject(reason);
  }

  private async fetchAndStore(
    slug: string,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<StoredDetail> {
    const key = detailKey(slug);
    try {
      const detail = await this.source.getAnime(slug, signal);
      signal.throwIfAborted();
      const stored = {
        detail,
        anime: await this.projection.upsertDetail(detail),
      };
      for (const notFound of [false, true]) {
        this.failures.delete(failureKey(slug, notFound));
      }
      this.remember(this.recent, key, { stored, startedAt }, MAX_RECENT);
      return stored;
    } catch (error) {
      // Shutdown says nothing about the anime or the source.
      if (signal.aborted) throw error;
      const notFound = error instanceof AnimeAv1NotFoundError;
      if (notFound) {
        await this.projection.markNotFound(slug).catch((markError: unknown) => {
          this.logger.warn(
            `Could not mark ${slug} not found: ${String(markError)}`,
          );
        });
      }
      this.recordFailure(slug, notFound, error);
      throw error;
    }
  }

  private recordFailure(slug: string, notFound: boolean, error: unknown) {
    const now = Date.now();
    // In a row; a 404 does not count what another spelling failed of.
    const previous = this.failuresOf(slug)
      .filter((failure) => !notFound || failure.slug === slug)
      .map((failure) => failure.count);
    const count = Math.max(0, ...previous) + 1;
    const wait = Math.min(
      DETAIL_COOLDOWN_MS * 2 ** (count - 1),
      DETAIL_COOLDOWN_MAX_MS,
    );
    this.recent.delete(detailKey(slug));
    this.remember(
      this.failures,
      failureKey(slug, notFound),
      { slug, count, retryAt: now + wait, notFound },
      MAX_FAILURES,
    );
    this.logger.warn(
      `Detail of ${slug} failed (${count} in a row), next attempt in ${Math.round(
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

  private wait<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
    onLeave?: () => void,
  ): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(abortError(signal));
        onLeave?.();
      };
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

/** What one anime's flight, result and failure are kept under. */
export function detailKey(slug: string) {
  return slug.trim().toLowerCase();
}

/** The space keeps a spelling's 404 apart from its anime's (trimmed) key. */
function failureKey(slug: string, notFound: boolean) {
  return notFound ? ` ${slug.trim()}` : detailKey(slug);
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('Aborted');
}

function shutdownError() {
  return new Error('AnimeDetailFlight is shutting down');
}
