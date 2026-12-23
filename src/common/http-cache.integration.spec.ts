import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { CATALOG_PASS_KEY } from '../catalog/catalog.service';
import { configureApp } from '../configure-app';
import { createFastifyAdapter } from '../fastify-adapter';
import { SnapshotKind } from '../generated/prisma/enums';
import { HOME_LEASE_KEY, HomeStore } from '../home/home-store';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectionService } from '../projection/projection.service';
import {
  AnimeAv1Service,
  AnimeAv1UnavailableError,
} from '../source/animeav1.service';
import { SOURCE_WAIT_MS } from '../source/source-wait';
import type {
  SourceAnimeDetail,
  SourceAnimeSummary,
} from '../source/source.types';
import { API_CACHE_CONTROL, PUBLIC_CACHE_CONTROL } from './http-cache';

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `cache_test_${randomUUID().replaceAll('-', '')}`;
const DAY_MS = 24 * 60 * 60_000;

const listed = (slug: string): SourceAnimeSummary => ({
  id: slug,
  slug,
  title: slug,
  synopsis: 'Synopsis',
  posterUrl: 'https://cdn.test/poster.jpg',
  backdropUrl: 'https://cdn.test/backdrop.jpg',
  category: null,
  genres: [],
  status: 'FINISHED',
  startDate: null,
  mature: false,
});
const detailed = (slug: string): SourceAnimeDetail => ({
  ...listed(slug),
  genres: [{ id: 'g', name: 'Drama', slug: 'drama' }],
  alternativeTitle: null,
  trailerUrl: null,
  endDate: null,
  nextEpisodeAt: null,
  episodeCount: 1,
  score: null,
  votes: null,
  episodes: [
    {
      id: `${slug}-1`,
      number: 1,
      title: 'Episode 1',
      imageUrl: 'https://cdn.test/episode.jpg',
      sourcePath: `/media/${slug}/1`,
      publishedAt: null,
    },
  ],
  relations: [],
});

