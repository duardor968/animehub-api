import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import {
  DOWNLOAD_JOB_PURGE_BATCH,
  PURGE_BATCH,
  PurgeScheduler,
} from './purge.scheduler';

const testUrl = process.env.TEST_DATABASE_URL;
const schema = `purge_test_${randomUUID().replaceAll('-', '')}`;
const HOUR = 60 * 60_000;

describe.skipIf(!testUrl)(
  'purge PostgreSQL integration (isolated schema)',
  () => {
    let admin: Pool;
    let prisma: PrismaService;
    let purge: PurgeScheduler;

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
      purge = new PurgeScheduler(config, prisma);
    }, 30_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.end();
      }
    });

    it('deletes only what is past its retention', async () => {
      const now = new Date();
      const ago = (ms: number) => new Date(now.getTime() - ms);
      const anime = await prisma.anime.create({
        data: {
          sourceId: '1',
          slug: 'anime-1',
          title: 'Anime',
          sourceUrl: 'https://animeav1.com/media/anime-1',
          lastSeenAt: now,
          lastFetchedAt: now,
          nextRefreshAt: now,
          episodes: {
            create: {
              sourceId: '1-1',
              number: 1,
              sourcePath: '/media/anime-1/1',
              lastSeenAt: now,
            },
          },
        },
        include: { episodes: true },
      });
      const snapshot = (key: string, kind: 'CATALOG' | 'SCHEDULE', due: Date) =>
        prisma.snapshot.create({
          data: {
            key,
            kind,
            fetchedAt: due,
            nextRefreshAt: due,
            items: { create: { animeId: anime.id, position: 0 } },
          },
        });
      await snapshot('catalog:old', 'CATALOG', ago(25 * HOUR));
      await snapshot('catalog:recent', 'CATALOG', ago(23 * HOUR));
      // The record of the last catalog pass, even when overdue.
      await snapshot('catalog:pass', 'CATALOG', ago(48 * HOUR));
      await snapshot('schedule', 'SCHEDULE', ago(48 * HOUR));

      const job = (
        name: string,
        status: 'COMPLETED' | 'RUNNING',
        expiresAt: Date,
      ) =>
        prisma.downloadJob.create({
          data: {
            animeId: anime.id,
            accessTokenHash: name,
            status,
            requestedAudio: 'SUB',
            providers: ['MEGA'],
            packageName: name,
            totalItems: 1,
            expiresAt,
            items: { create: { episodeId: anime.episodes[0].id } },
          },
        });
      await job('finished', 'COMPLETED', ago(7 * HOUR));
      await job('abandoned', 'RUNNING', ago(7 * HOUR));
      await job('just-expired', 'COMPLETED', ago(HOUR));
      await job('live', 'RUNNING', new Date(now.getTime() + HOUR));

      const device = await prisma.remoteDevice.create({
        data: { name: 'PC', tokenHash: randomUUID() },
      });
      const session = await prisma.remoteSession.create({
        data: { tokenHash: randomUUID() },
      });
      const request = (
        id: string,
        status: 'pending' | 'accepted' | 'cancelled' | 'requires_attention',
        days: number,
      ) =>
        prisma.remoteRequest.create({
          data: {
            id,
            sessionId: session.id,
            deviceId: device.id,
            idempotencyKey: id,
            fingerprint: id,
            animeSlug: 'anime-1',
            episodeNumbers: [1],
            profileId: 'profile',
            profileRevision: 1,
            engine: 'aria2',
            status,
            createdAt: ago(days * 24 * HOUR),
          },
        });
      await request(randomUUID(), 'accepted', 31);
      await request(randomUUID(), 'cancelled', 31);
      await request(randomUUID(), 'requires_attention', 31);
      const waiting = await request(randomUUID(), 'pending', 31);
      const recent = await request(randomUUID(), 'accepted', 29);

      expect(await purge.purge(now)).toEqual({
        snapshots: 1,
        downloadJobs: 2,
        remoteRequests: 3,
      });
      expect(
        (await prisma.snapshot.findMany({ orderBy: { key: 'asc' } })).map(
          ({ key }) => key,
        ),
      ).toEqual(['catalog:pass', 'catalog:recent', 'schedule']);
      expect(await prisma.snapshotItem.count()).toBe(3);
      expect(
        (
          await prisma.downloadJob.findMany({ orderBy: { packageName: 'asc' } })
        ).map(({ packageName }) => packageName),
      ).toEqual(['just-expired', 'live']);
      expect(await prisma.downloadJobItem.count()).toBe(2);
      expect(
        (await prisma.remoteRequest.findMany()).map(({ id }) => id).sort(),
      ).toEqual([waiting.id, recent.id].sort());
      // A second run finds nothing left to delete.
      expect(await purge.purge(now)).toEqual({
        snapshots: 0,
        downloadJobs: 0,
        remoteRequests: 0,
      });
    });

    it('deletes a backlog larger than one batch, cascades included', async () => {
      const now = new Date();
      const old = new Date(now.getTime() - 25 * HOUR);
      const anime = await prisma.anime.create({
        data: {
          sourceId: 'backlog',
          slug: 'anime-backlog',
          title: 'Backlog',
          sourceUrl: 'https://animeav1.com/media/anime-backlog',
          lastSeenAt: now,
          lastFetchedAt: now,
          nextRefreshAt: now,
        },
      });
      const backlog = 2 * PURGE_BATCH + 1;
      const keys = Array.from(
        { length: backlog },
        (_, index) => `catalog:backlog-${index}`,
      );
      await prisma.snapshot.createMany({
        data: keys.map((key) => ({
          key,
          kind: 'CATALOG' as const,
          fetchedAt: old,
          nextRefreshAt: old,
        })),
      });
      const snapshots = await prisma.snapshot.findMany({
        where: { key: { in: keys } },
        select: { id: true },
      });
      await prisma.snapshotItem.createMany({
        data: snapshots.map(({ id }) => ({
          snapshotId: id,
          animeId: anime.id,
          position: 0,
        })),
      });
      const items = await prisma.snapshotItem.count();

      expect((await purge.purge(now)).snapshots).toBe(backlog);
      expect(
        await prisma.snapshot.count({ where: { key: { in: keys } } }),
      ).toBe(0);
      expect(await prisma.snapshotItem.count()).toBe(items - backlog);
    });

    it('deletes download jobs of the longest series a small batch at a time', async () => {
      const now = new Date();
      const episodes = 1_180;
      const backlog = DOWNLOAD_JOB_PURGE_BATCH + 1;
      const anime = await prisma.anime.create({
        data: {
          sourceId: 'longest',
          slug: 'anime-longest',
          title: 'Longest',
          sourceUrl: 'https://animeav1.com/media/anime-longest',
          lastSeenAt: now,
          lastFetchedAt: now,
          nextRefreshAt: now,
          episodes: {
            createMany: {
              data: Array.from({ length: episodes }, (_, index) => ({
                sourceId: `longest-${index}`,
                number: index + 1,
                sourcePath: `/media/anime-longest/${index + 1}`,
                lastSeenAt: now,
              })),
            },
          },
        },
      });
      await prisma.downloadJob.createMany({
        data: Array.from({ length: backlog }, (_, index) => ({
          animeId: anime.id,
          accessTokenHash: `longest-${index}`,
          requestedAudio: 'SUB' as const,
          packageName: 'longest',
          totalItems: episodes,
          expiresAt: new Date(now.getTime() - 7 * HOUR),
        })),
      });
      const items = { job: { animeId: anime.id } };
      await admin.query(
        `INSERT INTO "${schema}"."DownloadJobItem" ("id", "jobId", "episodeId", "updatedAt")
         SELECT gen_random_uuid()::text, j."id", e."id", now()
         FROM "${schema}"."DownloadJob" j
         JOIN "${schema}"."Episode" e ON e."animeId" = j."animeId"
         WHERE j."animeId" = $1`,
        [anime.id],
      );
      expect(await prisma.downloadJobItem.count({ where: items })).toBe(
        backlog * episodes,
      );

      const deleteMany = vi.spyOn(prisma.downloadJob, 'deleteMany');
      expect((await purge.purge(now)).downloadJobs).toBe(backlog);
      expect(deleteMany).toHaveBeenCalledTimes(2);
      expect(await prisma.downloadJobItem.count({ where: items })).toBe(0);
    }, 30_000);
  },
);
