import { Module, NotFoundException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { AnimeController } from '../anime/anime.controller';
import { AnimeService } from '../anime/anime.service';
import { CatalogController } from '../catalog/catalog.controller';
import { CatalogService } from '../catalog/catalog.service';
import { configureApp } from '../configure-app';
import { DesktopController } from '../desktop/desktop.controller';
import { DesktopService } from '../desktop/desktop.service';
import { DownloadJobsController } from '../downloads/download-jobs.controller';
import { DownloadJobsService } from '../downloads/download-jobs.service';
import { DownloadController } from '../downloads/download.controller';
import { DownloadResolverService } from '../downloads/download-resolver.service';
import { createFastifyAdapter, isLivenessCheck } from '../fastify-adapter';
import { HealthController } from '../health/health.controller';
import { HealthService } from '../health/health.service';
import { HomeController } from '../home/home.controller';
import { HomeService } from '../home/home.service';
import { RemoteController } from '../remote/remote.controller';
import { RemoteService } from '../remote/remote.service';
import { ScheduleController } from '../schedule/schedule.controller';
import { ScheduleService } from '../schedule/schedule.service';
import { SitemapController } from '../sitemap/sitemap.controller';
import { SitemapService } from '../sitemap/sitemap.service';
import {
  matchesIfNoneMatch,
  PUBLIC_CACHE_CONTROL,
  PUBLIC_ROUTES,
  weakEtag,
} from './http-cache';
import { API_CACHE_CONTROL } from './no-store.interceptor';

const configuredOrigin = 'http://localhost:3000';
const otherOrigin = 'https://elsewhere.example';

function summary(slug: string, title = slug) {
  return {
    id: slug,
    slug,
    title,
    synopsis: `${title} `.repeat(40),
    posterUrl: null,
    backdropUrl: null,
    backdropSrcSet: null,
    category: null,
    status: 'FINISHED',
    startDate: null,
    mature: false,
  };
}

// Mutable records behind the stubbed services: a test changes one and expects
// a different ETag.
const state = {
  title: 'One Piece',
  status: 'AIRING',
  stale: false,
};

function animeResponse() {
  return {
    data: {
      ...summary('one-piece', state.title),
      status: state.status,
      genres: [],
      relations: [
        { kind: 'SIDE_STORY', position: 0, anime: summary('one-piece-film') },
        { kind: 'SEQUEL', position: 1, anime: summary('one-piece-2') },
      ],
      incomingRelations: [
        { kind: 'MAIN_STORY', position: 0, anime: summary('one-piece-film') },
        { kind: 'PREQUEL', position: 0, anime: summary('one-piece-2') },
        { kind: 'SPIN_OFF', position: 0, anime: summary('one-piece-spin') },
      ],
    },
    meta: {
      fetchedAt: '2026-12-01T00:00:00.000Z',
      nextRefreshAt: '2026-12-01T00:15:00.000Z',
      stale: state.stale,
    },
  };
}

const freshness = {
  fetchedAt: '2026-12-01T00:00:00.000Z',
  nextRefreshAt: '2026-12-01T00:15:00.000Z',
  stale: false,
};

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
  controllers: [
    HomeController,
    ScheduleController,
    AnimeController,
    CatalogController,
    SitemapController,
    DesktopController,
    HealthController,
    DownloadController,
    DownloadJobsController,
    RemoteController,
  ],
  providers: [
    {
      provide: HomeService,
      useValue: {
        getHome: () =>
          Promise.resolve({
            data: {
              featured: [],
              recentEpisodes: [],
              recentAnime: [summary('a'), summary('b')],
            },
            meta: freshness,
          }),
      },
    },
    {
      provide: ScheduleService,
      useValue: {
        getSchedule: () => Promise.resolve({ data: [], meta: freshness }),
      },
    },
    {
      provide: AnimeService,
      useValue: {
        getAnime: (slug: string) => {
          if (slug !== 'one-piece') throw new NotFoundException();
          return Promise.resolve(animeResponse());
        },
        getEpisodes: (_slug: string, page: number) =>
          Promise.resolve({
            data: [],
            meta: {
              page,
              perPage: 50,
              totalPages: 0,
              totalRecords: 0,
              firstNumber: null,
              lastNumber: null,
            },
          }),
      },
    },
    {
      provide: CatalogService,
      useValue: {
        getCatalog: () =>
          Promise.resolve({ data: [summary('a')], meta: freshness }),
        getSuggestions: () => Promise.resolve({ data: [summary('a')] }),
      },
    },
    {
      provide: SitemapService,
      useValue: {
        getAnime: () =>
          Promise.resolve({
            data: [{ slug: 'a', updatedAt: '2026-10-01T00:00:00.000Z' }],
          }),
      },
    },
    {
      provide: DesktopService,
      useValue: {
        getLatest: () =>
          Promise.resolve({
            data: {
              version: '0.7.1',
              manifests: { win64: null, linuxX64: null },
            },
          }),
      },
    },
    {
      provide: HealthService,
      useValue: {
        live: () => ({ status: 'live' }),
        ready: () => Promise.resolve({ status: 'ready' }),
      },
    },
    {
      provide: DownloadResolverService,
      useValue: { resolve: () => Promise.resolve({ data: {} }) },
    },
    {
      provide: DownloadJobsService,
      useValue: { get: (id: string) => Promise.resolve({ data: { id } }) },
    },
    {
      provide: RemoteService,
      useValue: { devices: () => Promise.resolve({ data: [] }) },
    },
  ],
})
class HttpCacheTestModule {}

