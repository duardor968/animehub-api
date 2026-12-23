import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectionService } from '../projection/projection.service';
import { AnimeDetailFlight } from '../source/anime-detail-flight';
import { AnimeAv1Service } from '../source/animeav1.service';
import type { SourceAnimeSummary, SourceCatalog } from '../source/source.types';
import { CatalogPassScheduler } from './catalog-pass.scheduler';

// The pauses between source requests resolve at once.
vi.mock('node:timers/promises', () => ({
  setTimeout: () => Promise.resolve(),
}));

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `catalog_pass_test_${randomUUID().replaceAll('-', '')}`;
const action = { id: '1', name: 'Acción', slug: 'accion' };
const drama = { id: '2', name: 'Drama', slug: 'drama' };
const tv = { id: '1', name: 'TV Anime', slug: 'tv-anime' };

const listed = (id: string): SourceAnimeSummary => ({
  id,
  slug: `anime-${id}`,
  title: `Anime ${id}`,
  synopsis: `Synopsis ${id}`,
  posterUrl: `https://cdn.test/${id}.jpg`,
  backdropUrl: '',
  category: tv,
  genres: [action, drama],
  status: 'FINISHED',
  startDate: new Date('2024-04-01T00:00:00.000Z'),
  mature: null,
});

describe.skipIf(!testUrl)(
  'catalog pass PostgreSQL integration (isolated schema)',
  () => {
    let admin: Pool;
    let prisma: PrismaService;
    let entries: SourceAnimeSummary[];
    let pass: () => Promise<void>;
    // xmin changes with every write of a row.
    const versions = async () =>
      (
        await admin.query<{ row: string; xmin: string }>(
          `SELECT * FROM (SELECT 'anime:' || "sourceId" AS row, xmin::text FROM "${schema}"."Anime"
           UNION ALL SELECT 'genre-link:' || "animeId" || ':' || "genreId", xmin::text FROM "${schema}"."AnimeGenre"
           UNION ALL SELECT 'genre:' || "slug", xmin::text FROM "${schema}"."Genre"
           UNION ALL SELECT 'category:' || "slug", xmin::text FROM "${schema}"."Category"
           ) AS versions ORDER BY row COLLATE "C"`,
        )
      ).rows;
    const reopen = () =>
      prisma.homeRefreshLease.updateMany({
        data: { expiresAt: new Date(0), nextAttemptAt: new Date(0) },
      });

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
      const config = new ConfigService({
        DATABASE_URL: url.toString(),
        JOBS_ENABLED: 'false',
      });
      prisma = new PrismaService(config);
      entries = ['1', '2', '3'].map(listed);
      const source = {
        getCatalog: (params: URLSearchParams): Promise<SourceCatalog> => {
          const results = params.get('minYear') === '2024' ? entries : [];
          return Promise.resolve({
            results,
            page: 1,
            perPage: 20,
            totalPages: results.length ? 1 : 0,
            totalRecords: results.length,
            categories: [tv],
            genres: [action, drama],
            years: [1990, 2026],
          });
        },
      };
      const projection = new ProjectionService(prisma);
      const scheduler = new CatalogPassScheduler(
        config,
        prisma,
        source as unknown as AnimeAv1Service,
        projection,
        new AnimeDetailFlight(source as unknown as AnimeAv1Service, projection),
      );
      pass = () => scheduler.runDue();
    }, 30_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.end();
      }
    });

    it('rewrites no row on an unchanged pass and only the changed anime after', async () => {
      await pass();
      const first = await versions();
      expect(first.filter(({ row }) => row.startsWith('anime:'))).toHaveLength(
        3,
      );
      expect(
        first.filter(({ row }) => row.startsWith('genre-link:')),
      ).toHaveLength(6);

      await reopen();
      await pass();
      expect(await versions()).toEqual(first);
      expect(
        await prisma.snapshot.count({ where: { key: 'catalog:pass' } }),
      ).toBe(1);

      entries[1] = { ...entries[1], title: 'Renamed', genres: [action] };
      await reopen();
      await pass();
      const after = await versions();
      const changed = after
        .filter(
          ({ row, xmin }) =>
            first.find((before) => before.row === row)?.xmin !== xmin,
        )
        .map(({ row }) => row);
      // The renamed anime is written with its relinked genre and, by
      // upsertAnime, the format and genre it lists; nothing else.
      expect(changed).toEqual([
        'anime:2',
        'category:tv-anime',
        expect.stringMatching(/^genre-link:/),
        'genre:accion',
      ]);
      expect(after).toHaveLength(first.length - 1);
      expect(
        (await prisma.anime.findUniqueOrThrow({ where: { sourceId: '2' } }))
          .title,
      ).toBe('Renamed');
    }, 30_000);
  },
);
