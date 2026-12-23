import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { AnimeModule } from '../anime/anime.module';
import { AnimeService } from '../anime/anime.service';
import { CatalogModule } from '../catalog/catalog.module';
import { CatalogPassScheduler } from '../catalog/catalog-pass.scheduler';
import { CatalogService } from '../catalog/catalog.service';
import { HomeModule } from '../home/home.module';
import { HomeService } from '../home/home.service';
import { HomeStore } from '../home/home-store';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { DetailRefreshScheduler } from '../projection/detail-refresh.scheduler';
import { ProjectionModule } from '../projection/projection.module';
import { ProjectionService } from '../projection/projection.service';
import { ScheduleModule } from '../schedule/schedule.module';
import { ScheduleService } from '../schedule/schedule.service';
import { AnimeDetailFlight } from './anime-detail-flight';
import { AnimeAv1Service } from './animeav1.service';
import { SourceModule } from './source.module';
import type { SourceAnimeDetail } from './source.types';

const pause = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('node:timers/promises', () => ({ setTimeout: pause }));

function sampleDetail(slug: string): SourceAnimeDetail {
  return {
    id: `src-${slug}`,
    slug,
    title: `Title ${slug}`,
    synopsis: 'Synopsis',
    posterUrl: 'https://cdn.test/poster.jpg',
    backdropUrl: 'https://cdn.test/backdrop.jpg',
    category: null,
    genres: [],
    status: 'AIRING',
    startDate: null,
    mature: false,
    alternativeTitle: null,
    trailerUrl: null,
    endDate: null,
    nextEpisodeAt: null,
    episodeCount: 12,
    score: null,
    votes: null,
    episodes: [],
    relations: [],
  };
}

