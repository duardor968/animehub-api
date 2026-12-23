import { createHash } from 'node:crypto';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteOptions,
} from 'fastify';

/** Picks the Cache-Control of a successful response from its body and request. */
export type CachePolicy = (body: unknown, request: FastifyRequest) => string;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Set on public GET routes only (see registerHttpCache). */
    publicCache?: CachePolicy;
    /** Route-level options of @fastify/cors, merged over its global ones. */
    cors?: { origin: string };
  }
}

/**
 * Shared caches (Cloudflare) keep each answer for s-maxage and may serve it
 * stale while they revalidate; browsers keep it for max-age. Every public
 * answer carries a weak ETag, so revalidating costs a 304 without a body.
 */
export const PUBLIC_CACHE_CONTROL = {
  home: 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
  schedule: 'public, max-age=60, s-maxage=180, stale-while-revalidate=300',
  /** A finished anime whose detail is fresh: it rarely changes. */
  finishedAnime:
    'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
  /** Airing, upcoming or stale details, and every episode page. */
  changingAnime: 'public, max-age=60, s-maxage=180, stale-while-revalidate=300',
  catalog: 'public, max-age=120, s-maxage=600, stale-while-revalidate=3600',
  search: 'public, max-age=120, s-maxage=900, stale-while-revalidate=1800',
  desktopRelease:
    'public, max-age=300, s-maxage=300, stale-while-revalidate=3600',
  sitemap: 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400',
} as const;

const fixed =
  (value: string): CachePolicy =>
  () =>
    value;

function animePolicy(body: unknown): string {
  const response = body as {
    data?: { status?: unknown };
    meta?: { stale?: unknown };
  } | null;
  return response?.data?.status === 'FINISHED' && response.meta?.stale === false
    ? PUBLIC_CACHE_CONTROL.finishedAnime
    : PUBLIC_CACHE_CONTROL.changingAnime;
}

function catalogPolicy(_body: unknown, request: FastifyRequest): string {
  const { search } = request.query as { search?: unknown };
  return typeof search === 'string' && search.trim()
    ? PUBLIC_CACHE_CONTROL.search
    : PUBLIC_CACHE_CONTROL.catalog;
}

/**
 * The public GET routes, by their full Fastify route URL. Any other route keeps
 * the API-wide `no-store` (NoStoreInterceptor) and the configured CORS origins:
 * a route missing here fails closed.
 */
export const PUBLIC_ROUTES: Readonly<Record<string, CachePolicy>> = {
  '/api/v1/home': fixed(PUBLIC_CACHE_CONTROL.home),
  '/api/v1/schedule': fixed(PUBLIC_CACHE_CONTROL.schedule),
  '/api/v1/anime/:slug': animePolicy,
  // An episode page does not say whether its anime is finished.
  '/api/v1/anime/:slug/episodes': fixed(PUBLIC_CACHE_CONTROL.changingAnime),
  '/api/v1/catalog': catalogPolicy,
  '/api/v1/catalog/suggestions': fixed(PUBLIC_CACHE_CONTROL.search),
  '/api/v1/desktop/releases/latest': fixed(PUBLIC_CACHE_CONTROL.desktopRelease),
  '/api/v1/sitemap/anime': fixed(PUBLIC_CACHE_CONTROL.sitemap),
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
 * `304 Not Modified` when If-None-Match matches. Registered before the routes,
 * and before compression so that the ETag hashes the uncompressed body.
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
      // Errors keep no-store: a cache must never keep a 404 or a 503.
      if (policy && reply.statusCode === 200) {
        reply.header('Cache-Control', policy(payload, request));
      }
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
        done(null, payload);
        return;
      }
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
