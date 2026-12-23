import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import { SourceAnimeDetail, SourceEpisode } from '../source/source.types';
import { ProjectionService } from './projection.service';

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `episodes_test_${randomUUID().replaceAll('-', '')}`;

const episode = (number: number): SourceEpisode => ({
  id: `long-${number}`,
  number,
  title: `Episode ${number}`,
  imageUrl: `https://cdn.test/long/${number}.jpg`,
  sourcePath: `/media/long/${number}`,
  publishedAt: new Date(Date.UTC(2020, 0, 1) + number * 86_400_000),
});
const detail = (episodes: SourceEpisode[]): SourceAnimeDetail => ({
  id: 'long',
  slug: 'long',
  title: 'Long series',
  synopsis: 'Synopsis',
  posterUrl: 'https://cdn.test/poster.jpg',
  backdropUrl: 'https://cdn.test/back.jpg',
  category: null,
  genres: [],
  status: 'AIRING',
  startDate: null,
  mature: false,
  alternativeTitle: null,
  trailerUrl: null,
  endDate: null,
  nextEpisodeAt: null,
  episodeCount: episodes.length,
  score: null,
  votes: null,
  episodes,
  relations: [],
});

// The whole detail write (anime, episodes, relations) stays a handful of
// statements however long the series is.
const STATEMENT_BOUND = 15;