/** The whole API over PostgreSQL; only the source is replaced. */
describe.skipIf(!testUrl)('what the running API lets a cache keep', () => {
  let admin: Pool;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let projection: ProjectionService;
  let getDetail: (slug: string) => Promise<SourceAnimeDetail>;

  beforeAll(async () => {
    admin = new Pool({ connectionString: testUrl });
    const connection = await admin.connect();
    try {
      await connection.query(`CREATE SCHEMA "${schema}"`);
      await connection.query(`SET search_path TO "${schema}"`);
      const migrations = resolve('prisma/migrations');
      for (const directory of (await readdir(migrations))
        .filter((name) => /^\d/.test(name))
        .sort()) {
        await connection.query(
          await readFile(
            resolve(migrations, directory, 'migration.sql'),
            'utf8',
          ),
        );
      }
    } finally {
      connection.release();
    }
    const url = new URL(testUrl!);
    url.searchParams.set('schema', schema);
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('JOBS_ENABLED', 'false');
    vi.stubEnv('RATE_LIMIT_MAX', '1000');
    const unavailable = () =>
      Promise.reject(new AnimeAv1UnavailableError('Source status 502'));
    // Imported here: its configuration reads the environment on import.
    const { AppModule } = await import('../app.module.js');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AnimeAv1Service)
      .useValue({
        getAnime: (slug: string) => getDetail(slug),
        getHome: unavailable,
        getSchedule: unavailable,
        getCatalog: unavailable,
      })
      .compile();
    app = module.createNestApplication<NestFastifyApplication>(
      createFastifyAdapter(),
      { logger: false },
    );
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    prisma = app.get(PrismaService);
    projection = app.get(ProjectionService);
  }, 60_000);

  beforeEach(async () => {
    getDetail = () =>
      Promise.reject(new AnimeAv1UnavailableError('Source status 502'));
    await prisma.snapshot.deleteMany();
    await prisma.homeRefreshLease.deleteMany();
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  const get = async (url: string) => {
    const response = await app.inject({ url: `/api/v1${url}` });
    return {
      status: response.statusCode,
      cacheControl: response.headers['cache-control'],
      etag: response.headers.etag,
      body: response.json<{
        data: { genres: unknown[] };
        meta: { stale: boolean; totalRecords: number };
      }>(),
    };
  };
  const notKept = {
    status: 200,
    cacheControl: API_CACHE_CONTROL,
    etag: undefined,
  };

  it('serves a listed anime whose first detail failed as stale and uncacheable, then caches the whole one', async () => {
    const slug = 'never-detailed';
    await projection.upsertAnime(listed(slug));

    const partial = await get(`/anime/${slug}`);
    expect(partial).toMatchObject(notKept);
    expect(partial.body.data.genres).toEqual([]);
    expect(partial.body.meta.stale).toBe(true);

    getDetail = (requested) => Promise.resolve(detailed(requested));
    // A fresh slug: a failed one may be left alone for a while.
    await projection.upsertAnime(listed('detailed-on-demand'));
    const whole = await get('/anime/detailed-on-demand');
    expect(whole.cacheControl).toBe(PUBLIC_CACHE_CONTROL.finishedAnime);
    expect(whole.body.data.genres).toHaveLength(1);
    expect(whole.body.meta.stale).toBe(false);
  });

  it(
    'does the same when the first detail runs late',
    async () => {
      const slug = 'late-detail';
      await projection.upsertAnime(listed(slug));
      getDetail = () => new Promise(() => undefined);

      const partial = await get(`/anime/${slug}`);
      expect(partial).toMatchObject(notKept);
      expect(partial.body.meta.stale).toBe(true);
    },
    SOURCE_WAIT_MS + 10_000,
  );

  it('does not let the episodes of an anime never detailed be kept', async () => {
    const slug = 'listed-with-episode';
    const anime = await projection.upsertAnime(listed(slug));
    await projection.upsertEpisode(anime.id, detailed(slug).episodes[0]);

    expect(await get(`/anime/${slug}/episodes`)).toMatchObject(notKept);
  });

  it('keeps the short public policy for an expired detail being renewed', async () => {
    const slug = 'expired-detail';
    await projection.upsertDetail(detailed(slug));
    await prisma.anime.update({
      where: { slug },
      data: { nextRefreshAt: new Date(Date.now() - 1_000) },
    });

    const detail = await get(`/anime/${slug}`);
    expect(detail.cacheControl).toBe(PUBLIC_CACHE_CONTROL.changingAnime);
    expect(detail.body.meta.stale).toBe(true);
    expect((await get(`/anime/${slug}/episodes`)).cacheControl).toBe(
      PUBLIC_CACHE_CONTROL.changingAnime,
    );
  });

  it('caches a complete home, never one with a missing section or read from memory', async () => {
    const anime = await projection.upsertAnime(listed('on-the-home'));
    const episode = await projection.upsertEpisode(
      anime.id,
      detailed('on-the-home').episodes[0],
    );
    // Someone else holds the refresh: the reads below start no source work.
    await prisma.homeRefreshLease.create({
      data: {
        key: HOME_LEASE_KEY,
        token: 'other',
        expiresAt: new Date(Date.now() + DAY_MS),
        nextAttemptAt: new Date(),
      },
    });
    const section = (key: string, kind: SnapshotKind, episodeId?: string) =>
      projection.replaceSnapshot(
        key,
        kind,
        [{ animeId: anime.id, episodeId }],
        { ttlMinutes: 10 },
      );
    await section('home:featured', SnapshotKind.HOME_FEATURED);
    await section(
      'home:recent-episodes',
      SnapshotKind.HOME_RECENT_EPISODES,
      episode.id,
    );
    expect(await get('/home')).toMatchObject(notKept);

    await section('home:recent-anime', SnapshotKind.HOME_RECENT_ANIME);
    expect((await get('/home')).cacheControl).toBe(PUBLIC_CACHE_CONTROL.home);

    // Every section stored but past its time: whole, so still public.
    await prisma.snapshot.updateMany({
      data: { nextRefreshAt: new Date(Date.now() - 1_000) },
    });
    const expired = await get('/home');
    expect(expired.body.meta.stale).toBe(true);
    expect(expired.cacheControl).toBe(PUBLIC_CACHE_CONTROL.home);

    vi.spyOn(app.get(HomeStore), 'read').mockRejectedValue(new Error('down'));
    const fromMemory = await get('/home');
    expect(fromMemory).toMatchObject(notKept);
    expect(fromMemory.body.meta.stale).toBe(true);
  });

  it('caches the catalog only after a complete pass', async () => {
    await projection.upsertAnime(listed('in-the-catalog'));
    const before = await get('/catalog');
    expect(before).toMatchObject(notKept);
    expect(before.body.meta.totalRecords).toBeGreaterThan(0);

    await projection.replaceSnapshot(
      CATALOG_PASS_KEY,
      SnapshotKind.CATALOG,
      [],
      { ttlMinutes: 24 * 60 },
    );
    expect((await get('/catalog')).cacheControl).toBe(
      PUBLIC_CACHE_CONTROL.catalog,
    );
  });

  it('caches the sitemap only after a complete pass', async () => {
    await projection.upsertAnime(listed('in-the-sitemap'));
    const before = await get('/sitemap/anime');
    expect(before).toMatchObject(notKept);
    expect(before.body.data).not.toHaveLength(0);

    await projection.replaceSnapshot(
      CATALOG_PASS_KEY,
      SnapshotKind.CATALOG,
      [],
      { ttlMinutes: 24 * 60 },
    );
    const after = await get('/sitemap/anime');
    expect(after.cacheControl).toBe(PUBLIC_CACHE_CONTROL.sitemap);
    expect(after.body).toEqual(before.body);
  });

  it('answers 503 with no-store for a schedule never fetched, and caches a stored one', async () => {
    expect(await get('/schedule')).toMatchObject({
      status: 503,
      cacheControl: API_CACHE_CONTROL,
    });
    await projection.replaceSnapshot(
      'schedule:weekly',
      SnapshotKind.SCHEDULE,
      [],
      { ttlMinutes: 15 },
    );
    expect((await get('/schedule')).cacheControl).toBe(
      PUBLIC_CACHE_CONTROL.schedule,
    );
  });

  it('answers an unknown anime with 503 and no-store while the source is down', async () => {
    expect(await get('/anime/unknown')).toMatchObject({
      status: 503,
      cacheControl: API_CACHE_CONTROL,
      etag: undefined,
    });
  });
});
