import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectionService } from '../projection/projection.service';
import {
  AnimeDetailFlight,
  DETAIL_CONCURRENCY,
  DUE_PREMIERE_COOLDOWN_MS,
} from '../source/anime-detail-flight';
import {
  AnimeAv1NotFoundError,
  AnimeAv1Service,
  AnimeAv1UnavailableError,
} from '../source/animeav1.service';
import type {
  SourceAnimeDetail,
  SourceEpisode,
  SourceStatus,
} from '../source/source.types';
import { SOURCE_WAIT_MS } from '../source/source-wait';
import { AnimeService } from './anime.service';

const sourceDetail: SourceAnimeDetail = {
  id: 'source-anime',
  slug: 'airing-show',
  title: 'Airing Show',
  synopsis: 'Synopsis',
  posterUrl: 'https://cdn.test/poster.jpg',
  backdropUrl: 'https://cdn.test/backdrop.jpg',
  category: null,
  genres: [],
  status: 'AIRING',
  startDate: new Date('2026-07-01T00:00:00.000Z'),
  mature: false,
  alternativeTitle: null,
  trailerUrl: null,
  endDate: null,
  nextEpisodeAt: null,
  episodeCount: 8,
  score: null,
  votes: null,
  episodes: [],
  relations: [],
};

const cachedEpisode: SourceEpisode = {
  id: 'episode-8',
  number: 8,
  title: 'Episode 8',
  imageUrl: 'https://cdn.test/episode.jpg',
  sourcePath: '/media/airing-show/8',
  publishedAt: new Date('2026-08-26T15:55:00.000Z'),
};

interface HarnessOptions {
  status?: SourceStatus;
  initialEpisodes?: SourceEpisode[];
  nextRefreshAt?: Date;
  nextEpisodeAt?: Date | null;
  cached?: boolean;
  detailed?: boolean;
  detailFetchedAt?: Date;
}

function toEpisodeRecord(episode: SourceEpisode) {
  return {
    sourceId: episode.id,
    number: episode.number,
    title: episode.title,
    imageUrl: episode.imageUrl,
    publishedAt: episode.publishedAt,
  };
}

function createHarness(options: HarnessOptions = {}) {
  const anime = {
    id: 'db-anime',
    sourceId: sourceDetail.id,
    slug: sourceDetail.slug,
    title: sourceDetail.title,
    synopsis: sourceDetail.synopsis,
    posterUrl: sourceDetail.posterUrl,
    backdropUrl: sourceDetail.backdropUrl,
    status: options.status ?? 'AIRING',
    category: null,
    genres: [],
    incomingRelations: [],
    startDate: sourceDetail.startDate,
    endDate: null,
    nextEpisodeAt: options.nextEpisodeAt ?? null,
    episodeCount: sourceDetail.episodeCount,
    score: null,
    votes: null,
    alternativeTitle: null,
    trailerUrl: null,
    mature: false,
    availability: 'AVAILABLE',
    detailFetchedAt:
      options.detailed === false
        ? null
        : (options.detailFetchedAt ?? new Date(Date.now() - 20 * 60_000)),
    lastFetchedAt: new Date(Date.now() - 20 * 60_000),
    nextRefreshAt: options.nextRefreshAt ?? new Date(Date.now() - 60_000),
    outgoingRelations: [],
  };
  let episodes = (options.initialEpisodes ?? [cachedEpisode]).map(
    toEpisodeRecord,
  );
  let cached = options.cached ?? true;
  const prisma = {
    anime: {
      findUnique: vi.fn(() => Promise.resolve(cached ? anime : null)),
      findFirst: vi.fn(() => Promise.resolve(null)),
      findUniqueOrThrow: vi.fn(() => Promise.resolve(anime)),
    },
    episode: {
      findMany: vi.fn(() => Promise.resolve(episodes)),
      aggregate: vi.fn(() => {
        const numbers = episodes.map((episode) => episode.number);
        return Promise.resolve({
          _count: { _all: episodes.length },
          _min: { number: numbers.length ? Math.min(...numbers) : null },
          _max: { number: numbers.length ? Math.max(...numbers) : null },
        });
      }),
    },
  };
  const source = {
    getAnime: vi.fn<(slug: string) => Promise<SourceAnimeDetail>>(),
  };
  const projection = {
    upsertDetail: vi.fn((detail: SourceAnimeDetail) => {
      cached = true;
      anime.status = detail.status;
      anime.detailFetchedAt = new Date();
      anime.nextRefreshAt = new Date(Date.now() + 15 * 60_000);
      anime.nextEpisodeAt = detail.nextEpisodeAt;
      for (const episode of detail.episodes) {
        if (!episodes.some((record) => record.sourceId === episode.id)) {
          episodes = [...episodes, toEpisodeRecord(episode)];
        }
      }
      return Promise.resolve(anime);
    }),
    markNotFound: vi.fn(() => Promise.resolve(undefined)),
  };
  const flight = new AnimeDetailFlight(
    source as unknown as AnimeAv1Service,
    projection as unknown as ProjectionService,
  );
  const service = new AnimeService(prisma as unknown as PrismaService, flight);
  return { service, prisma, source, projection, flight };
}

