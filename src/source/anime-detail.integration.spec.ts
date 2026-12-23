import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { stringify } from 'devalue';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { AnimeModule } from '../anime/anime.module';
import { AnimeService } from '../anime/anime.service';
import { HomeModule } from '../home/home.module';
import { HomeService } from '../home/home.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectionModule } from '../projection/projection.module';
import { ProjectionService } from '../projection/projection.service';
import { AnimeAv1Service } from './animeav1.service';
import { SourceModule } from './source.module';
import type { SourceAnimeDetail } from './source.types';

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `anime_detail_test_${randomUUID().replaceAll('-', '')}`;

const detail = (
  slug: string,
  changes: Partial<SourceAnimeDetail> = {},
): SourceAnimeDetail => ({
  id: `src-${slug}`,
  slug,
  title: slug,
  synopsis: 'Synopsis',
  posterUrl: 'https://cdn.test/poster.jpg',
  backdropUrl: 'https://cdn.test/back.jpg',
  category: null,
  genres: [],
  status: 'FINISHED',
  startDate: null,
  mature: false,
  alternativeTitle: null,
  trailerUrl: null,
  endDate: null,
  nextEpisodeAt: null,
  episodeCount: 0,
  score: null,
  votes: null,
  episodes: [],
  relations: [],
  ...changes,
});

const route = (data: unknown) =>
  new Response(
    JSON.stringify({
      type: 'data',
      nodes: [{ type: 'data', data: JSON.parse(stringify(data)) as unknown }],
    }),
  );

/** Rejects when the work takes longer than a person would notice. */
const promptly = <T>(work: Promise<T>) =>
  Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('held up')), 2_500).unref();
    }),
  ]);

