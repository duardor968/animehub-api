import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AnimeResponseDto, EpisodePageResponseDto } from '../common/contracts';
import { serializeDetail, serializeEpisode } from '../common/serializers';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectionService } from '../projection/projection.service';
import { AnimeDetailFlight } from '../source/anime-detail-flight';
import {
  AnimeAv1NotFoundError,
  AnimeAv1Service,
} from '../source/animeav1.service';
import { sourceDeadline, waitForSource } from '../source/source-wait';

const detailInclude = {
  category: true,
  genres: { include: { genre: true } },
  incomingRelations: {
    orderBy: [{ sourceAnimeId: 'asc' as const }, { position: 'asc' as const }],
    include: { sourceAnime: { include: { category: true } } },
  },
  outgoingRelations: {
    orderBy: { position: 'asc' as const },
    include: { targetAnime: { include: { category: true } } },
  },
};

const ensureSelect = {
  id: true,
  title: true,
  availability: true,
  detailFetchedAt: true,
  nextRefreshAt: true,
} as const;

@Injectable()
export class AnimeService {
  private readonly logger = new Logger(AnimeService.name);
  private readonly refreshes = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly projection: ProjectionService,
    private readonly source: AnimeAv1Service,
    @Optional()
    private readonly detailFlight: AnimeDetailFlight = new AnimeDetailFlight(
      source,
    ),
  ) {}

  async getAnime(slug: string): Promise<AnimeResponseDto> {
    const deadline = sourceDeadline();
    const find = () =>
      this.prisma.anime.findUnique({ where: { slug }, include: detailInclude });
    let anime = await find();
    if (!anime) {
      await this.fetchUnknown(slug, deadline);
      anime = await find();
    } else if (!anime.detailFetchedAt) {
      await this.refreshWithin(slug, deadline);
      anime = await find();
    } else if (anime.nextRefreshAt <= new Date()) {
      this.refreshInBackground(slug, 'expired detail');
    }
    if (!anime) throw new NotFoundException('Anime not found.');
    if (anime.availability === 'UNAVAILABLE') {
      throw new NotFoundException(
        'Anime is no longer available at the source.',
      );
    }
    // The source omits synopsis/category from relation references, so a related
    // title only has them once it has been detailed on its own. Backfill any
    // that haven't been — non-blocking and deduped — so every related card can
    // consistently reveal its description on a later view.
    for (const relation of anime.outgoingRelations) {
      const target = relation.targetAnime;
      if (target && !target.detailFetchedAt) {
        this.refreshInBackground(target.slug, 'related detail backfill');
      }
    }
    return {
      data: serializeDetail(anime),
      meta: {
        fetchedAt: (anime.detailFetchedAt ?? anime.lastFetchedAt).toISOString(),
        nextRefreshAt: anime.nextRefreshAt.toISOString(),
        stale: anime.nextRefreshAt <= new Date(),
      },
    };
  }

  async getEpisodes(
    slug: string,
    page: number,
  ): Promise<EpisodePageResponseDto> {
    const deadline = sourceDeadline();
    const find = () => this.prisma.anime.findUnique({ where: { slug } });
    let anime = await find();
    if (!anime) {
      await this.fetchUnknown(slug, deadline);
      anime = await find();
    } else if (!anime.detailFetchedAt) {
      await this.refreshWithin(slug, deadline);
      anime = await find();
    }
    if (!anime) throw new NotFoundException('Anime not found.');
    if (anime.availability === 'UNAVAILABLE') {
      throw new NotFoundException(
        'Anime is no longer available at the source.',
      );
    }
    // Episode availability is the fast-moving part of an airing title. getAnime
    // normally revalidates stale details in the background, but querying the
    // episode table before that refresh completes recreates the same "first
    // visitor sees the old episode list" bug as Home. Await the existing
    // single-flight refresh for airing series, within the same deadline.
    const now = new Date();
    const premiereIsDue =
      (anime.status === 'UPCOMING' || anime.status === 'PAUSED') &&
      anime.nextEpisodeAt !== null &&
      anime.nextEpisodeAt <= now;
    const canStillGainEpisodes = anime.status !== 'FINISHED';
    if (canStillGainEpisodes && (anime.nextRefreshAt <= now || premiereIsDue)) {
      await this.refreshWithin(slug, deadline);
      anime = await this.prisma.anime.findUniqueOrThrow({ where: { slug } });
    }
    const perPage = 50;
    const [episodes, totalRecords, bounds] = await Promise.all([
      this.prisma.episode.findMany({
        where: { animeId: anime.id },
        orderBy: { number: 'asc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.episode.count({ where: { animeId: anime.id } }),
      // Bounds span every episode of the anime, not just this page, so clients
      // can default ranges correctly (movies are often a single episode 0).
      this.prisma.episode.aggregate({
        where: { animeId: anime.id },
        _min: { number: true },
        _max: { number: true },
      }),
    ]);
    return {
      data: episodes.map(serializeEpisode),
      meta: {
        page,
        perPage,
        totalPages: Math.ceil(totalRecords / perPage),
        totalRecords,
        firstNumber: bounds._min.number ?? null,
        lastNumber: bounds._max.number ?? null,
      },
    };
  }

  async ensureAnime(slug: string): Promise<{ id: string; title: string }> {
    const deadline = sourceDeadline();
    const find = () =>
      this.prisma.anime.findUnique({ where: { slug }, select: ensureSelect });
    let anime = await find();
    if (!anime) {
      await this.fetchUnknown(slug, deadline);
      anime = await find();
    } else if (!anime.detailFetchedAt) {
      await this.refreshWithin(slug, deadline);
      anime = await find();
    } else if (anime.nextRefreshAt <= new Date()) {
      this.refreshInBackground(slug, 'expired detail');
    }
    if (!anime) throw new NotFoundException('Anime not found.');
    if (anime.availability === 'UNAVAILABLE') {
      throw new NotFoundException(
        'Anime is no longer available at the source.',
      );
    }
    return { id: anime.id, title: anime.title };
  }

  private refresh(slug: string) {
    const active = this.refreshes.get(slug);
    if (active) return active;
    const promise = (async () => {
      try {
        const source = await this.detailFlight.get(slug);
        await this.projection.upsertDetail(source);
      } catch (error) {
        if (error instanceof AnimeAv1NotFoundError) {
          await this.projection.markNotFound(slug);
          const cached = await this.prisma.anime.findUnique({
            where: { slug },
          });
          if (!cached) throw new NotFoundException('Anime not found.');
          return;
        }
        const cached = await this.prisma.anime.findUnique({ where: { slug } });
        if (!cached) {
          throw new ServiceUnavailableException(
            'AnimeAV1 is temporarily unavailable.',
          );
        }
        // A cached record is the fallback, not evidence that the refresh
        // succeeded. Propagate so the request-side bounded wait or background
        // catch can log the source failure before serving that cached record.
        throw error;
      }
    })().finally(() => this.refreshes.delete(slug));
    this.refreshes.set(slug, promise);
    return promise;
  }

  private refreshInBackground(slug: string, operation: string) {
    void this.refresh(slug).catch((error) => {
      this.logger.warn(
        `${operation} refresh failed for ${slug}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  // Nothing is stored to answer with: past the deadline the request fails as
  // an unavailable source would (503), and the refresh fills the cache later.
  private async fetchUnknown(slug: string, deadline: number) {
    if (!(await waitForSource(this.refresh(slug), deadline))) {
      throw new ServiceUnavailableException(
        'AnimeAV1 is temporarily unavailable.',
      );
    }
  }

  // A stored anime is served as it is when its refresh fails or runs late.
  private async refreshWithin(slug: string, deadline: number) {
    try {
      if (await waitForSource(this.refresh(slug), deadline)) return;
      this.logger.warn(`Refresh of ${slug} ran late; serving stored data.`);
    } catch (error) {
      this.logger.warn(
        `Refresh failed for ${slug}; serving stored data: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
