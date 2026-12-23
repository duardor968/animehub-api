import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import { AnimeService } from '../anime/anime.service';
import { AnimeDetailFlight } from '../source/anime-detail-flight';
import { AnimeAv1Service } from '../source/animeav1.service';
import { SourceAnimeDetail } from '../source/source.types';
import { ProjectionService } from './projection.service';
import { DetailRefreshScheduler } from './detail-refresh.scheduler';

// The scheduler's pauses resolve at once.
vi.mock('node:timers/promises', () => ({
  setTimeout: () => Promise.resolve(),
}));

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `relations_test_${randomUUID().replaceAll('-', '')}`;
const detail = (slug: string): SourceAnimeDetail => ({
  id: slug,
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
});

describe.skipIf(!testUrl)(
  'detail refresh PostgreSQL integration (isolated schema)',
  () => {
    let admin: Pool;
    let prisma: PrismaService;
    let projection: ProjectionService;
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
      prisma = new PrismaService(
        new ConfigService({ DATABASE_URL: url.toString() }),
      );
      projection = new ProjectionService(prisma);
    }, 30_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.end();
      }
    });

    it('discovers new→old for never fetched titles, preserves old→new, and keeps unrelated titles separate', async () => {
      const old = detail('old-finished');
      const other = detail('other-franchise');
      await projection.upsertDetail(old);
      await projection.upsertDetail(other);
      const newer = detail('new-season');
      newer.relations = [
        { kind: 'PREQUEL', anime: old },
        { kind: 'SIDE_STORY', anime: other },
      ];
      const unrelated = detail('unrelated');
      // Listed but never fetched in detail.
      for (const entry of [newer, unrelated])
        await projection.upsertAnime(entry);
      const source = {
        getAnime: vi.fn((slug: string) =>
          Promise.resolve(slug === newer.slug ? newer : unrelated),
        ),
      };
      const flight = new AnimeDetailFlight(
        source as unknown as AnimeAv1Service,
        projection,
      );
      const worker = new DetailRefreshScheduler(
        new ConfigService({ JOBS_ENABLED: 'false' }),
        prisma,
        flight,
      );
      await worker.refreshDue();
      const api = new AnimeService(prisma, flight);
      const storedOld = await api.getAnime(old.slug);
      expect(storedOld.data.relations).toEqual([]);
      expect(storedOld.data.incomingRelations).toMatchObject([
        { kind: 'PREQUEL', anime: { slug: newer.slug } },
      ]);
      expect(
        (await api.getAnime(other.slug)).data.incomingRelations,
      ).toMatchObject([{ kind: 'SIDE_STORY', anime: { slug: newer.slug } }]);
      expect((await api.getAnime(unrelated.slug)).data).toMatchObject({
        relations: [],
        incomingRelations: [],
      });
      expect(source.getAnime.mock.calls.map(([slug]) => slug).sort()).toEqual(
        [newer.slug, unrelated.slug].sort(),
      );
      // A source-authored reverse edge is retained separately, never synthesized.
      old.relations = [{ kind: 'SEQUEL', anime: newer }];
      await projection.upsertDetail(old);
      expect((await api.getAnime(old.slug)).data.relations).toMatchObject([
        { kind: 'SEQUEL', anime: { slug: newer.slug } },
      ]);
      await worker.refreshDue();
      expect(source.getAnime).toHaveBeenCalledTimes(2);
    }, 15_000);

    it('asks for an airing series 4 times a day however visited, and for an overdue premiere hourly for 6 hours, then every 6', async () => {
      const HOUR = 60 * 60_000;
      const start = new Date('2026-12-23T00:00:00.000Z').getTime();
      vi.useFakeTimers({ toFake: ['Date'], now: start });
      try {
        const premiere: SourceAnimeDetail = {
          ...detail('overdue-premiere'),
          status: 'UPCOMING',
          nextEpisodeAt: new Date(start),
        };
        const airing: SourceAnimeDetail = {
          ...detail('visited-airing'),
          status: 'AIRING',
        };
        const asked: Record<string, number[]> = {
          [premiere.slug]: [],
          [airing.slug]: [],
        };
        const source = {
          getAnime: (slug: string) => {
            asked[slug].push((Date.now() - start) / HOUR);
            return Promise.resolve(slug === airing.slug ? airing : premiere);
          },
        };
        const storing: Promise<unknown>[] = [];
        const store = {
          upsertDetail: (entry: SourceAnimeDetail) => {
            const stored = projection.upsertDetail(entry);
            storing.push(stored);
            return stored;
          },
          markNotFound: vi.fn(),
        };
        const flight = new AnimeDetailFlight(
          source as unknown as AnimeAv1Service,
          store as unknown as ProjectionService,
        );
        const worker = new DetailRefreshScheduler(
          new ConfigService({ JOBS_ENABLED: 'false' }),
          prisma,
          flight,
        );
        const api = new AnimeService(prisma, flight);
        for (const entry of [premiere, airing])
          await projection.upsertDetail(entry);

        for (let at = start; at < start + 48 * HOUR; at += HOUR / 12) {
          vi.setSystemTime(at);
          await worker.refreshDue();
          await api.getAnime(airing.slug);
          await api.getEpisodes(airing.slug, 1);
          await api.getEpisodes(premiere.slug, 1);
          await new Promise((done) => setImmediate(done));
          await Promise.all(storing.splice(0));
          await new Promise((done) => setImmediate(done));
        }

        expect(asked[airing.slug]).toEqual([6, 12, 18, 24, 30, 36, 42]);
        expect(asked[premiere.slug]).toEqual([
          1, 2, 3, 4, 5, 11, 17, 23, 29, 35, 41, 47,
        ]);
      } finally {
        vi.useRealTimers();
      }
    }, 90_000);

    it('keeps the last graph and freshness when a replacement fails', async () => {
      const owner = detail('rollback-owner');
      const target = detail('rollback-target');
      const edge = { kind: 'PREQUEL' as const, anime: target };
      owner.relations = [edge];
      await projection.upsertDetail(owner);
      const before = await prisma.anime.findUniqueOrThrow({
        where: { slug: owner.slug },
      });
      owner.relations = [edge, edge]; // Violates the source/target/kind uniqueness constraint.
      await expect(projection.upsertDetail(owner)).rejects.toThrow();
      expect(
        await prisma.animeRelation.count({
          where: { sourceAnimeId: before.id },
        }),
      ).toBe(1);
      const after = await prisma.anime.findUniqueOrThrow({
        where: { slug: owner.slug },
      });
      expect(after.detailFetchedAt).toEqual(before.detailFetchedAt);
      expect(after.contentHash).toBe(before.contentHash);
    });
  },
);