describe.skipIf(!testUrl)(
  'detail episodes PostgreSQL integration (isolated schema)',
  () => {
    let admin: Pool;
    let prisma: PrismaService;
    let projection: ProjectionService;
    const statements = async (work: () => Promise<unknown>) => {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        await work();
        return query.mock.calls.length;
      } finally {
        query.mockRestore();
      }
    };
    const stored = async () =>
      new Map(
        (
          await prisma.episode.findMany({ where: { anime: { slug: 'long' } } })
        ).map((row) => [row.sourceId, row]),
      );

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

    it('stores 1,200 episodes and then only their changes in a handful of statements', async () => {
      const first = Array.from({ length: 1_200 }, (_, index) =>
        episode(index + 1),
      );
      const created = await statements(() =>
        projection.upsertDetail(detail(first)),
      );
      expect(created).toBeGreaterThan(0);
      expect(created).toBeLessThanOrEqual(STATEMENT_BOUND);
      const before = await stored();
      expect(before.size).toBe(1_200);
      expect(before.get('long-7')).toMatchObject({
        number: 7,
        title: 'Episode 7',
        imageUrl: 'https://cdn.test/long/7.jpg',
        sourcePath: '/media/long/7',
        publishedAt: first[6].publishedAt,
      });

      await new Promise((done) => setTimeout(done, 20));
      const second = first.slice(0, 1_199).map((entry) => ({ ...entry }));
      second[4].title = 'Renamed';
      second[9].title = null;
      // The source lost a publish time it had given.
      second[5].publishedAt = null;
      second[7].publishedAt = new Date('2026-12-01T10:00:00.000Z');
      // Listed twice: the last one wins.
      second.push({ ...second[8], title: 'Listed twice' });
      second.push(episode(1_201));
      const refreshed = await statements(() =>
        projection.upsertDetail(detail(second)),
      );
      expect(refreshed).toBeLessThanOrEqual(STATEMENT_BOUND);

      const after = await stored();
      // The episode the source dropped is kept, as before.
      expect(after.size).toBe(1_201);
      expect(after.get('long-1200')).toEqual(before.get('long-1200'));
      expect(after.get('long-1201')).toMatchObject({
        number: 1_201,
        title: 'Episode 1201',
      });
      expect(after.get('long-5')?.title).toBe('Renamed');
      expect(after.get('long-6')?.publishedAt).toEqual(first[5].publishedAt);
      expect(after.get('long-8')?.publishedAt).toEqual(
        new Date('2026-12-01T10:00:00.000Z'),
      );
      expect(after.get('long-9')?.title).toBe('Listed twice');
      expect(after.get('long-10')?.title).toBeNull();
      // Changed rows are rewritten, unchanged ones are not.
      for (const id of ['long-5', 'long-8', 'long-9', 'long-10'])
        expect(after.get(id)!.updatedAt.getTime()).toBeGreaterThan(
          before.get(id)!.updatedAt.getTime(),
        );
      for (const id of ['long-1', 'long-6', 'long-7', 'long-1199'])
        expect(after.get(id)).toEqual(before.get(id));
      const changed = [...after.values()].filter(
        (row) =>
          row.updatedAt.getTime() !==
          (before.get(row.sourceId)?.updatedAt.getTime() ?? -1),
      );
      expect(changed.map((row) => row.sourceId).sort()).toEqual([
        'long-10',
        'long-1201',
        'long-5',
        'long-8',
        'long-9',
      ]);
      // Stored as UTC, like Prisma's own writes.
      const lastSeen = after.get('long-1201')!.lastSeenAt.getTime();
      expect(Math.abs(lastSeen - Date.now())).toBeLessThan(60_000);
    }, 30_000);

    it('keeps decimal episode numbers and rewrites only the one that changed', async () => {
      const decimals = (numbers: number[]) => ({
        ...detail(
          numbers.map((number, index) => ({
            ...episode(number),
            id: `decimal-${index}`,
          })),
        ),
        id: 'decimal',
        slug: 'decimal',
      });
      const rows = () =>
        prisma.episode.findMany({
          where: { anime: { slug: 'decimal' } },
          orderBy: { sourceId: 'asc' },
        });
      // 12.5 sits between 12 and 13; 0.1 has no exact binary form.
      await projection.upsertDetail(decimals([12, 12.5, 13, 0.1]));
      const before = await rows();
      expect(before.map((row) => row.number)).toEqual([12, 12.5, 13, 0.1]);

      await new Promise((done) => setTimeout(done, 20));
      await projection.upsertDetail(decimals([12, 12.75, 13, 0.1]));
      const after = await rows();
      expect(after.map((row) => row.number)).toEqual([12, 12.75, 13, 0.1]);
      expect(after[1].id).toBe(before[1].id);
      for (const index of [0, 2, 3])
        expect(after[index]).toEqual(before[index]);
    });

    it('fails the detail write, as before, when two episodes share a number', async () => {
      const clash = [episode(1), { ...episode(2), id: 'other-1', number: 1 }];
      await expect(projection.upsertDetail(detail(clash))).rejects.toThrow();
    });

    it('retries the episode write that PostgreSQL picks to end a deadlock', async () => {
      const other = (number: number) => ({
        ...episode(number),
        id: `deadlock-${number}`,
      });
      const anime = (titles: string[]) => ({
        ...detail(titles.map((title, index) => ({ ...other(index), title }))),
        id: 'deadlock',
        slug: 'deadlock',
      });
      await projection.upsertDetail(anime(['First', 'Second']));
      // Another writer holds the second episode, the batch locks the first
      // and waits; then the other writer wants the first one.
      const writer = await admin.connect();
      try {
        await writer.query(`SET search_path TO "${schema}"`);
        await writer.query('BEGIN');
        await writer.query(
          `UPDATE "Episode" SET "title" = 'Writer' WHERE "sourceId" = 'deadlock-1'`,
        );
        const batch = projection
          .upsertDetail(anime(['Source 0', 'Source 1']))
          .then(
            () => null,
            (error: unknown) => error,
          );
        await new Promise((done) => setTimeout(done, 300));
        // PostgreSQL ends the deadlock by failing the batch, which waited
        // first; the writer goes on.
        await writer.query(
          `UPDATE "Episode" SET "title" = 'Writer' WHERE "sourceId" = 'deadlock-0'`,
        );
        await writer.query('COMMIT');
        const failure = await batch;
        expect(failure).toBeNull();
      } finally {
        writer.release();
      }
      const titles = (
        await prisma.episode.findMany({
          where: { anime: { slug: 'deadlock' } },
          orderBy: { number: 'asc' },
        })
      ).map((row) => row.title);
      expect(titles).toEqual(['Source 0', 'Source 1']);
    }, 15_000);
  },
);
