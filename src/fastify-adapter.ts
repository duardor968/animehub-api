import { FastifyAdapter } from '@nestjs/platform-fastify';
import {
  LogController,
  type FastifyInstance,
  type FastifyError,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { API_CACHE_CONTROL } from './common/http-cache';

// Source slugs are full romanized titles and can exceed Fastify's 100-character
// default. Keep a finite bound, shared by runtime, OpenAPI generation and tests.
export const MAX_ROUTE_PARAM_LENGTH = 1024;

/**
 * Parses TRUST_PROXY for Fastify's `trustProxy`, which decides whether
 * `request.ip` (the rate-limit key) is read from X-Forwarded-For. When off, the
 * key is the socket peer: behind a reverse proxy every client shares the
 * proxy's bucket, and every SSR request shares the web server's bucket.
 * Turning it on only helps when each trusted hop sets the header: the web
 * server must send the visitor's IP in X-Forwarded-For on its server-side
 * requests, and TRUST_PROXY must name it (and any proxy in front of the API).
 * Never trust a hop that relays a client-supplied header unchecked, or clients
 * can spoof their address. Prefer addresses over a hop count when browser and
 * SSR requests reach the API through a different number of hops.
 * Unset/"false" → off; "true" → trust every hop; "<n>" → trust n hops;
 * anything else → comma-separated trusted addresses/CIDRs.
 */
export function parseTrustProxy(
  value: string | undefined,
): boolean | string[] | ((address: string, hop: number) => boolean) {
  const normalized = value?.trim() ?? '';
  if (normalized === '' || normalized === 'false') return false;
  if (normalized === 'true') return true;
  if (/^\d+$/.test(normalized)) {
    const hops = Number(normalized);
    return (_address, hop) => hop < hops;
  }
  return normalized
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * A request matched to the liveness route. The container polls it every 30 s:
 * it is kept out of the access log and of the rate limit. Matched by route,
 * not by raw URL, so no other path can pass for it. Readiness queries the
 * database, so it is limited and logged like any other route.
 */
export function isLivenessCheck(request: {
  routeOptions?: { url?: string };
}): boolean {
  return request.routeOptions?.url === '/api/v1/health/live';
}

/**
 * A connection that is answering when the server starts to close is left open
 * by Node once it finishes, up to the 72 s of the keep-alive timeout, and
 * holds the process: close it as soon as it is idle.
 */
function closeConnectionsOnceIdle(fastify: FastifyInstance) {
  let closing = false;
  fastify.addHook('preClose', (done) => {
    closing = true;
    done();
  });
  fastify.addHook('onResponse', (_request, _reply, done) => {
    done();
    // The connection counts as idle after this event.
    if (closing) setImmediate(() => fastify.server.closeIdleConnections());
  });
}

export function createFastifyAdapter(logging = false): FastifyAdapter {
  const adapter = new FastifyAdapter({
    // The router rejects a malformed URL (400) or an over-long parameter (414)
    // before any hook. Replaces Nest's default, which only adds the headers of
    // app.useSecurityHeaders(), not used here.
    frameworkErrors: (
      error: FastifyError,
      _request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      reply.header('Cache-Control', API_CACHE_CONTROL).send(error);
    },
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    routerOptions: { maxParamLength: MAX_ROUTE_PARAM_LENGTH },
    logController: new LogController({
      disableRequestLogging: isLivenessCheck,
    }),
    logger: logging
      ? {
          level: process.env.LOG_LEVEL ?? 'info',
          redact: {
            paths: [
              'req.headers.authorization',
              'req.body.password',
              'req.body.code',
              'res.body.token',
              'res.body.code',
              'res.headers.authorization',
            ],
            censor: '[Redacted]',
          },
        }
      : false,
  });
  // The first hook of every request, before CORS, the rate limit and the
  // not-found handler can answer: no-store unless a public policy replaces it.
  adapter.setOnRequestHook((_request, reply: FastifyReply, done) => {
    reply.header('Cache-Control', API_CACHE_CONTROL);
    done();
  });
  closeConnectionsOnceIdle(adapter.getInstance());
  return adapter;
}
