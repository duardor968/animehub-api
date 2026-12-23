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
import {
  AnimeDetailCooldownError,
  AnimeDetailFlight,
  DETAIL_CONCURRENCY,
  DETAIL_COOLDOWN_MAX_MS,
  DETAIL_COOLDOWN_MS,
  DETAIL_REUSE_MS,
  DUE_PREMIERE_COOLDOWN_MS,
  DUE_PREMIERE_WINDOW_MS,
  OVERDUE_PREMIERE_COOLDOWN_MS,
  premiereRefreshDue,
} from './anime-detail-flight';
import {
  AnimeAv1NotFoundError,
  AnimeAv1Service,
  AnimeAv1UnavailableError,
} from './animeav1.service';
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

function createFlight(source: { getAnime: unknown }) {
  const projection = {
    upsertDetail: vi.fn(() => Promise.resolve({ id: 'db-row' })),
    markNotFound: vi.fn(() => Promise.resolve()),
  };
  const flight = new AnimeDetailFlight(
    source as unknown as AnimeAv1Service,
    projection as unknown as ProjectionService,
  );
  return { flight, projection };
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
        findFirst: vi.fn(() => Promise.resolve(null)),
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
    const flight = new AnimeDetailFlight(
      source as unknown as AnimeAv1Service,
      projection as unknown as ProjectionService,
    );

    const animeService = new AnimeService(
      prisma as unknown as PrismaService,
      flight,
    );
    const scheduler = new DetailRefreshScheduler(
      new ConfigService({ JOBS_ENABLED: 'false' }),
      prisma as unknown as PrismaService,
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
    const flight = new AnimeDetailFlight(
      source as unknown as AnimeAv1Service,
      projection as unknown as ProjectionService,
    );

    const catalogService = new CatalogService(
      prisma as unknown as PrismaService,
      projection as unknown as ProjectionService,
      source as unknown as AnimeAv1Service,
      flight,
    );
    const animeService = new AnimeService(
      prisma as unknown as PrismaService,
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

  it('detaches an aborted caller without cancelling other waiters, and stores a fetch every caller left for the next one', async () => {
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
    const { flight, projection } = createFlight(source);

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

    // When the sole caller aborts, the fetch still completes and is stored:
    // the next caller gets it instead of asking the source again.
    const c3 = new AbortController();
    const p3 = flight.get('slug-b', c3.signal);
    c3.abort(new Error('caller 3 aborted'));
    await expect(p3).rejects.toThrow('caller 3 aborted');
    expect(capturedSignal?.aborted).toBe(false);
    resolveSource(sampleDetail('slug-b'));
    await vi.waitFor(() =>
      expect(projection.upsertDetail).toHaveBeenCalledTimes(2),
    );

    const p4 = flight.get('slug-b');
    await expect(p4).resolves.toMatchObject({ slug: 'slug-b' });
    expect(source.getAnime).toHaveBeenCalledTimes(2);

    // Only shutdown cancels a fetch, and it is not counted as a failure.
    const p5 = flight.get('slug-c');
    flight.onModuleDestroy();
    expect(capturedSignal?.aborted).toBe(true);
    await expect(p5).rejects.toThrow('upstream aborted');
    expect(flight.isCoolingDown('slug-c')).toBe(false);
  });

  it('rejects immediately when passed an already-aborted signal', async () => {
    const source = { getAnime: vi.fn() };
    const { flight } = createFlight(source);
    const controller = new AbortController();
    controller.abort(new Error('already aborted'));

    await expect(flight.get('slug', controller.signal)).rejects.toThrow(
      'already aborted',
    );
    expect(source.getAnime).not.toHaveBeenCalled();
  });

  it('shares one flight and one failure whatever the case, and asks with the spelling given', async () => {
    const source = {
      getAnime: vi.fn((slug: string) =>
        slug === 'Castlevania'
          ? Promise.resolve(sampleDetail(slug))
          : Promise.reject(new AnimeAv1NotFoundError(slug)),
      ),
    };
    const { flight, projection } = createFlight(source);

    // The source is case-sensitive: /media/castlevania is a 404 there.
    await expect(flight.get(' Castlevania ')).resolves.toMatchObject({
      slug: 'Castlevania',
    });
    await flight.get('castlevania');
    expect(source.getAnime.mock.calls.map(([slug]) => slug)).toEqual([
      'Castlevania',
    ]);

    // A failure names the stored anime, for its mark and for the scheduler's
    // query. A 404 counts for that spelling only, any other for any case.
    await expect(flight.get('Gone')).rejects.toThrow();
    expect(projection.markNotFound).toHaveBeenCalledWith('Gone');
    expect(flight.coolingDown()).toEqual(['Gone']);
    expect(flight.isCoolingDown('Gone')).toBe(true);
    expect(flight.isCoolingDown('gone')).toBe(false);

    source.getAnime.mockRejectedValueOnce(new AnimeAv1UnavailableError('502'));
    await expect(flight.get('Down')).rejects.toThrow();
    expect(flight.isCoolingDown('down')).toBe(true);
    await expect(flight.get('down')).rejects.toBeInstanceOf(
      AnimeDetailCooldownError,
    );
    expect(source.getAnime).toHaveBeenCalledTimes(3);
  });

  describe('two spellings of a slug the source has as "Castlevania"', () => {
    /** Each request waits for its answer, so that the callers overlap. */
    function overlapping() {
      const answers: Array<() => void> = [];
      const source = {
        getAnime: vi.fn(
          (slug: string) =>
            new Promise<SourceAnimeDetail>((resolve, reject) => {
              answers.push(() =>
                slug === 'Castlevania'
                  ? resolve(sampleDetail(slug))
                  : reject(new AnimeAv1NotFoundError(slug)),
              );
            }),
        ),
      };
      const asked = () => source.getAnime.mock.calls.map(([slug]) => slug);
      const answer = async (request: number) => {
        await vi.waitFor(() => expect(answers).toHaveLength(request));
        answers[request - 1]();
      };
      return { ...createFlight(source), asked, answer };
    }

    it('asks once when the right one comes first', async () => {
      const { flight, asked, answer } = overlapping();
      const right = flight.get('Castlevania');
      const wrong = flight.get('castlevania');
      await answer(1);

      await expect(right).resolves.toMatchObject({ slug: 'Castlevania' });
      await expect(wrong).resolves.toMatchObject({ slug: 'Castlevania' });
      expect(asked()).toEqual(['Castlevania']);
    });

    it('asks with the right one after the 404 of the other, one flight at a time', async () => {
      const { flight, asked, answer } = overlapping();
      const wrong = flight.get('castlevania');
      const refused = expect(wrong).rejects.toBeInstanceOf(
        AnimeAv1NotFoundError,
      );
      // Two people with the right one: they share the second request too.
      const right = [flight.get('Castlevania'), flight.get('Castlevania')];
      expect(asked()).toEqual(['castlevania']);
      await answer(1);
      await refused;
      await vi.waitFor(() =>
        expect(asked()).toEqual(['castlevania', 'Castlevania']),
      );
      // The refused spelling waits for the one being fetched now.
      const again = flight.get('castlevania');
      await answer(2);

      for (const caller of [...right, again]) {
        await expect(caller).resolves.toMatchObject({ slug: 'Castlevania' });
      }
      expect(asked()).toHaveLength(2);
      expect(flight.isCoolingDown('Castlevania')).toBe(false);
    });

    it('starts no second request at shutdown', async () => {
      const { flight, asked, answer } = overlapping();
      const callers = [flight.get('castlevania'), flight.get('Castlevania')];
      flight.onModuleDestroy();
      await answer(1);

      for (const { status } of await Promise.allSettled(callers)) {
        expect(status).toBe('rejected');
      }
      expect(asked()).toEqual(['castlevania']);
    });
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
    const { flight } = createFlight(source);

    const p1 = flight.get(' one-piece ');
    const p2 = flight.get('One-Piece');

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    // Always under the flight's own signal, whichever caller came first.
    expect(source.getAnime).toHaveBeenCalledWith(
      'one-piece',
      expect.any(AbortSignal),
    );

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
      expect(
        (flight as unknown as { projection: ProjectionService }).projection,
      ).toBe(moduleRef.get(ProjectionService));
    } finally {
      await moduleRef.close();
    }
  });
});