const publicGets: [string, string][] = [
  ['/api/v1/home', PUBLIC_CACHE_CONTROL.home],
  ['/api/v1/schedule', PUBLIC_CACHE_CONTROL.schedule],
  ['/api/v1/anime/one-piece', PUBLIC_CACHE_CONTROL.changingAnime],
  [
    '/api/v1/anime/one-piece/episodes?page=2',
    PUBLIC_CACHE_CONTROL.changingAnime,
  ],
  ['/api/v1/catalog?page=1', PUBLIC_CACHE_CONTROL.catalog],
  ['/api/v1/catalog?search=naruto', PUBLIC_CACHE_CONTROL.search],
  ['/api/v1/catalog/suggestions?q=na', PUBLIC_CACHE_CONTROL.search],
  [
    '/api/v1/desktop/releases/latest?channel=stable',
    PUBLIC_CACHE_CONTROL.desktopRelease,
  ],
  ['/api/v1/sitemap/anime', PUBLIC_CACHE_CONTROL.sitemap],
];

describe('public HTTP caching', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    vi.stubEnv('CORS_ORIGINS', configuredOrigin);
    vi.stubEnv('RATE_LIMIT_MAX', '1000');
    app = await NestFactory.create<NestFastifyApplication>(
      HttpCacheTestModule,
      createFastifyAdapter(),
      { logger: false },
    );
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.close();
  });

  afterEach(() => {
    state.title = 'One Piece';
    state.status = 'AIRING';
    state.stale = false;
  });

  it('names only GET routes the API registers', () => {
    const fastify = app.getHttpAdapter().getInstance();
    for (const url of Object.keys(PUBLIC_ROUTES)) {
      expect(fastify.hasRoute({ method: 'GET', url }), url).toBe(true);
    }
  });

  it.each(publicGets)(
    'GET %s answers 200 with its Cache-Control, a weak ETag and CORS for any site',
    async (url, cacheControl) => {
      const response = await app.inject({
        url,
        headers: { origin: otherOrigin },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe(cacheControl);
      expect(response.headers.etag).toBe(weakEtag(response.body));
      expect(response.headers['access-control-allow-origin']).toBe('*');
      expect(String(response.headers.vary ?? '')).not.toMatch(/origin/i);
    },
  );

  it.each(publicGets)(
    'GET %s answers 304 without a body when If-None-Match matches, 200 when it does not',
    async (url) => {
      const first = await app.inject({ url });
      const etag = String(first.headers.etag);

      const notModified = await app.inject({
        url,
        headers: { 'if-none-match': etag, origin: otherOrigin },
      });
      expect(notModified.statusCode).toBe(304);
      expect(notModified.body).toBe('');
      expect(notModified.headers.etag).toBe(etag);
      expect(notModified.headers['cache-control']).toBe(
        first.headers['cache-control'],
      );
      expect(notModified.headers['content-type']).toBeUndefined();
      expect(notModified.headers['access-control-allow-origin']).toBe('*');

      const changed = await app.inject({
        url,
        headers: { 'if-none-match': 'W/"something-else"' },
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.body).toBe(first.body);
    },
  );

  it('answers HEAD with the headers of GET, and a matching HEAD with 200 and no body', async () => {
    const get = await app.inject({ url: '/api/v1/schedule' });
    const head = await app.inject({ method: 'HEAD', url: '/api/v1/schedule' });
    expect(head.statusCode).toBe(200);
    expect(head.headers.etag).toBe(get.headers.etag);
    expect(head.headers['cache-control']).toBe(PUBLIC_CACHE_CONTROL.schedule);

    const conditional = await app.inject({
      method: 'HEAD',
      url: '/api/v1/schedule',
      headers: { 'if-none-match': String(get.headers.etag) },
    });
    expect(conditional.statusCode).toBe(200);
    expect(conditional.headers.etag).toBe(get.headers.etag);
    expect(conditional.body).toBe('');
    expect(conditional.headers['content-length']).toBe(
      String(Buffer.byteLength(get.body)),
    );
  });

  it('changes the ETag when the underlying record changes', async () => {
    const before = await app.inject({ url: '/api/v1/anime/one-piece' });
    state.title = 'One Piece (renamed)';
    const after = await app.inject({
      url: '/api/v1/anime/one-piece',
      headers: { 'if-none-match': String(before.headers.etag) },
    });

    expect(after.statusCode).toBe(200);
    expect(after.headers.etag).not.toBe(before.headers.etag);
    expect(after.json()).toMatchObject({
      data: { title: 'One Piece (renamed)' },
    });
  });

  it('caches a finished anime longer, unless its detail is stale', async () => {
    state.status = 'FINISHED';
    const fresh = await app.inject({ url: '/api/v1/anime/one-piece' });
    state.stale = true;
    const stale = await app.inject({ url: '/api/v1/anime/one-piece' });

    expect(fresh.headers['cache-control']).toBe(
      PUBLIC_CACHE_CONTROL.finishedAnime,
    );
    expect(stale.headers['cache-control']).toBe(
      PUBLIC_CACHE_CONTROL.changingAnime,
    );
  });

  it('keeps no-store and no ETag on errors of public routes', async () => {
    const missing = await app.inject({ url: '/api/v1/anime/unknown' });
    const invalid = await app.inject({ url: '/api/v1/catalog?page=0' });

    for (const response of [missing, invalid]) {
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.headers['cache-control']).toBe(API_CACHE_CONTROL);
      expect(response.headers.etag).toBeUndefined();
    }
  });

  it('keeps no-store, no ETag and the configured CORS origins on private routes', async () => {
    const requests = [
      { method: 'GET' as const, url: '/api/v1/download-jobs/job-1' },
      {
        method: 'POST' as const,
        url: '/api/v1/anime/one-piece/downloads/resolve',
        payload: { episodeNumbers: [1], audio: 'SUB', providers: ['MEGA'] },
      },
      { method: 'GET' as const, url: '/api/v1/remote/devices' },
      { method: 'GET' as const, url: '/api/v1/health/live' },
    ];
    for (const request of requests) {
      const allowed = await app.inject({
        ...request,
        headers: { origin: configuredOrigin, authorization: 'Bearer x' },
      });
      const other = await app.inject({
        ...request,
        headers: { origin: otherOrigin, authorization: 'Bearer x' },
      });

      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers['cache-control']).toBe(API_CACHE_CONTROL);
      expect(allowed.headers.etag).toBeUndefined();
      expect(allowed.headers['access-control-allow-origin']).toBe(
        configuredOrigin,
      );
      expect(String(allowed.headers.vary)).toMatch(/origin/i);
      expect(other.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('compresses JSON above 1 KB with br or gzip under one ETag, and leaves small bodies alone', async () => {
    const url = '/api/v1/anime/one-piece';
    const plain = await app.inject({ url });
    const br = await app.inject({
      url,
      headers: { 'accept-encoding': 'br, gzip' },
    });
    const gzip = await app.inject({
      url,
      headers: { 'accept-encoding': 'gzip' },
    });

    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(br.headers['content-encoding']).toBe('br');
    expect(gzip.headers['content-encoding']).toBe('gzip');
    expect(brotliDecompressSync(br.rawPayload).toString()).toBe(plain.body);
    expect(gunzipSync(gzip.rawPayload).toString()).toBe(plain.body);
    expect(br.rawPayload.length).toBeLessThan(plain.rawPayload.length / 2);
    expect(new Set([plain, br, gzip].map((r) => r.headers.etag)).size).toBe(1);
    expect(String(br.headers.vary)).toMatch(/accept-encoding/i);

    const notModified = await app.inject({
      url,
      headers: {
        'accept-encoding': 'br',
        'if-none-match': String(plain.headers.etag),
      },
    });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.rawPayload.length).toBe(0);
    expect(String(notModified.headers.vary)).toMatch(/accept-encoding/i);

    const small = await app.inject({
      url: '/api/v1/health/live',
      headers: { 'accept-encoding': 'br, gzip' },
    });
    expect(small.headers['content-encoding']).toBeUndefined();
  });
});

describe('health checks and the rate limit', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    vi.stubEnv('RATE_LIMIT_MAX', '5');
    app = await NestFactory.create<NestFastifyApplication>(
      HttpCacheTestModule,
      createFastifyAdapter(),
      { logger: false },
    );
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.close();
  });

  it('keeps only the liveness check out of the rate limit', async () => {
    const statuses = new Set<number>();
    for (let call = 0; call < 12; call += 1) {
      const response = await app.inject({ url: '/api/v1/health/live' });
      statuses.add(response.statusCode);
      expect(response.headers['x-ratelimit-limit']).toBeUndefined();
    }
    expect([...statuses]).toEqual([200]);

    // The same quota still applies to every other route.
    const limited = [];
    for (let call = 0; call < 6; call += 1) {
      limited.push(
        (await app.inject({ url: '/api/v1/remote/devices' })).statusCode,
      );
    }
    expect(limited.at(-1)).toBe(429);
  });

  it('limits readiness, which queries the database', async () => {
    const statuses = [];
    for (let call = 0; call < 6; call += 1) {
      const response = await app.inject({
        url: '/api/v1/health/ready',
        remoteAddress: '203.0.113.9',
      });
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('liveness check matching', () => {
  it('matches the liveness route by route, never by raw URL', () => {
    const matches = (url?: string) =>
      isLivenessCheck({ routeOptions: { url } });
    expect(matches('/api/v1/health/live')).toBe(true);
    expect(matches('/api/v1/health/ready')).toBe(false);
    expect(matches('/api/v1/home')).toBe(false);
    // Unmatched URLs (404) have no route.
    expect(matches()).toBe(false);
    expect(isLivenessCheck({})).toBe(false);
  });
});

describe('If-None-Match', () => {
  const etag = weakEtag('{"data":[]}');

  it('uses the weak comparison over a list, and * matches anything', () => {
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch(etag.slice(2), etag)).toBe(true);
    expect(matchesIfNoneMatch(`W/"a", ${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch('*', etag)).toBe(true);
    expect(matchesIfNoneMatch('W/"a", "b"', etag)).toBe(false);
    expect(matchesIfNoneMatch('', etag)).toBe(false);
    expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
  });
});
