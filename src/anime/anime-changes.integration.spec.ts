import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { vi } from 'vitest';
import {
  API_CACHE_CONTROL,
  CHANGES_STEP_MS,
  PUBLIC_CACHE_CONTROL,
} from '../common/http-cache';
import type { AnimeChangesResponseDto } from '../common/contracts';
import { configureApp } from '../configure-app';
import { createFastifyAdapter } from '../fastify-adapter';
import { HomeStore } from '../home/home-store';
import { PrismaService } from '../prisma/prisma.service';
import {
  latestEpisodeUpdate,
  ProjectionService,
} from '../projection/projection.service';
import type {
  SourceAnimeDetail,
  SourceAnimeSummary,
  SourceEpisode,
  SourceHome,
} from '../source/source.types';
import {
  AnimeService,
  CHANGES_MAX_ANIME,
  CHANGES_WINDOW_DAYS,
} from './anime.service';

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `changes_test_${randomUUID().replaceAll('-', '')}`;

const episode = (slug: string, number: number): SourceEpisode => ({
  id: `${slug}-${number}`,
  number,
  title: null,
  imageUrl: `https://cdn.test/${slug}/${number}.jpg`,
  sourcePath: `/media/${slug}/${number}`,
  publishedAt: null,
});
const summary = (slug: string): SourceAnimeSummary => ({
  id: slug,
  slug,
  title: slug,
  synopsis: 'Synopsis',
  posterUrl: `https://cdn.test/${slug}/poster.jpg`,
  backdropUrl: `https://cdn.test/${slug}/back.jpg`,
  category: { id: 'c-1', name: 'TV Anime', slug: 'tv-anime' },
  genres: [
    { id: 'g-1', name: 'Acción', slug: 'accion' },
    { id: 'g-2', name: 'Drama', slug: 'drama' },
  ],
  status: 'AIRING',
  startDate: new Date('2026-10-01T00:00:00.000Z'),
  mature: false,
});
const detail = (slug: string): SourceAnimeDetail => ({
  ...summary(slug),
  alternativeTitle: 'Other title',
  trailerUrl: null,
  endDate: null,
  nextEpisodeAt: new Date('2026-12-30T00:00:00.000Z'),
  episodeCount: 12,
  score: 7,
  votes: 100,
  episodes: [episode(slug, 1), episode(slug, 2)],
  relations: [],
});
/** What the source's relations carry of an anime: no status, no synopsis. */
const related = (slug: string): SourceAnimeSummary => ({
  ...summary(slug),
  synopsis: null,
  category: null,
  genres: [],
  status: 'UNKNOWN',
  mature: null,
});

