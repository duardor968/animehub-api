import { createHash } from 'node:crypto';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteOptions,
} from 'fastify';
import type { AnimeChangesResponseDto, AnimeResponseDto } from './contracts';
import type { DesktopReleaseResponseDto } from '../desktop/desktop.dto';

/**
 * Picks the Cache-Control of a successful response from its body and request;
 * null when the answer lacks something and must not be kept.
 */
export type CachePolicy = (
  body: unknown,
  request: FastifyRequest,
) => string | null;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Set on public GET routes only (see registerHttpCache). */
    publicCache?: CachePolicy;
    /** Route-level options of @fastify/cors, merged over its global ones. */
    cors?: { origin: string };
  }
}

/** Every response leaves with it unless a public policy replaces it. */
export const API_CACHE_CONTROL = 'private, no-store, max-age=0';

/**
 * What belongs to the visitor who asked, not to the answer: a shared cache
 * would hand it to everyone else.
 */
const VISITOR_HEADERS = [
  'X-RateLimit-Limit',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  'X-Request-Id',
];

const PARTIAL = Symbol('partial answer');

/**
 * Marks an answer that lacks data the API does not have yet, or that replaces
 * one it could not read: it is served, but never cached. The mark survives
 * spreading the response and is not serialized.
 */
export function partialIf<T extends object>(partial: boolean, response: T): T {
  return partial ? { ...response, [PARTIAL]: true } : response;
}

function isPartial(body: unknown): boolean {
  return typeof body === 'object' && body !== null && PARTIAL in body;
}

/**
 * Shared caches (Cloudflare) keep each answer for s-maxage and may serve it
 * stale while they revalidate; browsers keep it for max-age. Every public
 * answer carries a weak ETag, so revalidating costs a 304 without a body.
 */
export const PUBLIC_CACHE_CONTROL = {
  home: 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
  schedule: 'public, max-age=60, s-maxage=180, stale-while-revalidate=300',
  /** A finished anime, fresh and with its related titles whole: it rarely changes. */
  finishedAnime:
    'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
  /** Airing, upcoming or stale details, and every episode page. */
  changingAnime: 'public, max-age=60, s-maxage=180, stale-while-revalidate=300',
  /** An older copy only tells its client to ask from an earlier moment. */
  changes: 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
  catalog: 'public, max-age=120, s-maxage=600, stale-while-revalidate=3600',
  search: 'public, max-age=120, s-maxage=900, stale-while-revalidate=1800',
  desktopRelease:
    'public, max-age=300, s-maxage=300, stale-while-revalidate=300',
  sitemap: 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400',
} as const;

/**
 * GET /anime/changes answers from any moment, but only these are shared: one
 * copy each half hour, whoever asks.
 */
export const CHANGES_STEP_MS = 30 * 60_000;

const fixed =
  (value: string): CachePolicy =>
  () =>
    value;

function animePolicy(body: unknown): string {
  const { data, meta } = body as AnimeResponseDto;
  // A related title gets its synopsis when it is detailed on its own, which
  // this very visit may have started: the page is not settled until then.
  const settled =
    data.status === 'FINISHED' &&
    !meta.stale &&
    data.relations.every(({ anime }) => anime.synopsis !== null);
  return settled
    ? PUBLIC_CACHE_CONTROL.finishedAnime
    : PUBLIC_CACHE_CONTROL.changingAnime;
}

function changesPolicy(body: unknown): string | null {
  const { since } = (body as AnimeChangesResponseDto).meta;
  return Date.parse(since) % CHANGES_STEP_MS === 0
    ? PUBLIC_CACHE_CONTROL.changes
    : null;
}

function catalogPolicy(body: unknown, request: FastifyRequest): string | null {
  const { search } = request.query as { search?: unknown };
  if (typeof search === 'string' && search.trim()) {
    return PUBLIC_CACHE_CONTROL.search;
  }
  // Before the first complete pass the listing holds only the anime other
  // pages happened to store; CatalogService then reports a zero lifetime.
  const { meta } = body as {
    meta: { fetchedAt: string; nextRefreshAt: string };
  };
  return meta.fetchedAt === meta.nextRefreshAt
    ? null
    : PUBLIC_CACHE_CONTROL.catalog;
}

function desktopReleasePolicy(body: unknown): string | null {
  const { manifests } = (body as DesktopReleaseResponseDto).data;
  // A null envelope is a signed manifest that could not be downloaded: the
  // client cannot update until the next sync fills it in.
  return [manifests.win64, manifests.linuxX64].some(
    (entry) => entry?.envelope === null,
  )
    ? null
    : PUBLIC_CACHE_CONTROL.desktopRelease;
}

function sitemapPolicy(body: unknown): string | null {
  // Nothing stored yet: an empty sitemap must not last a day.
  return (body as { data: unknown[] }).data.length
    ? PUBLIC_CACHE_CONTROL.sitemap
    : null;
}