describe('AnimeDetailFlight failure memory and cooldown', () => {
  afterEach(() => vi.useRealTimers());

  it('fetches a failing slug once per cooldown, doubling the wait up to the cap', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const source = {
      getAnime: vi.fn(() =>
        Promise.reject(new AnimeAv1UnavailableError('Source status 500')),
      ),
    };
    const { flight } = createFlight(source);
    const askMany = async (times: number) => {
      for (let ask = 0; ask < times; ask++) {
        await flight.get('broken').catch(() => undefined);
      }
    };

    await askMany(10);
    expect(source.getAnime).toHaveBeenCalledTimes(1);
    await expect(flight.get('broken')).rejects.toBeInstanceOf(
      AnimeDetailCooldownError,
    );
    expect(flight.isCoolingDown('Broken')).toBe(true);
    expect(flight.coolingDown()).toEqual(['broken']);

    // Each further failure in a row doubles the wait: 30, 60, 120, 240, 360 (cap).
    let elapsed = 0;
    let calls = 1;
    for (const wait of [30, 60, 120, 240, 360, 360]) {
      vi.setSystemTime(start + elapsed + wait * 60_000 - 1);
      await askMany(3);
      expect(source.getAnime).toHaveBeenCalledTimes(calls);
      vi.setSystemTime(start + elapsed + wait * 60_000);
      await askMany(3);
      expect(source.getAnime).toHaveBeenCalledTimes(++calls);
      elapsed += wait * 60_000;
    }
    expect(DETAIL_COOLDOWN_MS).toBe(30 * 60_000);
    expect(DETAIL_COOLDOWN_MAX_MS).toBe(360 * 60_000);

    // A success clears the memory.
    source.getAnime.mockResolvedValueOnce(sampleDetail('broken') as never);
    vi.setSystemTime(start + elapsed + DETAIL_COOLDOWN_MAX_MS);
    await expect(flight.get('broken')).resolves.toMatchObject({
      slug: 'broken',
    });
    expect(flight.isCoolingDown('broken')).toBe(false);
  });

  it('doubles the wait of an anime through any failure of its spelling, untouched by the 404 of another', async () => {
    vi.useFakeTimers();
    const down = new AnimeAv1UnavailableError('Source status 500');
    const source = {
      getAnime: vi.fn((slug: string) =>
        Promise.reject(
          slug === 'Castlevania' ? down : new AnimeAv1NotFoundError(slug),
        ),
      ),
    };
    const { flight } = createFlight(source);
    const minutesBlocked = async (slug: string) => {
      await flight.get(slug).catch(() => undefined);
      let minutes = 0;
      for (; flight.isCoolingDown(slug); minutes += 30)
        vi.setSystemTime(Date.now() + 30 * 60_000);
      return minutes;
    };

    expect(await minutesBlocked('Castlevania')).toBe(30);
    expect(await minutesBlocked('Castlevania')).toBe(60);
    expect(await minutesBlocked('castlevania')).toBe(30);
    // Its third failure in a row, a 404 this time.
    source.getAnime.mockRejectedValueOnce(new AnimeAv1NotFoundError('gone'));
    expect(await minutesBlocked('Castlevania')).toBe(120);
    expect(await minutesBlocked('Castlevania')).toBe(240);
  });

  it('marks a 404 not found once for all waiting callers and answers 404 from memory until the cooldown ends', async () => {
    let rejectSource!: (error: Error) => void;
    const source = {
      getAnime: vi.fn(
        () =>
          new Promise<SourceAnimeDetail>((_resolve, reject) => {
            rejectSource = reject;
          }),
      ),
    };
    const { flight, projection } = createFlight(source);

    const waiting = [
      flight.get('gone'),
      flight.get('gone'),
      flight.get('gone'),
    ];
    rejectSource(new AnimeAv1NotFoundError('/media/gone'));
    for (const result of waiting) {
      await expect(result).rejects.toBeInstanceOf(AnimeAv1NotFoundError);
    }
    await expect(flight.get('gone')).rejects.toBeInstanceOf(
      AnimeAv1NotFoundError,
    );

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    expect(projection.markNotFound).toHaveBeenCalledTimes(1);
    expect(projection.markNotFound).toHaveBeenCalledWith('gone');
  });

  it('puts a slug whose detail cannot be stored in the same cooldown', async () => {
    const source = {
      getAnime: vi.fn(() => Promise.resolve(sampleDetail('bad-row'))),
    };
    const { flight, projection } = createFlight(source);
    projection.upsertDetail.mockRejectedValue(new Error('constraint'));

    for (let ask = 0; ask < 5; ask++) {
      await flight.get('bad-row').catch(() => undefined);
    }

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    expect(flight.isCoolingDown('bad-row')).toBe(true);
  });

  it('reuses a fresh result, but not for a caller that needs one fetched after a newer episode', async () => {
    vi.useFakeTimers();
    const source = {
      getAnime: vi.fn((slug: string) => Promise.resolve(sampleDetail(slug))),
    };
    const { flight } = createFlight(source);

    await flight.get('show');
    await flight.get('show');
    expect(source.getAnime).toHaveBeenCalledTimes(1);

    // An episode published after that fetch started needs a new one.
    vi.advanceTimersByTime(1_000);
    const publishedAt = new Date(Date.now() - 500);
    await flight.get('show', undefined, publishedAt);
    expect(source.getAnime).toHaveBeenCalledTimes(2);
    await flight.get('show', undefined, publishedAt);
    expect(source.getAnime).toHaveBeenCalledTimes(2);

    // Past the reuse window the stored anime's own freshness decides.
    vi.advanceTimersByTime(DETAIL_REUSE_MS);
    await flight.get('show');
    expect(source.getAnime).toHaveBeenCalledTimes(3);
  });

  it('never runs two fetches of a slug at once, even for a caller that needs a newer one', async () => {
    vi.useFakeTimers();
    const resolvers: Array<(detail: SourceAnimeDetail) => void> = [];
    let active = 0;
    let maxActive = 0;
    const source = {
      getAnime: vi.fn(
        (slug: string) =>
          new Promise<SourceAnimeDetail>((resolve) => {
            maxActive = Math.max(maxActive, ++active);
            resolvers.push((detail) => {
              active--;
              resolve(detail);
            });
            void slug;
          }),
      ),
    };
    const { flight } = createFlight(source);

    const early = flight.get('show');
    vi.advanceTimersByTime(1_000);
    const late = flight.get('show', undefined, new Date(Date.now() - 1));
    await Promise.resolve();
    expect(source.getAnime).toHaveBeenCalledTimes(1);

    resolvers[0](sampleDetail('show'));
    await expect(early).resolves.toMatchObject({ slug: 'show' });
    await vi.waitFor(() => expect(source.getAnime).toHaveBeenCalledTimes(2));
    resolvers[1](sampleDetail('show'));
    await expect(late).resolves.toMatchObject({ slug: 'show' });
    expect(maxActive).toBe(1);
  });

  it('shares one failure memory across every caller', async () => {
    const source = {
      getAnime: vi.fn(() => Promise.reject(new Error('offline'))),
      getCatalog: vi.fn().mockResolvedValue({
        results: [{ ...sampleDetail('broken'), id: 'src-broken' }],
        page: 1,
        perPage: 20,
        totalPages: 1,
        totalRecords: 1,
        categories: [],
        genres: [],
        years: [1990, 2026],
      }),
    };
    const projection = {
      upsertDetail: vi.fn(),
      markNotFound: vi.fn(),
      findStored: vi.fn().mockResolvedValue(new Map()),
      upsertAnime: vi.fn().mockResolvedValue({ id: 'db-broken' }),
      replaceSnapshot: vi.fn().mockResolvedValue({}),
    };
    const flight = new AnimeDetailFlight(
      source as unknown as AnimeAv1Service,
      projection as unknown as ProjectionService,
    );
    const prisma = {
      anime: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'db-broken',
          slug: 'broken',
          title: 'Broken',
          availability: 'AVAILABLE',
          status: 'AIRING',
          detailFetchedAt: new Date(Date.now() - 86_400_000),
          nextRefreshAt: new Date(Date.now() - 60_000),
          nextEpisodeAt: null,
          lastFetchedAt: new Date(Date.now() - 86_400_000),
          category: null,
          genres: [],
          incomingRelations: [],
          outgoingRelations: [],
        }),
        // Honors the scheduler's exclusions, as the database does.
        findMany: vi.fn(({ where }: { where: { slug: { notIn: string[] } } }) =>
          Promise.resolve(
            where.slug.notIn.includes('broken') ? [] : [{ slug: 'broken' }],
          ),
        ),
        aggregate: vi.fn().mockResolvedValue({
          _min: { startDate: null },
          _max: { startDate: null },
        }),
      },
      episode: {
        findMany: vi.fn().mockResolvedValue([]),
        aggregate: vi.fn().mockResolvedValue({
          _count: { _all: 0 },
          _min: { number: null },
          _max: { number: null },
        }),
      },
      snapshot: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      category: { findMany: vi.fn().mockResolvedValue([]) },
      genre: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const scheduler = new DetailRefreshScheduler(
      new ConfigService({ JOBS_ENABLED: 'false' }),
      prisma as unknown as PrismaService,
      flight,
    );
    const animeService = new AnimeService(
      prisma as unknown as PrismaService,
      flight,
    );
    const catalogService = new CatalogService(
      prisma as unknown as PrismaService,
      projection as unknown as ProjectionService,
      source as unknown as AnimeAv1Service,
      flight,
    );

    await scheduler.refreshDue();
    expect(source.getAnime).toHaveBeenCalledTimes(1);

    await animeService.getAnime('broken');
    await animeService.getEpisodes('broken', 1);
    await animeService.ensureAnime('broken');
    await catalogService
      .getCatalog({ page: 1, search: 'broken' })
      .catch(() => undefined);
    await scheduler.refreshDue();

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    // The scheduler's next pass leaves the cooling slug out of its query.
    expect(prisma.anime.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          slug: { notIn: ['broken'] },
        }) as unknown,
      }),
    );
  });

  it('gives premieres the scheduler cooldown in the request path too', () => {
    const now = new Date('2026-12-23T12:00:00.000Z');
    const due = {
      status: 'UPCOMING',
      nextEpisodeAt: new Date(now.getTime() - DUE_PREMIERE_WINDOW_MS + 1),
      detailFetchedAt: new Date(now.getTime() - DUE_PREMIERE_COOLDOWN_MS),
    };
    expect(premiereRefreshDue(due, now)).toBe(true);
    expect(
      premiereRefreshDue(
        {
          ...due,
          detailFetchedAt: new Date(due.detailFetchedAt.getTime() + 1),
        },
        now,
      ),
    ).toBe(false);
    expect(premiereRefreshDue({ ...due, status: 'AIRING' }, now)).toBe(false);
    expect(premiereRefreshDue({ ...due, nextEpisodeAt: null }, now)).toBe(
      false,
    );
    expect(
      premiereRefreshDue(
        { ...due, nextEpisodeAt: new Date(now.getTime() + 1) },
        now,
      ),
    ).toBe(false);

    // Six hours past its date, the wait is six hours.
    const overdue = {
      ...due,
      nextEpisodeAt: new Date(now.getTime() - DUE_PREMIERE_WINDOW_MS),
    };
    expect(premiereRefreshDue(overdue, now)).toBe(false);
    const waited = new Date(now.getTime() - OVERDUE_PREMIERE_COOLDOWN_MS);
    expect(
      premiereRefreshDue({ ...overdue, detailFetchedAt: waited }, now),
    ).toBe(true);
    expect(premiereRefreshDue({ ...overdue, detailFetchedAt: null }, now)).toBe(
      true,
    );
  });
});