describe.skipIf(!testUrl)('GET /anime/changes over PostgreSQL', () => {
  let admin: Pool;
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let projection: ProjectionService;
  let store: HomeStore;
  let service: AnimeService;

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
    vi.stubEnv('ANIMEAV1_BASE_URL', 'http://127.0.0.1:9');
    // Imported here: its configuration reads the environment on import.
    const { AppModule } = await import('../app.module.js');
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(
      createFastifyAdapter(),
      { logger: false },
    );
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    prisma = app.get(PrismaService);
    projection = app.get(ProjectionService);
    store = app.get(HomeStore);
    service = app.get(AnimeService);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  const changedAt = async (slug: string) =>
    (
      await prisma.anime.findUniqueOrThrow({
        where: { slug },
        select: { changedAt: true },
      })
    ).changedAt.getTime();
  /** Which of these anime a write moved. */
  const moved = async (slugs: string[], write: () => Promise<unknown>) => {
    const before = await Promise.all(slugs.map(changedAt));
    await write();
    const after = await Promise.all(slugs.map(changedAt));
    after.forEach((time, index) =>
      expect(time).toBeGreaterThanOrEqual(before[index]),
    );
    return slugs.filter((_, index) => after[index] > before[index]);
  };
  const moves = async (slug: string, write: () => Promise<unknown>) =>
    (await moved([slug], write)).length === 1;
  const publishHome = async (home: Partial<SourceHome>) => {
    await prisma.homeRefreshLease.deleteMany();
    const lease = await store.acquire();
    return store.publish(
      { featured: [], recentEpisodes: [], recentAnime: [], ...home },
      'full',
      lease!,
      new AbortController().signal,
      Date.now() + 20_000,
    );
  };

  it('moves with each thing a detail changes, and not without a change', async () => {
    const base = detail('fields');
    await projection.upsertDetail(base);
    const store = (change: Partial<SourceAnimeDetail>) => () =>
      projection.upsertDetail(Object.assign(base, change));

    expect(await moves('fields', store({}))).toBe(false);
    const changes: Partial<SourceAnimeDetail>[] = [
      { title: 'New title' },
      { synopsis: 'New synopsis' },
      { alternativeTitle: 'New other title' },
      { posterUrl: 'https://cdn.test/new-poster.jpg' },
      { backdropUrl: 'https://cdn.test/new-back.jpg' },
      { trailerUrl: 'https://www.youtube.com/watch?v=x' },
      { status: 'FINISHED' },
      { startDate: new Date('2026-10-02T00:00:00.000Z') },
      { endDate: new Date('2026-12-23T00:00:00.000Z') },
      { nextEpisodeAt: null },
      { episodeCount: 13 },
      { mature: true },
      { category: { id: 'c-2', name: 'Película', slug: 'pelicula' } },
      { genres: base.genres.slice(0, 1) },
      { genres: [...base.genres] },
      { episodes: [...base.episodes, episode('fields', 3)] },
      { episodes: [{ ...episode('fields', 1), title: 'Named' }] },
    ];
    for (const change of changes) {
      expect([change, await moves('fields', store(change))]).toEqual([
        change,
        true,
      ]);
      // The same detail again.
      expect([change, await moves('fields', store({}))]).toEqual([
        change,
        false,
      ]);
    }
    expect(await moves('fields', store({ score: 9, votes: 5_000 }))).toBe(
      false,
    );
  }, 30_000);

  it('moves both ends of a relation that appears, changes kind or goes', async () => {
    const owner = detail('owner');
    const slugs = ['owner', 'one', 'two', 'three'];
    for (const slug of slugs) await projection.upsertDetail(detail(slug));
    const relate = (...edges: [string, 'SEQUEL' | 'PREQUEL'][]) =>
      moved(slugs, () => {
        owner.relations = edges.map(([slug, kind]) => ({
          kind,
          anime: related(slug),
        }));
        return projection.upsertDetail(owner);
      });

    expect(await relate(['one', 'SEQUEL'])).toEqual(['owner', 'one']);
    expect(await relate(['one', 'SEQUEL'])).toEqual([]);
    expect(await relate(['one', 'SEQUEL'], ['two', 'SEQUEL'])).toEqual([
      'owner',
      'two',
    ]);
    expect(await relate(['one', 'PREQUEL'], ['two', 'SEQUEL'])).toEqual([
      'owner',
      'one',
    ]);
    // Their order shows only in the list of the anime they start from.
    expect(await relate(['two', 'SEQUEL'], ['one', 'PREQUEL'])).toEqual([
      'owner',
    ]);
    expect(await relate(['two', 'SEQUEL'], ['three', 'PREQUEL'])).toEqual([
      'owner',
      'one',
      'three',
    ]);
    expect(await relate()).toEqual(['owner', 'two', 'three']);
    const { data } = await service.getAnime('owner');
    expect(data.relations).toEqual([]);
  }, 30_000);

  it('moves with what home publishes and not when it publishes the same', async () => {
    const slugs = ['home-featured', 'home-episode', 'home-new'];
    for (const slug of slugs) await projection.upsertDetail(detail(slug));
    const home = {
      featured: [summary('home-featured')],
      recentAnime: [{ ...summary('home-new'), genres: [] }],
      recentEpisodes: [
        {
          anime: related('home-episode'),
          episode: {
            ...episode('home-episode', 3),
            publishedAt: new Date('2026-12-23T17:45:52.720Z'),
          },
        },
      ],
    };
    expect(await moved(slugs, () => publishHome(home))).toEqual([
      'home-episode',
    ]);
    expect(await moved(slugs, () => publishHome(home))).toEqual([]);
    home.featured[0].synopsis = 'Rewritten';
    home.recentAnime[0].title = 'Renamed';
    expect(await moved(slugs, () => publishHome(home))).toEqual([
      'home-featured',
      'home-new',
    ]);
  });

  it('keeps one publish time when the schedule and home read different ones', async () => {
    const slug = 'two-times';
    const anime = await projection.upsertDetail(detail(slug));
    const created = new Date('2026-12-23T13:38:21.415Z');
    const published = new Date('2026-12-23T13:39:26.036Z');
    const schedule = async () => {
      await projection.upsertEpisode(anime.id, {
        ...episode(slug, 3),
        publishedAt: created,
      });
      await prisma.anime.updateMany(latestEpisodeUpdate(anime.id, created));
    };
    const home = () =>
      publishHome({
        recentEpisodes: [
          {
            anime: related(slug),
            episode: { ...episode(slug, 3), publishedAt: published },
          },
        ],
      });

    expect(await moves(slug, schedule)).toBe(true);
    expect(await moves(slug, schedule)).toBe(false);
    expect(await moves(slug, home)).toBe(true);
    expect(await moves(slug, schedule)).toBe(false);
    expect(await moves(slug, home)).toBe(false);
    // The detail gives none.
    expect(await moves(slug, () => projection.upsertDetail(detail(slug)))).toBe(
      false,
    );
    const stored = await prisma.episode.findUniqueOrThrow({
      where: { sourceId: `${slug}-3` },
    });
    expect(stored.publishedAt).toEqual(published);
  });

  it('keeps what the detail says when a listing confuses upcoming and paused', async () => {
    const slug = 'overdue';
    const premiere = {
      ...detail(slug),
      status: 'UPCOMING' as const,
      episodes: [],
    };
    await projection.upsertDetail(premiere);
    const listed = { ...summary(slug), status: 'PAUSED' as const };
    expect(await moves(slug, () => projection.upsertAnime(listed))).toBe(false);
    // Its detail decides, and a listing still pauses any other.
    expect(
      await moves(slug, () =>
        projection.upsertDetail({
          ...premiere,
          status: 'PAUSED',
          episodes: [episode(slug, 1)],
        }),
      ),
    ).toBe(true);
    // Nor does one without a start date undo that pause.
    expect(
      await moves(slug, () =>
        projection.upsertAnime({ ...summary(slug), status: 'UPCOMING' }),
      ),
    ).toBe(false);
    await projection.upsertDetail(detail('running'));
    expect(
      await moves('running', () =>
        projection.upsertAnime({ ...summary('running'), status: 'PAUSED' }),
      ),
    ).toBe(true);
  });

  it('moves when the source loses an anime, a listing brings it back or a genre is renamed', async () => {
    const slug = 'lost';
    await projection.upsertDetail(detail(slug));
    expect(await moves(slug, () => projection.markNotFound(slug))).toBe(false);
    expect(await moves(slug, () => projection.markNotFound(slug))).toBe(true);
    expect(await moves(slug, () => projection.markNotFound(slug))).toBe(false);
    // As the catalog pass does.
    const listed = summary(slug);
    expect(await moves(slug, () => projection.upsertAnime(listed))).toBe(true);
    expect(await moves(slug, () => projection.upsertAnime(listed))).toBe(false);

    const rename = (name: string) => () =>
      prisma.genre.update({ where: { slug: 'drama' }, data: { name } });
    expect(await moves(slug, rename('Drama'))).toBe(false);
    expect(await moves(slug, rename('Dramático'))).toBe(true);
    expect(
      await moves(slug, () =>
        prisma.category.update({
          where: { slug: 'tv-anime' },
          data: { name: 'Serie' },
        }),
      ),
    ).toBe(true);
  });

  const answer = async (since: string) => {
    const response = await app.inject({
      url: '/api/v1/anime/changes',
      query: { since },
    });
    return { response, body: response.json<AnimeChangesResponseDto>() };
  };
  const rounded = () =>
    new Date(
      Math.floor(Date.now() / CHANGES_STEP_MS) * CHANGES_STEP_MS,
    ).toISOString();

  it('lists from an inclusive since, the oldest change first', async () => {
    for (const slug of ['first', 'second', 'third']) {
      await projection.upsertAnime(summary(slug));
    }
    const since = new Date(await changedAt('second')).toISOString();
    const { body } = await answer(since);
    expect(body.meta).toMatchObject({ since, complete: true });
    expect(body.data.map(({ slug }) => slug)).toEqual(['second', 'third']);
    expect(body.data[0]).toEqual({
      slug: 'second',
      changedAt: since,
      latestEpisodePublishedAt: null,
      status: 'AIRING',
    });
  });

  it('shares only the answers from a half hour, with a validator', async () => {
    const since = rounded();
    const shared = await answer(since);
    expect(shared.response.statusCode).toBe(200);
    expect(shared.response.headers).toMatchObject({
      'cache-control': PUBLIC_CACHE_CONTROL.changes,
      'access-control-allow-origin': '*',
    });
    expect(shared.response.headers).not.toHaveProperty('x-ratelimit-limit');
    expect(Date.parse(shared.body.meta.until) % CHANGES_STEP_MS).toBe(0);
    const again = await app.inject({
      url: '/api/v1/anime/changes',
      query: { since },
      headers: { 'if-none-match': String(shared.response.headers.etag) },
    });
    expect(again.statusCode).toBe(304);

    const exact = await answer(
      new Date(Date.parse(since) - 1_000).toISOString(),
    );
    expect(exact.response.statusCode).toBe(200);
    expect(exact.response.headers['cache-control']).toBe(API_CACHE_CONTROL);
    expect(exact.response.headers).not.toHaveProperty('etag');
  });

  it.each([
    undefined,
    '',
    'yesterday',
    '2026-12-23',
    '2026-12-23T12:00:00',
    '2026-02-30T12:00:00Z',
    '2026-12-23T12:00:00 01:00',
    'future',
  ])('answers 400 to since=%s', async (since) => {
    const response = await app.inject({
      url: '/api/v1/anime/changes',
      query:
        since === undefined
          ? {}
          : {
              since:
                since === 'future'
                  ? new Date(Date.now() + CHANGES_STEP_MS).toISOString()
                  : since,
            },
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain(
      'application/problem+json',
    );
    expect(response.headers['cache-control']).toBe(API_CACHE_CONTROL);
  });

  it('names a copy with asOf without changing the answer', async () => {
    const slug = 'as-of';
    await projection.upsertDetail(detail(slug));
    for (const path of [`/anime/${slug}`, `/anime/${slug}/episodes`]) {
      const plain = await app.inject({ url: `/api/v1${path}` });
      const named = await app.inject({
        url: `/api/v1${path}`,
        query: { asOf: new Date(await changedAt(slug)).toISOString() },
      });
      expect(named.statusCode).toBe(200);
      expect(named.payload).toBe(plain.payload);
      expect(named.headers['cache-control']).toBe(
        plain.headers['cache-control'],
      );
    }
  });

  it('pages the newest episodes first with order=desc', async () => {
    const slug = 'long';
    await projection.upsertDetail({
      ...detail(slug),
      episodes: Array.from({ length: 120 }, (_, index) =>
        episode(slug, index + 1),
      ),
    });
    const page = async (query: Record<string, string>) => {
      const response = await app.inject({
        url: `/api/v1/anime/${slug}/episodes`,
        query,
      });
      return {
        status: response.statusCode,
        payload: response.payload,
        body: response.json<{ data: { number: number }[]; meta: object }>(),
      };
    };
    const ascending = await page({});
    expect((await page({ order: 'asc' })).payload).toBe(ascending.payload);
    const newest = await page({ order: 'desc' });
    expect(newest.body.meta).toEqual(ascending.body.meta);
    expect(newest.body.data.map(({ number }) => number)).toEqual(
      Array.from({ length: 50 }, (_, index) => 120 - index),
    );
    const last = await page({ order: 'desc', page: '3' });
    expect(last.body.data.at(-1)?.number).toBe(1);
    expect(last.body.data).toHaveLength(20);
    expect((await page({ order: 'newest' })).status).toBe(400);
  });

  const moment = () => service['settledMoment']();
  /** A writer's transaction held open, as a slow one would be. */
  const held = async (work: (client: PoolClient) => Promise<void>) => {
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      await work(client);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  };

  it('does not settle a moment while a write from before it is uncommitted', async () => {
    const slug = 'late-commit';
    await projection.upsertAnime(summary(slug));
    const before = await changedAt(slug);
    await held(async (client) => {
      await client.query(
        `UPDATE "Anime" SET "title" = 'Late' WHERE "slug" = $1`,
        [slug],
      );
      const { rows } = await client.query<{ changedAt: string }>(
        `SELECT "changedAt"::text || 'Z' AS "changedAt" FROM "Anime" WHERE "slug" = $1`,
        [slug],
      );
      const written = Date.parse(rows[0].changedAt);
      expect(written).toBeGreaterThan(before);
      const { now, settled } = await moment();
      expect(now.getTime()).toBeGreaterThanOrEqual(written);
      expect(settled.getTime()).toBeLessThanOrEqual(written);
      // Not seen yet, and the next question still reaches it.
      expect((await answer(new Date(written).toISOString())).body.data).toEqual(
        [],
      );
      await client.query('COMMIT');
      const { body } = await answer(settled.toISOString());
      expect(body.data).toContainEqual(
        expect.objectContaining({
          slug,
          changedAt: new Date(written).toISOString(),
        }),
      );
      // Other specs may hold transactions of their own for a while.
      await vi.waitFor(
        async () =>
          expect((await moment()).settled.getTime()).toBeGreaterThan(written),
        { timeout: 30_000, interval: 50 },
      );
    });
  }, 40_000);

  it('stamps the changes of one anime in the order they commit', async () => {
    const slug = 'ordered';
    await projection.upsertAnime(summary(slug));
    await held(async (client) => {
      await client.query(
        `UPDATE "Anime" SET "title" = 'First' WHERE "slug" = $1`,
        [slug],
      );
      const { rows } = await client.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      const second = projection.upsertAnime({
        ...summary(slug),
        title: 'Second',
      });
      await vi.waitFor(
        async () => {
          const waiting = await admin.query(
            'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
            [rows[0].pid],
          );
          expect(waiting.rowCount).toBe(1);
        },
        { timeout: 5_000, interval: 20 },
      );
      await client.query('COMMIT');
      const first = await changedAt(slug);
      await second;
      const stored = await prisma.anime.findUniqueOrThrow({ where: { slug } });
      expect(stored.title).toBe('Second');
      // Read after the first commit: the second may already be in it.
      expect(stored.changedAt.getTime()).toBeGreaterThanOrEqual(first);
      expect(stored.changedAt.getTime()).toBeGreaterThan(
        stored.createdAt.getTime(),
      );
    });
  }, 15_000);

  it('lets home finish when a relation change crosses it', async () => {
    const [low, high] = [
      await projection.upsertDetail(detail('cross-a')),
      await projection.upsertDetail(detail('cross-b')),
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    const owner = detail(low.slug);
    owner.relations = [{ kind: 'SEQUEL', anime: related(high.slug) }];
    const gate = await admin.connect();
    const lock = `hashtextextended('animehub:relations:${low.id}', 0)`;
    try {
      // Holds the replacement after it stored its targets, until home has
      // stored the first of its anime.
      await gate.query(`SELECT pg_advisory_lock(${lock})`);
      const blocked = async (pid: number) => {
        await vi.waitFor(
          async () => {
            const { rowCount } = await admin.query(
              'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
              [pid],
            );
            expect(rowCount).toBe(1);
          },
          { timeout: 5_000, interval: 10 },
        );
      };
      const pidOf = async (client: PoolClient) =>
        (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
      const refresh = projection.upsertDetail(owner);
      await blocked(await pidOf(gate));
      await held(async (home) => {
        const touch = (id: string) =>
          home.query(
            `UPDATE "Anime" SET "lastSeenAt" = now() WHERE "id" = $1`,
            [id],
          );
        await touch(high.id);
        await gate.query(`SELECT pg_advisory_unlock(${lock})`);
        await blocked(await pidOf(home));
        await touch(low.id);
        await home.query('COMMIT');
      });
      await expect(refresh).resolves.toBeDefined();
      const { data } = await service.getAnime(low.slug);
      expect(data.relations.map(({ anime }) => anime.slug)).toEqual([
        high.slug,
      ]);
    } finally {
      await gate.query('SELECT pg_advisory_unlock_all()');
      gate.release();
    }
  }, 20_000);

  it('says it is incomplete past its window or with too many anime', async () => {
    const old = await answer(
      new Date(
        Math.floor(Date.now() / CHANGES_STEP_MS) * CHANGES_STEP_MS -
          CHANGES_WINDOW_DAYS * 86_400_000 -
          CHANGES_STEP_MS,
      ).toISOString(),
    );
    expect(old.body).toMatchObject({ data: [], meta: { complete: false } });
    expect(old.response.headers['cache-control']).toBe(
      PUBLIC_CACHE_CONTROL.changes,
    );

    const { now } = await moment();
    const add = (from: number, to: number) =>
      admin.query(
        `INSERT INTO "${schema}"."Anime" ("id", "sourceId", "slug", "title", "sourceUrl", "lastSeenAt", "lastFetchedAt", "nextRefreshAt", "updatedAt")
         SELECT 'many-' || n, 'many-' || n, 'many-' || n, 'Many', '', now(), now(), now(), now()
         FROM generate_series($1::int, $2::int) AS n`,
        [from, to],
      );
    await add(1, CHANGES_MAX_ANIME);
    const full = await answer(now.toISOString());
    expect(full.body.meta.complete).toBe(true);
    expect(full.body.data).toHaveLength(CHANGES_MAX_ANIME);
    await add(CHANGES_MAX_ANIME + 1, CHANGES_MAX_ANIME + 1);
    const over = await answer(now.toISOString());
    expect(over.body).toMatchObject({ data: [], meta: { complete: false } });
    expect(Date.parse(over.body.meta.until)).toBeLessThanOrEqual(Date.now());
  });
});