/**
 * The public GET routes, by their full Fastify route URL. Any other route keeps
 * the API-wide `no-store` and the configured CORS origins: a route missing here
 * fails closed.
 */
export const PUBLIC_ROUTES: Readonly<Record<string, CachePolicy>> = {
  '/api/v1/home': fixed(PUBLIC_CACHE_CONTROL.home),
  '/api/v1/schedule': fixed(PUBLIC_CACHE_CONTROL.schedule),
  '/api/v1/anime/changes': changesPolicy,
  '/api/v1/anime/:slug': animePolicy,
  // An episode page does not say whether its anime is finished.
  '/api/v1/anime/:slug/episodes': fixed(PUBLIC_CACHE_CONTROL.changingAnime),
  '/api/v1/catalog': catalogPolicy,
  '/api/v1/catalog/suggestions': fixed(PUBLIC_CACHE_CONTROL.search),
  '/api/v1/desktop/releases/latest': desktopReleasePolicy,
  '/api/v1/sitemap/anime': sitemapPolicy,
};

/** Weak validator of a serialized body: it changes whenever a byte does. */
export function weakEtag(payload: string | Buffer): string {
  return `W/"${createHash('sha256').update(payload).digest('base64url')}"`;
}

/** If-None-Match uses the weak comparison (RFC 9110, 13.1.2). */
export function matchesIfNoneMatch(
  header: string | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  const opaque = etag.replace(/^W\//, '');
  return header
    .split(',')
    .map((candidate) => candidate.trim())
    .some(
      (candidate) =>
        candidate === '*' || candidate.replace(/^W\//, '') === opaque,
    );
}

function isReadMethod(method: RouteOptions['method']): boolean {
  const methods = Array.isArray(method) ? method : [method];
  return methods.every((name) => name === 'GET' || name === 'HEAD');
}

/**
 * Public GET routes: `Access-Control-Allow-Origin: *` without `Vary: Origin`
 * (one cached copy for every site), their Cache-Control and a weak ETag, with
 * `304 Not Modified` when If-None-Match matches, and nothing of the visitor
 * who asked. Every other answer is `no-store`; the adapter already sets it on
 * those that end before these hooks (see createFastifyAdapter). Registered
 * before the routes, and before compression so that the ETag hashes the
 * uncompressed body.
 */
export function registerHttpCache(fastify: FastifyInstance): void {
  fastify.addHook('onRoute', (route) => {
    const policy = PUBLIC_ROUTES[route.url];
    if (!policy || !isReadMethod(route.method)) return;
    // A route-level `cors` merges over the global options of @fastify/cors;
    // a static '*' origin sets no Vary header.
    route.config = {
      ...route.config,
      cors: { origin: '*' },
      publicCache: policy,
    };
  });

  fastify.addHook(
    'preSerialization',
    (request: FastifyRequest, reply: FastifyReply, payload: unknown, done) => {
      const policy = request.routeOptions.config.publicCache;
      // Errors and partial answers keep no-store.
      const cacheControl =
        policy && reply.statusCode === 200 && !isPartial(payload)
          ? policy(payload, request)
          : null;
      if (cacheControl) reply.header('Cache-Control', cacheControl);
      done(null, payload);
    },
  );

  fastify.addHook(
    'onSend',
    (request: FastifyRequest, reply: FastifyReply, payload: unknown, done) => {
      if (
        !request.routeOptions.config.publicCache ||
        reply.statusCode !== 200 ||
        !String(reply.getHeader('Cache-Control')).startsWith('public') ||
        (typeof payload !== 'string' && !Buffer.isBuffer(payload))
      ) {
        // Also undoes a public policy when serializing then failed, and the
        // `public, max-age=0` of the docs' static files.
        reply.header('Cache-Control', API_CACHE_CONTROL);
        done(null, payload);
        return;
      }
      for (const name of VISITOR_HEADERS) reply.removeHeader(name);
      const etag = weakEtag(payload);
      reply.header('ETag', etag);
      // The body may be compressed for this request and not for another; a
      // 304 must declare the same Vary as its 200 (RFC 9110, 15.4.5).
      const vary = reply.getHeader('Vary');
      if (!vary) reply.header('Vary', 'Accept-Encoding');
      else if (!/accept-encoding|\*/i.test(String(vary))) {
        reply.header('Vary', `${String(vary)}, Accept-Encoding`);
      }
      // HEAD already answers without a body, and Fastify's HEAD handler would
      // give a 304 a Content-Length of 0, which RFC 9110 forbids: a matching
      // HEAD keeps its 200, which RFC 9110 allows (13.1.2 says SHOULD).
      if (
        request.method === 'GET' &&
        matchesIfNoneMatch(request.headers['if-none-match'], etag)
      ) {
        reply.code(304);
        reply.removeHeader('Content-Type');
        reply.removeHeader('Content-Length');
        done(null, null);
        return;
      }
      done(null, payload);
    },
  );
}
