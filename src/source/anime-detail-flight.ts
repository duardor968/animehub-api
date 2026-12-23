import { Injectable } from '@nestjs/common';
import { AnimeAv1Service } from './animeav1.service';
import type { SourceAnimeDetail } from './source.types';

interface ActiveFlight {
  promise: Promise<SourceAnimeDetail>;
  controller: AbortController | null;
  activeWaiters: number;
  hasUnboundedWaiter: boolean;
}

/**
 * Process-wide single-flight for `AnimeAv1Service.getAnime(slug)`.
 * Concurrent callers across services (detail page, episodes, schedule, home
 * enrichment, catalog search, background refresh) share one upstream fetch per
 * slug. Individual caller aborts detach that caller immediately and only abort
 * the shared upstream request once every attached caller has aborted.
 */
@Injectable()
export class AnimeDetailFlight {
  private readonly inFlight = new Map<string, ActiveFlight>();

  constructor(private readonly source: AnimeAv1Service) {}

  get(slug: string, signal?: AbortSignal): Promise<SourceAnimeDetail> {
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }

    const key = slug.trim().toLowerCase();
    let flight = this.inFlight.get(key);
    if (!flight) {
      const controller = signal ? new AbortController() : null;
      const entry: ActiveFlight = {
        promise: null as unknown as Promise<SourceAnimeDetail>,
        controller,
        activeWaiters: 0,
        hasUnboundedWaiter: !signal,
      };
      const promise = (
        controller
          ? this.source.getAnime(key, controller.signal)
          : this.source.getAnime(key)
      ).finally(() => {
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      });
      // Prevent unhandled rejections if all callers abort before settlement.
      void promise.catch(() => undefined);
      entry.promise = promise;
      this.inFlight.set(key, entry);
      flight = entry;
    } else if (!signal) {
      flight.hasUnboundedWaiter = true;
    }

    flight.activeWaiters += 1;

    if (!signal) {
      return flight.promise.finally(() => {
        flight.activeWaiters -= 1;
      });
    }

    const activeFlight = flight;
    return new Promise<SourceAnimeDetail>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeFlight.activeWaiters -= 1;
        return true;
      };
      const onAbort = () => {
        if (!cleanup()) return;
        if (
          activeFlight.activeWaiters === 0 &&
          !activeFlight.hasUnboundedWaiter &&
          activeFlight.controller
        ) {
          if (this.inFlight.get(key) === activeFlight) {
            this.inFlight.delete(key);
          }
          activeFlight.controller.abort(signal.reason);
        }
        reject(abortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      activeFlight.promise.then(
        (detail) => {
          if (cleanup()) resolve(detail);
        },
        (error: unknown) => {
          if (cleanup()) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
      );
    });
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Aborted');
}