describe('AnimeService episode freshness', () => {
  it('returns cached episodes immediately on a stale airing work and triggers one background refresh', async () => {
    const { service, prisma, source } = createHarness();
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    source.getAnime.mockImplementation(
      () =>
        new Promise<SourceAnimeDetail>((resolve) => {
          resolveSource = resolve;
        }),
    );

    const response = await service.getEpisodes('airing-show', 1);

    expect(response.data.map((episode) => episode.number)).toEqual([8]);
    expect(prisma.episode.findMany).toHaveBeenCalledTimes(1);
    expect(source.getAnime).toHaveBeenCalledTimes(1);

    // Concurrent/subsequent call while background refresh is still running
    // shares the same flight and does not issue a second upstream request.
    await service.getEpisodes('airing-show', 1);
    expect(source.getAnime).toHaveBeenCalledTimes(1);

    resolveSource({
      ...sourceDetail,
      episodes: [
        {
          ...cachedEpisode,
          id: 'episode-9',
          number: 9,
          title: 'Episode 9',
          sourcePath: '/media/airing-show/9',
        },
      ],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const refreshed = await service.getEpisodes('airing-show', 1);
    expect(refreshed.data.map((episode) => episode.number)).toEqual([8, 9]);
  });

  it('keeps the first-ever getEpisodes fetch synchronous when uncached or never detailed', async () => {
    const premiere: SourceEpisode = {
      id: 'episode-1',
      number: 1,
      title: 'Episode 1',
      imageUrl: 'https://cdn.test/premiere.jpg',
      sourcePath: '/media/airing-show/1',
      publishedAt: new Date('2026-08-26T18:00:00.000Z'),
    };
    const { service, prisma, source } = createHarness({
      cached: false,
      initialEpisodes: [],
    });
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    source.getAnime.mockImplementation(
      () =>
        new Promise<SourceAnimeDetail>((resolve) => {
          resolveSource = resolve;
        }),
    );

    const pending = service.getEpisodes('airing-show', 1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    expect(prisma.episode.findMany).not.toHaveBeenCalled();

    resolveSource({ ...sourceDetail, episodes: [premiere] });
    const response = await pending;
    expect(response.data.map((episode) => episode.number)).toEqual([1]);
    expect(prisma.episode.findMany).toHaveBeenCalledTimes(1);
  });

  it('serves cached episodes immediately when background refresh fails', async () => {
    const { service, source } = createHarness();
    source.getAnime.mockRejectedValue(new Error('upstream unavailable'));

    const response = await service.getEpisodes('airing-show', 1);

    expect(response.data).toHaveLength(1);
    expect(response.meta.totalRecords).toBe(1);
  });

  it.each(['UPCOMING', 'PAUSED'] as const)(
    'serves stored episodes and triggers background refresh on a due %s return',
    async (status) => {
      const premiereEpisode: SourceEpisode = {
        id: 'episode-1',
        number: 1,
        title: 'Episode 1',
        imageUrl: 'https://cdn.test/premiere.jpg',
        sourcePath: '/media/airing-show/1',
        publishedAt: new Date('2026-08-26T18:00:00.000Z'),
      };
      const { service, source } = createHarness({
        status,
        initialEpisodes: [],
        // The normal six-hour upcoming TTL has not elapsed, but AnimeAV1's exact
        // nextDate says the premiere is already due.
        nextRefreshAt: new Date(Date.now() + 2 * 60 * 60_000),
        nextEpisodeAt: new Date(Date.now() - 60_000),
        // Its last fetch is older than the premiere cooldown.
        detailFetchedAt: new Date(Date.now() - DUE_PREMIERE_COOLDOWN_MS - 1),
      });
      source.getAnime.mockResolvedValue({
        ...sourceDetail,
        status: 'AIRING',
        episodeCount: 1,
        episodes: [premiereEpisode],
      });

      const first = await service.getEpisodes('airing-show', 1);
      expect(first.data).toEqual([]);
      expect(source.getAnime).toHaveBeenCalledTimes(1);

      await new Promise<void>((resolve) => setImmediate(resolve));
      const second = await service.getEpisodes('airing-show', 1);
      expect(second.data.map((episode) => episode.number)).toEqual([1]);
      expect(second.meta.totalRecords).toBe(1);
    },
  );
});

describe('AnimeService upstream politeness', () => {
  it('fetches a premiere stuck in the past once per cooldown, however many requests ask', async () => {
    const { service, source } = createHarness({
      status: 'UPCOMING',
      initialEpisodes: [],
      nextRefreshAt: new Date(Date.now() + 6 * 60 * 60_000),
      nextEpisodeAt: new Date(Date.now() - 2 * 60 * 60_000),
      detailFetchedAt: new Date(Date.now() - DUE_PREMIERE_COOLDOWN_MS - 1),
    });
    // The source keeps answering the same past nextDate.
    source.getAnime.mockResolvedValue({
      ...sourceDetail,
      status: 'UPCOMING',
      nextEpisodeAt: new Date(Date.now() - 2 * 60 * 60_000),
    });

    for (let request = 0; request < 10; request++) {
      await service.getEpisodes('airing-show', 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(source.getAnime).toHaveBeenCalledTimes(1);
  });

  it('fetches a failing work once per cooldown across getAnime, getEpisodes and ensureAnime', async () => {
    const { service, source } = createHarness();
    source.getAnime.mockRejectedValue(
      new AnimeAv1UnavailableError('upstream unavailable'),
    );

    for (let request = 0; request < 5; request++) {
      await service.getAnime('airing-show');
      await service.getEpisodes('airing-show', 1);
      await service.ensureAnime('airing-show');
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(source.getAnime).toHaveBeenCalledTimes(1);
  });

  it('answers an unknown slug 404 once upstream, then from the cooldown without counting it again', async () => {
    const { service, source, projection } = createHarness({ cached: false });
    source.getAnime.mockRejectedValue(new AnimeAv1NotFoundError('/media/x'));

    for (let request = 0; request < 3; request++) {
      await expect(service.getAnime('zz-missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    expect(projection.markNotFound).toHaveBeenCalledTimes(1);
  });
});

describe('AnimeService episode bounds', () => {
  const episode = (number: number): SourceEpisode => ({
    ...cachedEpisode,
    id: `episode-${number}`,
    number,
    sourcePath: `/media/airing-show/${number}`,
  });

  it('reports the bounds of every episode, not only the current page', async () => {
    const { service, prisma } = createHarness({
      status: 'FINISHED',
      nextRefreshAt: new Date(Date.now() + 60_000),
      initialEpisodes: [episode(1), episode(2), episode(12.5), episode(120)],
    });
    // A page only ever sees a slice; the aggregate covers the whole anime.
    prisma.episode.findMany.mockResolvedValueOnce([]);

    const response = await service.getEpisodes('airing-show', 3);

    expect(response.data).toEqual([]);
    expect(response.meta).toMatchObject({
      firstNumber: 1,
      lastNumber: 120,
      totalRecords: 4,
      totalPages: 1,
    });
    // The count comes with the bounds, in one query.
    expect(prisma.episode.aggregate).toHaveBeenCalledOnce();
    expect(prisma.episode.aggregate).toHaveBeenCalledWith({
      where: { animeId: 'db-anime' },
      _count: { _all: true },
      _min: { number: true },
      _max: { number: true },
    });
  });

  it('keeps a movie numbered 0 instead of treating it as missing', async () => {
    const { service } = createHarness({
      status: 'FINISHED',
      nextRefreshAt: new Date(Date.now() + 60_000),
      initialEpisodes: [episode(0)],
    });

    const response = await service.getEpisodes('airing-show', 1);

    expect(response.meta).toMatchObject({
      totalRecords: 1,
      firstNumber: 0,
      lastNumber: 0,
    });
  });

  it('returns null bounds for an anime without episodes', async () => {
    const { service } = createHarness({
      status: 'FINISHED',
      nextRefreshAt: new Date(Date.now() + 60_000),
      initialEpisodes: [],
    });

    const response = await service.getEpisodes('airing-show', 1);

    expect(response.meta).toMatchObject({
      totalRecords: 0,
      firstNumber: null,
      lastNumber: null,
    });
  });
});

describe('AnimeService unknown slugs', () => {
  it('answers 404 when the source says the anime does not exist', async () => {
    const { service, source } = createHarness({ cached: false });
    source.getAnime.mockRejectedValue(new AnimeAv1NotFoundError('/media/x'));

    await expect(service.getAnime('zz-no-existe')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.getEpisodes('zz-no-existe', 1)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('keeps 503 for a real upstream outage on an uncached slug', async () => {
    const { service, source } = createHarness({ cached: false });
    source.getAnime.mockRejectedValue(new AnimeAv1UnavailableError('down'));

    await expect(service.getAnime('one-piece')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('AnimeService spelling of an unknown slug', () => {
  const spelledBySource = (real: string) => {
    const harness = createHarness({ cached: false });
    harness.source.getAnime.mockImplementation((slug) =>
      slug === real
        ? Promise.resolve({ ...sourceDetail, slug })
        : Promise.reject(new AnimeAv1NotFoundError(slug)),
    );
    const asked = () =>
      harness.source.getAnime.mock.calls.map(([slug]) => slug);
    return { ...harness, asked };
  };

  it.each([
    ['Castlevania', 'Castlevania', ['Castlevania']],
    ['One-Piece', 'one-piece', ['One-Piece', 'one-piece']],
    [' one-piece ', 'one-piece', ['one-piece']],
  ])('finds %j as %j', async (typed, real, requests) => {
    const { service, asked } = spelledBySource(real);

    await expect(service.getAnime(typed)).resolves.toBeDefined();
    expect(asked()).toEqual(requests);
  });

  it('answers 404 after the spelling typed and the lowercase one, and asks for neither again', async () => {
    const { service, asked } = spelledBySource('Castlevania');

    for (let request = 0; request < 3; request++) {
      await expect(service.getAnime('CASTLEVANIA')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(
        service.getEpisodes('castlevania', 1),
      ).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(asked()).toEqual(['CASTLEVANIA', 'castlevania']);

    await expect(service.ensureAnime('Castlevania')).resolves.toBeDefined();
    expect(asked()).toHaveLength(3);
  });

  it('does not try the lowercase one after an outage', async () => {
    const { service, source } = createHarness({ cached: false });
    source.getAnime.mockRejectedValue(new AnimeAv1UnavailableError('down'));

    await expect(service.getAnime('One-Piece')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(service.getAnime('one-piece')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(source.getAnime).toHaveBeenCalledTimes(1);
  });
});

describe('AnimeService source deadline', () => {
  afterEach(() => vi.useRealTimers());

  const hanging = () => new Promise<SourceAnimeDetail>(() => {});

  it('answers 503 at the deadline for an anime it has never stored', async () => {
    vi.useFakeTimers();
    const { service, source } = createHarness({ cached: false });
    source.getAnime.mockImplementation(hanging);

    const outcome = expect(
      service.getAnime('one-piece'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await vi.advanceTimersByTimeAsync(SOURCE_WAIT_MS);

    await outcome;
  });

  it('waits once per request even when two refreshes are due', async () => {
    vi.useFakeTimers();
    // Known only from a listing, and airing with an expired refresh.
    const { service, source } = createHarness({ detailed: false });
    source.getAnime.mockImplementation(hanging);
    let response: Awaited<ReturnType<AnimeService['getEpisodes']>> | undefined;
    void service
      .getEpisodes('airing-show', 1)
      .then((page) => (response = page));

    await vi.advanceTimersByTimeAsync(SOURCE_WAIT_MS - 1);
    expect(response).toBeUndefined();
    // The second wait shares the deadline that just passed.
    await vi.advanceTimersByTimeAsync(10);

    expect(response?.data.map((episode) => episode.number)).toEqual([8]);
    expect(source.getAnime).toHaveBeenCalledOnce();
  });
});

describe('AnimeService episodes not known yet', () => {
  afterEach(() => vi.useRealTimers());

  const unfetched = () =>
    createHarness({ detailed: false, initialEpisodes: [] });

  it('answers 503 while the first detail fails and through its cooldown', async () => {
    const { service, source } = unfetched();
    source.getAnime.mockRejectedValue(new AnimeAv1UnavailableError('down'));

    for (let request = 0; request < 2; request++) {
      await expect(
        service.getEpisodes('airing-show', 1),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    }
    expect(source.getAnime).toHaveBeenCalledTimes(1);
  });

  it('answers 503 when the first detail passes the deadline', async () => {
    vi.useFakeTimers();
    const { service, source } = unfetched();
    source.getAnime.mockImplementation(() => new Promise(() => {}));

    const outcome = expect(
      service.getEpisodes('airing-show', 1),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await vi.advanceTimersByTimeAsync(SOURCE_WAIT_MS);
    await outcome;
  });

  it('answers an empty list once the detail says there are none', async () => {
    const { service, source } = unfetched();
    source.getAnime.mockResolvedValue(sourceDetail);

    await expect(service.getEpisodes('airing-show', 1)).resolves.toMatchObject({
      data: [],
      meta: { totalRecords: 0 },
    });
  });
});

describe('AnimeService behind a full flight', () => {
  afterEach(() => vi.useRealTimers());

  it('gives up the detail of a request past its deadline while it is still queued', async () => {
    vi.useFakeTimers();
    const { service, source, flight } = createHarness({ cached: false });
    source.getAnime.mockImplementation(() => new Promise(() => {}));
    for (let index = 0; index < DETAIL_CONCURRENCY; index++) {
      void flight.get(`busy-${index}`).catch(() => undefined);
    }

    const outcome = expect(
      service.getAnime('one-piece'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await vi.advanceTimersByTimeAsync(SOURCE_WAIT_MS);
    await outcome;

    expect((flight as unknown as { queue: Set<unknown> }).queue.size).toBe(0);
    expect(flight.isCoolingDown('one-piece')).toBe(false);
    expect(source.getAnime.mock.calls.flat()).not.toContain('one-piece');
  });
});

describe('AnimeService stale-while-revalidate and lightweight ensureAnime', () => {
  it('fetches synchronously on first-ever getAnime call', async () => {
    const { service, source } = createHarness({ cached: false });
    source.getAnime.mockResolvedValue(sourceDetail);

    const response = await service.getAnime('airing-show');

    expect(source.getAnime).toHaveBeenCalledTimes(1);
    expect(response.data.slug).toBe('airing-show');
    expect(response.meta.stale).toBe(false);
  });

  it('serves stale detail immediately while refreshing in the background', async () => {
    const { service, source } = createHarness({
      nextRefreshAt: new Date(Date.now() - 60_000),
    });
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    source.getAnime.mockImplementation(
      () =>
        new Promise<SourceAnimeDetail>((resolve) => {
          resolveSource = resolve;
        }),
    );

    const response = await service.getAnime('airing-show');

    expect(response.data.slug).toBe('airing-show');
    expect(response.meta.stale).toBe(true);
    expect(source.getAnime).toHaveBeenCalledTimes(1);

    resolveSource(sourceDetail);
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('ensureAnime selects only resolve fields without relations or repeated findUniqueOrThrow', async () => {
    const { service, prisma, source } = createHarness({
      nextRefreshAt: new Date(Date.now() + 60_000),
    });

    const result = await service.ensureAnime('airing-show');

    expect(result).toEqual({
      id: 'db-anime',
      slug: 'airing-show',
      title: 'Airing Show',
    });
    expect(prisma.anime.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.anime.findUnique).toHaveBeenCalledWith({
      where: { slug: 'airing-show' },
      select: {
        id: true,
        slug: true,
        title: true,
        availability: true,
        detailFetchedAt: true,
        nextRefreshAt: true,
      },
    });
    expect(prisma.anime.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(source.getAnime).not.toHaveBeenCalled();
  });

  it('ensureAnime waits on first-ever fetch and serves stale in background once detailed', async () => {
    const cold = createHarness({ cached: false });
    cold.source.getAnime.mockResolvedValue(sourceDetail);

    const first = await cold.service.ensureAnime('airing-show');
    expect(first).toEqual({
      id: 'db-anime',
      slug: 'airing-show',
      title: 'Airing Show',
    });
    expect(cold.source.getAnime).toHaveBeenCalledTimes(1);
    expect(cold.prisma.anime.findUniqueOrThrow).not.toHaveBeenCalled();

    const stale = createHarness({
      nextRefreshAt: new Date(Date.now() - 60_000),
    });
    let resolveSource!: (detail: SourceAnimeDetail) => void;
    stale.source.getAnime.mockImplementation(
      () =>
        new Promise<SourceAnimeDetail>((resolve) => {
          resolveSource = resolve;
        }),
    );

    const second = await stale.service.ensureAnime('airing-show');
    expect(second).toEqual({
      id: 'db-anime',
      slug: 'airing-show',
      title: 'Airing Show',
    });
    expect(stale.source.getAnime).toHaveBeenCalledTimes(1);
    expect(stale.prisma.anime.findUnique).toHaveBeenCalledTimes(1);
    expect(stale.prisma.anime.findUniqueOrThrow).not.toHaveBeenCalled();

    resolveSource(sourceDetail);
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
});