describe('AnimeDetailFlight concurrency', () => {
  /** A source whose details answer only when told to. */
  function heldSource() {
    const held = new Map<
      string,
      { answer: () => void; fail: (error: Error) => void }
    >();
    const source = {
      getAnime: vi.fn(
        (slug: string, signal?: AbortSignal) =>
          new Promise<SourceAnimeDetail>((resolve, reject) => {
            held.set(slug, {
              answer: () => resolve(sampleDetail(slug)),
              fail: reject,
            });
            signal?.addEventListener('abort', () =>
              reject(new Error('upstream aborted')),
            );
          }),
      ),
    };
    const asked = () => source.getAnime.mock.calls.map(([slug]) => slug);
    return { source, held, asked };
  }
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  /** A flight with every slot taken by fetches without an answer. */
  function full() {
    const upstream = heldSource();
    const created = createFlight(upstream.source);
    const busy = Array.from({ length: DETAIL_CONCURRENCY }, (_, index) =>
      created.flight.get(`busy-${index}`),
    );
    for (const work of busy) void work.catch(() => undefined);
    expect(upstream.asked()).toHaveLength(DETAIL_CONCURRENCY);
    return { ...upstream, ...created, busy };
  }

  it('fetches at most 8 details at once and the rest in order', async () => {
    const { flight, held, asked, busy } = full();
    expect(DETAIL_CONCURRENCY).toBe(8);
    const first = flight.get('first');
    const second = flight.get('second');
    await settle();
    expect(asked()).toHaveLength(8);

    held.get('busy-3')!.answer();
    await busy[3];
    await settle();
    expect(asked().slice(8)).toEqual(['first']);
    held.get('first')!.answer();
    await expect(first).resolves.toMatchObject({ slug: 'first' });
    await settle();
    held.get('second')!.answer();
    await expect(second).resolves.toMatchObject({ slug: 'second' });
  });

  it('frees the slot of a detail that fails, is a 404 or cannot be stored', async () => {
    const { flight, held, asked, projection, busy } = full();
    const next = ['a', 'b', 'c'].map((slug) => flight.get(slug));
    for (const work of next) void work.catch(() => undefined);

    held.get('busy-0')!.fail(new AnimeAv1UnavailableError('Source status 429'));
    held.get('busy-1')!.fail(new AnimeAv1NotFoundError('/media/busy-1'));
    projection.upsertDetail.mockRejectedValueOnce(new Error('database gone'));
    held.get('busy-2')!.answer();
    await Promise.allSettled(busy.slice(0, 3));
    await settle();

    expect(asked().slice(8).sort()).toEqual(['a', 'b', 'c']);
    expect(flight.coolingDown().sort()).toEqual(['busy-0', 'busy-1', 'busy-2']);
  });

  it('drops a queued detail once nobody waits for it, without a request or a failure', async () => {
    const { flight, held, asked, busy } = full();
    const one = new AbortController();
    const two = new AbortController();
    const left = flight.get('left', one.signal);
    const leftToo = flight.get('Left', two.signal);
    const kept = flight.get('kept', one.signal);
    const keptStill = flight.get('kept');

    one.abort(new Error('caller 1 gone'));
    await expect(left).rejects.toThrow('caller 1 gone');
    await expect(kept).rejects.toThrow('caller 1 gone');
    two.abort(new Error('caller 2 gone'));
    await expect(leftToo).rejects.toThrow('caller 2 gone');

    for (const { answer } of held.values()) answer();
    await Promise.all(busy);
    await settle();
    expect(asked().slice(8)).toEqual(['kept']);
    held.get('kept')!.answer();
    await expect(keptStill).resolves.toMatchObject({ slug: 'kept' });

    // Asked again, it is fetched at once: nothing was held against it.
    expect(flight.isCoolingDown('left')).toBe(false);
    const again = flight.get('left');
    held.get('left')!.answer();
    await expect(again).resolves.toMatchObject({ slug: 'left' });
  });

  it('completes a started fetch after its caller left the queue it came from', async () => {
    const { flight, held, projection, busy } = full();
    const caller = new AbortController();
    const waiting = flight.get('started', caller.signal);
    held.get('busy-0')!.answer();
    await busy[0];
    await settle();
    caller.abort(new Error('gone'));
    await expect(waiting).rejects.toThrow('gone');

    held.get('started')!.answer();
    await vi.waitFor(() =>
      expect(projection.upsertDetail).toHaveBeenCalledWith(
        sampleDetail('started'),
      ),
    );
  });

  it('serves a queued detail to a caller that needs it newer than now', async () => {
    const { flight, held, asked, busy } = full();
    const early = flight.get('show');
    const late = flight.get('show', undefined, new Date());
    held.get('busy-0')!.answer();
    await busy[0];
    await settle();
    held.get('show')!.answer();
    await Promise.all([early, late]);
    expect(asked().slice(8)).toEqual(['show']);
  });

  it('ends queued and started details at shutdown without asking for more', async () => {
    const { flight, asked, busy } = full();
    const queued = [flight.get('q-1'), flight.get('q-2')];
    flight.onModuleDestroy();

    for (const work of queued) {
      await expect(work).rejects.toThrow('shutting down');
    }
    for (const work of busy) {
      await expect(work).rejects.toThrow('upstream aborted');
    }
    await settle();
    expect(asked()).toHaveLength(8);
    expect(flight.coolingDown()).toEqual([]);
    await expect(flight.get('q-1')).rejects.toThrow('shutting down');
  });
});