describe('AnimeDetailFlight shared single-flight', () => {
  it('shares one upstream source.getAnime call across concurrent callers from two different services', async () => {
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    const source = {
      getAnime: vi.fn(
        () =>
          new Promise<SourceAnimeDetail>((resolve) => {
            resolveSource = resolve;
          }),
      ),
      getCatalog: vi.fn(),
    };
    const flight = new AnimeDetailFlight(source as unknown as AnimeAv1Service);

    let stored = false;
    const animeRow = {
      id: 'db-1',
      sourceId: 'src-one-piece',
      slug: 'one-piece',
      title: 'Title one-piece',
      synopsis: 'Synopsis',
      posterUrl: 'https://cdn.test/poster.jpg',
      backdropUrl: 'https://cdn.test/backdrop.jpg',
      status: 'AIRING',
      category: null,
      genres: [],
      incomingRelations: [],
      outgoingRelations: [],
      startDate: null,
      endDate: null,
      nextEpisodeAt: null,
      episodeCount: 12,
      score: null,
      votes: null,
      alternativeTitle: null,
      trailerUrl: null,
      mature: false,
      availability: 'AVAILABLE',
      detailFetchedAt: new Date(),
      lastFetchedAt: new Date(),
      nextRefreshAt: new Date(Date.now() + 15 * 60_000),
    };
    const prisma = {
      anime: {
        findUnique: vi.fn(() => Promise.resolve(stored ? animeRow : null)),
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ slug: 'one-piece' }])
          .mockResolvedValue([]),
      },
    };
    const projection = {
      upsertDetail: vi.fn(() => {
        stored = true;
        return Promise.resolve(animeRow);
      }),
      markNotFound: vi.fn(),
    };

    const animeService = new AnimeService(
      prisma as unknown as PrismaService,
      projection as unknown as ProjectionService,
      source as unknown as AnimeAv1Service,
      flight,
    );
    const scheduler = new DetailRefreshScheduler(
      new ConfigService({ JOBS_ENABLED: 'false' }),
      prisma as unknown as PrismaService,
      source as unknown as AnimeAv1Service,
      projection as unknown as ProjectionService,
      flight,
    );

    const reqFromAnimeService = animeService.getAnime('one-piece');
    const reqFromScheduler = scheduler.refreshDue();
    await vi.waitFor(() => expect(source.getAnime).toHaveBeenCalledTimes(1));

    resolveSource(sampleDetail('one-piece'));
    const [response] = await Promise.all([
      reqFromAnimeService,
      reqFromScheduler,
    ]);

    expect(response.data.slug).toBe('one-piece');
    expect(source.getAnime).toHaveBeenCalledTimes(1);
  });

  it('shares one upstream source.getAnime call between CatalogService and AnimeService', async () => {
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    const detail = sampleDetail('shared-slug');
    const source = {
      getAnime: vi.fn(
        () =>
          new Promise<SourceAnimeDetail>((resolve) => {
            resolveSource = resolve;
          }),
      ),
      getCatalog: vi.fn().mockResolvedValue({
        results: [detail],
        page: 1,
        perPage: 20,
        totalPages: 1,
        totalRecords: 1,
        categories: [],
        genres: [],
        years: [1990, 2026],
      }),
    };
    const flight = new AnimeDetailFlight(source as unknown as AnimeAv1Service);
    const snapshot = {
      items: [{ anime: { ...detail, sourceId: detail.id } }],
      fetchedAt: new Date(),
      nextRefreshAt: new Date(Date.now() + 60_000),
      totalPages: 1,
      totalRecords: 1,
    };
    let detailed = false;
    const prisma = {
      snapshot: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValue(snapshot),
      },
      anime: {
        findUnique: vi.fn(() =>
          Promise.resolve({
            id: 'db-shared',
            title: detail.title,
            availability: 'AVAILABLE',
            detailFetchedAt: detailed ? new Date() : null,
            nextRefreshAt: new Date(Date.now() + 60_000),
          }),
        ),
        aggregate: vi.fn().mockResolvedValue({
          _min: { startDate: null },
          _max: { startDate: null },
        }),
      },
      category: { findMany: vi.fn().mockResolvedValue([]) },
      genre: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const projection = {
      findStored: vi.fn().mockResolvedValue(new Map()),
      upsertAnime: vi.fn(),
      upsertDetail: vi.fn(() => {
        detailed = true;
        return Promise.resolve({ id: 'db-shared' });
      }),
      replaceSnapshot: vi.fn().mockResolvedValue({}),
      markNotFound: vi.fn(),
    };

    const catalogService = new CatalogService(
      new ConfigService({ DATABASE_URL: 'postgresql://user@localhost/db' }),
      prisma as unknown as PrismaService,
      projection as unknown as ProjectionService,
      source as unknown as AnimeAv1Service,
      flight,
    );
    const animeService = new AnimeService(
      prisma as unknown as PrismaService,
      projection as unknown as ProjectionService,
      source as unknown as AnimeAv1Service,
      flight,
    );

    const catalogPromise = catalogService.getCatalog({
      page: 1,
      search: 'shared',
    });
    const ensurePromise = animeService.ensureAnime('shared-slug');
    await vi.waitFor(() => expect(source.getAnime).toHaveBeenCalledTimes(1));

    resolveSource(detail);
    const [catalogResp, ensured] = await Promise.all([
      catalogPromise,
      ensurePromise,
    ]);

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    expect(catalogResp.data[0].slug).toBe('shared-slug');
    expect(ensured).toEqual({ id: 'db-shared', title: detail.title });
  });

  it('detaches an aborted caller without cancelling other waiters, and aborts upstream once all callers abort', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    const source = {
      getAnime: vi.fn((_slug: string, signal?: AbortSignal) => {
        capturedSignal = signal;
        return new Promise<SourceAnimeDetail>((resolve, reject) => {
          resolveSource = resolve;
          signal?.addEventListener(
            'abort',
            () => reject(new Error('upstream aborted')),
            { once: true },
          );
        });
      }),
    };
    const flight = new AnimeDetailFlight(source as unknown as AnimeAv1Service);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = flight.get('slug-a', c1.signal);
    const p2 = flight.get('slug-a', c2.signal);

    c1.abort(new Error('caller 1 aborted'));
    await expect(p1).rejects.toThrow('caller 1 aborted');
    expect(capturedSignal?.aborted).toBe(false);

    const detail = sampleDetail('slug-a');
    resolveSource(detail);
    await expect(p2).resolves.toEqual(detail);
    expect(source.getAnime).toHaveBeenCalledTimes(1);

    // When the sole caller aborts, upstream aborts and a next caller starts fresh.
    const c3 = new AbortController();
    const p3 = flight.get('slug-b', c3.signal);
    c3.abort(new Error('caller 3 aborted'));
    await expect(p3).rejects.toThrow('caller 3 aborted');
    expect(capturedSignal?.aborted).toBe(true);

    const p4 = flight.get('slug-b');
    expect(source.getAnime).toHaveBeenCalledTimes(3);
    resolveSource(sampleDetail('slug-b'));
    await expect(p4).resolves.toMatchObject({ slug: 'slug-b' });
  });

  it('rejects immediately when passed an already-aborted signal', async () => {
    const source = { getAnime: vi.fn() };
    const flight = new AnimeDetailFlight(source as unknown as AnimeAv1Service);
    const controller = new AbortController();
    controller.abort(new Error('already aborted'));

    await expect(flight.get('slug', controller.signal)).rejects.toThrow(
      'already aborted',
    );
    expect(source.getAnime).not.toHaveBeenCalled();
  });

  it('normalizes the single-flight key so One-Piece and one-piece share one upstream call', async () => {
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    const source = {
      getAnime: vi.fn(
        () =>
          new Promise<SourceAnimeDetail>((resolve) => {
            resolveSource = resolve;
          }),
      ),
    };
    const flight = new AnimeDetailFlight(source as unknown as AnimeAv1Service);

    const p1 = flight.get('One-Piece');
    const p2 = flight.get(' one-piece ');

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    expect(source.getAnime).toHaveBeenCalledWith('one-piece');

    const detail = sampleDetail('one-piece');
    resolveSource(detail);
    await expect(Promise.all([p1, p2])).resolves.toEqual([detail, detail]);
  });

  it('wires one shared AnimeDetailFlight singleton across all six NestJS callers', async () => {
    const mockPrisma = {};
    const mockHomeStore = {
      read: vi.fn().mockResolvedValue([]),
      onModuleDestroy: vi.fn(),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              DATABASE_URL: 'postgresql://user@localhost/animehub',
              JOBS_ENABLED: 'false',
            }),
          ],
        }),
        PrismaModule,
        SourceModule,
        ProjectionModule,
        AnimeModule,
        HomeModule,
        ScheduleModule,
        CatalogModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(mockPrisma)
      .overrideProvider(HomeStore)
      .useValue(mockHomeStore)
      .compile();

    try {
      const flight = moduleRef.get(AnimeDetailFlight);
      const services = [
        moduleRef.get(AnimeService),
        moduleRef.get(DetailRefreshScheduler),
        moduleRef.get(HomeService),
        moduleRef.get(ScheduleService),
        moduleRef.get(CatalogService),
        moduleRef.get(CatalogPassScheduler),
      ];
      for (const service of services) {
        expect(
          (service as unknown as { detailFlight: AnimeDetailFlight })
            .detailFlight,
        ).toBe(flight);
      }
      const homeService = moduleRef.get<{ projection?: ProjectionService }>(
        HomeService,
      );
      expect(homeService.projection).toBe(moduleRef.get(ProjectionService));
    } finally {
      await moduleRef.close();
    }
  });
});