// The real module graph and database; only AnimeAV1 is a fake, at fetch.
describe.skipIf(!testUrl)(
  'anime details end to end (PostgreSQL, isolated schema)',
  () => {
    let admin: Pool;
    let moduleRef: TestingModule;
    let anime: AnimeService;
    let prisma: PrismaService;
    let projection: ProjectionService;
    /** Slugs of the details asked upstream, in order. */
    let asked: string[];
    /** How AnimeAV1 answers a detail; without an entry it never does. */
    let answers: Map<string, () => Response>;
    /** The episodes AnimeAV1's home lists. */
    let latestEpisodes: unknown[];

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
    }, 30_000);

    afterAll(async () => {
      if (!admin) return;
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    });

    beforeEach(async () => {
      asked = [];
      answers = new Map();
      latestEpisodes = [];
      vi.spyOn(global, 'fetch').mockImplementation((input, init) => {
        const { pathname } = new URL(input as string);
        const slug = /^\/media\/([^/]+)\/__data\.json$/.exec(pathname)?.[1];
        if (!slug) {
          return Promise.resolve(
            route({ featured: [], latestEpisodes, latestMedia: [] }),
          );
        }
        asked.push(slug);
        const answer = answers.get(slug);
        if (answer) return Promise.resolve(answer());
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        });
      });
      const url = new URL(testUrl!);
      url.searchParams.set('schema', schema);
      moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [
              () => ({
                DATABASE_URL: url.toString(),
                JOBS_ENABLED: 'false',
                ANIMEAV1_BASE_URL: 'https://source.test',
              }),
            ],
          }),
          PrismaModule,
          SourceModule,
          ProjectionModule,
          AnimeModule,
          HomeModule,
        ],
      }).compile();
      anime = moduleRef.get(AnimeService);
      prisma = moduleRef.get(PrismaService);
      projection = moduleRef.get(ProjectionService);
    });

    afterEach(async () => {
      await moduleRef.close();
      await admin.query(`TRUNCATE "${schema}"."Anime" CASCADE`);
    });

    const media = (slug: string) =>
      route({
        media: {
          id: `src-${slug}`,
          slug,
          title: slug,
          status: 0,
          episodes: [],
        },
      });

    it('lets home and a new anime through while dozens of related titles get no answer', async () => {
      await projection.upsertDetail(
        detail('franchise', {
          relations: Array.from({ length: 40 }, (_, index) => ({
            kind: 'OTHER' as const,
            anime: detail(`part-${index}`),
          })),
        }),
      );
      answers.set('new-anime', () => media('new-anime'));

      const page = await anime.getAnime('franchise');
      expect(page.data.relations).toHaveLength(40);
      await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0));
      // Seen again and again, the queue does not grow.
      await anime.getAnime('franchise');

      await expect(
        promptly(moduleRef.get(AnimeAv1Service).getHome()),
      ).resolves.toMatchObject({ featured: [] });
      await expect(
        promptly(anime.getAnime('new-anime')),
      ).resolves.toMatchObject({ data: { slug: 'new-anime' } });
      expect(asked.filter((slug) => slug.startsWith('part-'))).toHaveLength(2);
    }, 20_000);

    it('details every related title once, skipping one detailed meanwhile', async () => {
      const parts = ['part-a', 'part-b', 'part-c', 'part-d'];
      await projection.upsertDetail(
        detail('saga', {
          relations: parts.map((slug) => ({
            kind: 'OTHER' as const,
            anime: detail(slug),
          })),
        }),
      );
      let release!: () => void;
      const gate = new Promise<void>((done) => (release = done));
      const original = projection.upsertDetail.bind(projection);
      vi.spyOn(projection, 'upsertDetail').mockImplementation(
        async (source) => {
          await gate;
          return original(source);
        },
      );
      for (const slug of parts) answers.set(slug, () => media(slug));

      await anime.getAnime('saga');
      await vi.waitFor(() => expect(asked).toEqual(['part-a', 'part-b']));
      // Another process details the last one while it waits its turn.
      await original(detail('part-d'));
      release();
      await vi.waitFor(async () =>
        expect(
          await prisma.anime.count({ where: { detailFetchedAt: null } }),
        ).toBe(0),
      );
      await anime.getAnime('saga');

      expect(asked).toEqual(['part-a', 'part-b', 'part-c']);
    }, 20_000);

    it('answers 503, not an empty list, for episodes nobody has fetched yet', async () => {
      await projection.upsertAnime(detail('listed'));
      answers.set('listed', () => new Response(null, { status: 500 }));

      // The first fetch fails; then the anime is cooling down.
      for (let request = 0; request < 2; request++) {
        await expect(anime.getEpisodes('listed', 1)).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
      }
      expect(new Set(asked)).toEqual(new Set(['listed']));

      // Fetched and without episodes: that is an answer.
      await projection.upsertDetail(detail('empty'));
      await expect(anime.getEpisodes('empty', 1)).resolves.toMatchObject({
        data: [],
        meta: { totalRecords: 0 },
      });
    }, 20_000);

    it('serves one anime whatever the case of its slug, and asks the source with its own spelling', async () => {
      await projection.upsertDetail(detail('one-piece'));
      for (const slug of ['One-Piece', ' one-piece ', 'ONE-PIECE']) {
        await expect(anime.getAnime(slug)).resolves.toMatchObject({
          data: { slug: 'one-piece' },
        });
        await expect(anime.getEpisodes(slug, 1)).resolves.toBeDefined();
        await expect(anime.ensureAnime(slug)).resolves.toMatchObject({
          title: 'one-piece',
        });
      }
      expect(asked).toEqual([]);

      // The one mixed-case slug of the source; in lowercase it answers 404.
      await projection.upsertDetail(detail('Castlevania'));
      await prisma.anime.update({
        where: { slug: 'Castlevania' },
        data: { nextRefreshAt: new Date(0) },
      });
      answers.set('Castlevania', () => media('Castlevania'));
      for (const slug of ['Castlevania', 'castlevania']) {
        await expect(anime.getAnime(slug)).resolves.toMatchObject({
          data: { slug: 'Castlevania' },
        });
      }
      await vi.waitFor(async () =>
        expect(
          (
            await prisma.anime.findUniqueOrThrow({
              where: { slug: 'Castlevania' },
            })
          ).nextRefreshAt.getTime(),
        ).toBeGreaterThan(Date.now()),
      );
      expect(asked).toEqual(['Castlevania']);

      // LIKE wildcards do not match another anime.
      answers.set('one%25', () => new Response(null, { status: 404 }));
      await expect(anime.getAnime('one%')).rejects.toThrow('Anime not found.');
    }, 20_000);

    it('finds a slug asked before it is stored, whoever typed another spelling first', async () => {
      const missing = () => new Response(null, { status: 404 });
      answers.set('Castlevania', () => media('Castlevania'));
      answers.set('castlevania', missing);
      answers.set('One-Piece', missing);
      answers.set('one-piece', () => media('one-piece'));

      // Two people at once; the source has only the second one's spelling.
      const [lowercase, exact] = await Promise.allSettled([
        anime.getAnime('castlevania'),
        anime.getAnime('Castlevania'),
      ]);
      expect(exact).toMatchObject({
        status: 'fulfilled',
        value: { data: { slug: 'Castlevania' } },
      });
      if (lowercase.status === 'rejected')
        expect(lowercase.reason).toBeInstanceOf(NotFoundException);
      // One request each, or only the right one when it came first.
      expect(['Castlevania', 'castlevania,Castlevania']).toContain(
        asked.join(),
      );
      // Stored, it is found whatever the case.
      await expect(anime.getAnime('castlevania')).resolves.toMatchObject({
        data: { slug: 'Castlevania' },
      });

      asked = [];
      await expect(anime.getEpisodes('One-Piece', 1)).resolves.toMatchObject({
        meta: { totalRecords: 0 },
      });
      expect(asked).toEqual(['One-Piece', 'one-piece']);
    }, 20_000);

    it('shows a new episode of an airing series at the next home refresh, though its detail is fresh', async () => {
      const slug = 'airing';
      const page = (count: number) => ({
        id: `src-${slug}`,
        slug,
        title: slug,
        status: 2,
        episodesCount: count,
        episodes: Array.from({ length: count }, (_, index) => ({
          id: `ep-${index + 1}`,
          number: index + 1,
        })),
      });
      answers.set(slug, () => route({ media: page(3) }));
      await anime.getAnime(slug);
      const before = await anime.getAnime(slug);
      expect(before.data).toMatchObject({ status: 'AIRING', episodeCount: 3 });
      expect(before.meta.stale).toBe(false);
      expect(asked).toEqual([slug]);

      // Published after that fetch.
      await new Promise((done) => setTimeout(done, 5));
      answers.set(slug, () => route({ media: page(4) }));
      latestEpisodes = [
        {
          id: 'ep-4',
          number: 4,
          publishedAt: new Date().toISOString(),
          media: { id: `src-${slug}`, slug, title: slug },
        },
      ];
      await moduleRef.get(HomeService).refreshIfDue();
      const [detailed, episodes] = await Promise.all([
        anime.getAnime(slug),
        anime.getEpisodes(slug, 1),
      ]);

      expect(detailed.data.episodeCount).toBe(4);
      expect(episodes.meta).toMatchObject({ totalRecords: 4, lastNumber: 4 });
      expect(asked).toEqual([slug, slug]);
    }, 20_000);
  },
);
