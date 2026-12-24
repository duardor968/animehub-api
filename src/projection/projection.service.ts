import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SnapshotKind, SourceAvailability } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  SourceAnimeDetail,
  SourceAnimeSummary,
  SourceCategory,
  SourceEpisode,
  SourceRelation,
} from '../source/source.types';

/** Moves an anime's latestEpisodePublishedAt forward, never back. */
export function latestEpisodeUpdate(animeId: string, publishedAt: Date) {
  return {
    where: {
      id: animeId,
      OR: [
        { latestEpisodePublishedAt: null },
        { latestEpisodePublishedAt: { lt: publishedAt } },
      ],
    },
    data: { latestEpisodePublishedAt: publishedAt },
  };
}

/** Upsert of a category or genre, both keyed by slug. */
export function bySlug({ id, name, slug }: SourceCategory) {
  return {
    where: { slug },
    update: { sourceId: id, name },
    create: { sourceId: id, name, slug },
  };
}

export function nextAnimeRefresh(
  status: SourceAnimeSummary['status'],
  now: Date,
  unchangedRefreshes = 0,
) {
  // An airing series does not wait for this to show a new episode: home and
  // schedule renew it when one publishes. A paused series' return is due like
  // a premiere.
  const hours =
    status === 'AIRING' || status === 'UPCOMING' || status === 'PAUSED'
      ? 6
      : status === 'FINISHED'
        ? Math.min(30 * 2 ** unchangedRefreshes, 180) * 24
        : 24;
  return new Date(now.getTime() + hours * 60 * 60_000);
}

/** What is compared with a listed summary (see summaryNeedsDetail). */
export interface StoredSummary {
  sourceId: string;
  title: string;
  synopsis: string | null;
  detailFetchedAt: Date | null;
  nextRefreshAt: Date;
  category: { slug: string } | null;
}

/**
 * A listed anime needs its detail when it was never fetched or when the
 * listing shows a change since (title, synopsis or format). The detail
 * worker keeps the rest fresh at each status's cadence.
 */
export function summaryNeedsDetail(
  summary: SourceAnimeSummary,
  stored: StoredSummary | undefined,
) {
  if (!stored?.detailFetchedAt) return true;
  return (
    stored.title !== summary.title ||
    (summary.synopsis !== null && summary.synopsis !== stored.synopsis) ||
    (summary.category !== null &&
      summary.category.slug !== stored.category?.slug)
  );
}

/** A deadlock or a lock not granted in time: rolled back, so it can be retried. */
function isWriteConflict(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2034') return true;
  // Raw statements carry the driver's error instead.
  const cause = (
    error.meta?.driverAdapterError as
      { cause?: { kind?: string; code?: string } } | undefined
  )?.cause;
  return cause?.kind === 'TransactionWriteConflict' || cause?.code === '55P03';
}

@Injectable()
export class ProjectionService {
  constructor(private readonly prisma: PrismaService) {}

  /** The stored state of these listed anime, by source id. */
  async findStored(
    sourceIds: string[],
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Map<string, StoredSummary>> {
    const rows = await client.anime.findMany({
      where: { sourceId: { in: sourceIds } },
      select: {
        sourceId: true,
        title: true,
        synopsis: true,
        detailFetchedAt: true,
        nextRefreshAt: true,
        category: { select: { slug: true } },
      },
    });
    return new Map(rows.map((row) => [row.sourceId, row]));
  }

  async upsertAnime(
    source: SourceAnimeSummary,
    transaction?: Prisma.TransactionClient,
  ) {
    const client = transaction ?? this.prisma;
    const now = new Date();
    const category = source.category
      ? await client.category.upsert(bySlug(source.category))
      : null;
    const status = await this.listedStatus(client, source);
    const seen = {
      slug: source.slug,
      title: source.title,
      posterUrl: source.posterUrl,
      backdropUrl: source.backdropUrl,
      sourceUrl: `https://animeav1.com/media/${source.slug}`,
      lastSeenAt: now,
    };
    const anime = await client.anime.upsert({
      where: { sourceId: source.id },
      // A summary missing a field keeps the stored value.
      update: {
        ...seen,
        synopsis: source.synopsis ?? undefined,
        mature: source.mature ?? undefined,
        status,
        availability: SourceAvailability.AVAILABLE,
        categoryId: category?.id,
        startDate: source.startDate ?? undefined,
        notFoundCount: 0,
      },
      create: {
        ...seen,
        sourceId: source.id,
        synopsis: source.synopsis,
        mature: source.mature ?? false,
        status: source.status,
        categoryId: category?.id ?? null,
        startDate: source.startDate,
        lastFetchedAt: now,
        nextRefreshAt: nextAnimeRefresh(source.status, now),
      },
    });

    if (source.genres.length > 0) {
      // One at a time: home publishes all of its anime through one connection.
      const genres: { id: string }[] = [];
      for (const genre of source.genres) {
        genres.push(await client.genre.upsert(bySlug(genre)));
      }
      // Only the difference is written: an unchanged set changes nothing.
      const replaceGenres = async (tx: Prisma.TransactionClient) => {
        await this.lockAnime(tx, [anime.id]);
        await tx.animeGenre.deleteMany({
          where: {
            animeId: anime.id,
            genreId: { notIn: genres.map((genre) => genre.id) },
          },
        });
        await tx.animeGenre.createMany({
          data: genres.map((genre) => ({
            animeId: anime.id,
            genreId: genre.id,
          })),
          skipDuplicates: true,
        });
      };
      if (transaction) await replaceGenres(transaction);
      else await this.prisma.$transaction(replaceGenres);
    }
    return anime;
  }

  /**
   * The status to store over the current one; undefined keeps it. A summary
   * lists no episodes, so it tells upcoming from paused by the start date
   * alone, and the detail knows better: a premiere whose date passed with
   * nothing uploaded, or a paused series without a date. Without this each of
   * them would undo the other.
   */
  private async listedStatus(
    client: Prisma.TransactionClient,
    source: SourceAnimeSummary,
  ) {
    if (source.status === 'UNKNOWN') return undefined;
    const unsure = ['UPCOMING', 'PAUSED'];
    if (!unsure.includes(source.status) || 'episodes' in source) {
      return source.status;
    }
    const stored = await client.anime.findUnique({
      where: { sourceId: source.id },
      select: { status: true, detailFetchedAt: true },
    });
    return stored?.detailFetchedAt && unsure.includes(stored.status)
      ? undefined
      : source.status;
  }

  /**
   * Whoever writes what belongs to an anime locks the anime first, as home's
   * publication does by storing it: its triggers write the anime afterwards,
   * and the opposite order would deadlock. Several are locked by id.
   */
  private async lockAnime(client: Prisma.TransactionClient, ids: string[]) {
    await client.$queryRaw`
      SELECT "id" FROM ${this.prisma.schema}."Anime"
      WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR NO KEY UPDATE
    `;
  }

  async upsertDetail(source: SourceAnimeDetail) {
    const anime = await this.upsertAnime(source);
    const now = new Date();
    const contentHash = createHash('sha256')
      .update(
        JSON.stringify({
          title: source.title,
          synopsis: source.synopsis,
          episodes: source.episodes.map((episode) => episode.id),
          relations: source.relations.map((relation) => [
            relation.anime.id,
            relation.kind,
          ]),
        }),
      )
      .digest('hex');
    const previous = await this.prisma.anime.findUniqueOrThrow({
      where: { id: anime.id },
      select: { contentHash: true, unchangedRefreshes: true },
    });
    const contentChanged = previous.contentHash !== contentHash;
    await this.upsertEpisodes(anime.id, source.episodes);
    await this.replaceRelations(anime.id, source.relations);
    await this.prisma.anime.update({
      where: { id: anime.id },
      data: {
        ...(contentChanged ? { contentUpdatedAt: now } : {}),
        alternativeTitle: source.alternativeTitle,
        trailerUrl: source.trailerUrl,
        endDate: source.endDate,
        nextEpisodeAt: source.nextEpisodeAt,
        episodeCount: source.episodeCount,
        score: source.score,
        votes: source.votes,
        contentHash,
        detailFetchedAt: now,
        unchangedRefreshes: contentChanged
          ? 0
          : previous.unchangedRefreshes + 1,
        lastFetchedAt: now,
        nextRefreshAt: nextAnimeRefresh(
          source.status,
          now,
          contentChanged ? 0 : previous.unchangedRefreshes + 1,
        ),
      },
    });

    return anime;
  }

  async upsertEpisode(
    animeId: string,
    source: SourceEpisode,
    transaction?: Prisma.TransactionClient,
  ) {
    if (transaction) await this.writeEpisodes(animeId, [source], transaction);
    else await this.upsertEpisodes(animeId, [source]);
    return (transaction ?? this.prisma).episode.findUniqueOrThrow({
      where: { sourceId: source.id },
    });
  }

  /**
   * Stores an episode list in one statement: new episodes are inserted,
   * changed ones updated and unchanged ones left untouched (their lastSeenAt
   * included). Episodes the list no longer has are kept.
   */
  private async upsertEpisodes(animeId: string, source: SourceEpisode[]) {
    // One row per source id; the last listed wins, as with one upsert each.
    const episodes = [
      ...new Map(source.map((episode) => [episode.id, episode])).values(),
    ];
    if (episodes.length === 0) return;
    // PostgreSQL fails one side of a deadlock. Retry it: the statement is
    // idempotent.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.writeEpisodes(animeId, episodes, this.prisma);
      } catch (error) {
        if (!isWriteConflict(error) || attempt === 3) throw error;
      }
    }
  }

  private writeEpisodes(
    animeId: string,
    episodes: SourceEpisode[],
    client: Prisma.TransactionClient,
  ) {
    const column = <T>(pick: (episode: SourceEpisode) => T) =>
      episodes.map(pick);
    // "owner" locks the anime before any episode (see lockAnime).
    return client.$executeRaw`
      WITH owner AS MATERIALIZED (
        SELECT "id" FROM ${this.prisma.schema}."Anime" WHERE "id" = ${animeId} FOR NO KEY UPDATE
      )
      INSERT INTO ${this.prisma.schema}."Episode" AS e ("id", "sourceId", "animeId", "number", "title", "imageUrl", "sourcePath", "publishedAt", "lastSeenAt", "updatedAt")
      SELECT gen_random_uuid()::text, v."sourceId", owner."id", v."number", v."title", v."imageUrl", v."sourcePath",
             v."publishedAt" AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'
      FROM owner CROSS JOIN unnest(
        ${column((episode) => episode.id)}::text[],
        ${column((episode) => episode.number)}::double precision[],
        ${column((episode) => episode.title)}::text[],
        ${column((episode) => episode.imageUrl)}::text[],
        ${column((episode) => episode.sourcePath)}::text[],
        ${column((episode) => episode.publishedAt?.toISOString() ?? null)}::timestamptz[]
      ) AS v("sourceId", "number", "title", "imageUrl", "sourcePath", "publishedAt")
      ON CONFLICT ("sourceId") DO UPDATE SET
        "animeId" = excluded."animeId",
        "number" = excluded."number",
        "title" = excluded."title",
        "imageUrl" = excluded."imageUrl",
        "sourcePath" = excluded."sourcePath",
        -- A known publish time never goes back, nor to null. The source's
        -- pages give different ones: the detail none, the schedule when the
        -- episode was created and the home when it was published, a minute
        -- later. Whichever is read last, the publication stays.
        "publishedAt" = greatest(excluded."publishedAt", e."publishedAt"),
        "lastSeenAt" = excluded."lastSeenAt",
        "updatedAt" = excluded."updatedAt"
      WHERE (e."animeId", e."number", e."title", e."imageUrl", e."sourcePath", e."publishedAt")
        IS DISTINCT FROM (excluded."animeId", excluded."number", excluded."title", excluded."imageUrl", excluded."sourcePath", greatest(excluded."publishedAt", e."publishedAt"))
    `;
  }

  async replaceSnapshot(
    key: string,
    kind: SnapshotKind,
    entries: Array<{
      animeId: string;
      episodeId?: string;
      label?: string;
    }>,
    options: {
      ttlMinutes: number;
      totalPages?: number;
      totalRecords?: number;
      fetchedAt?: Date;
    },
  ) {
    // Callers replacing a logical group of snapshots can provide one timestamp
    // for the whole batch. For each snapshot, metadata and contents move as one
    // atomic unit: readers can observe either the previous complete version or
    // the new complete version, never new freshness metadata with old/empty rows.
    const now = options.fetchedAt ?? new Date();
    const data = {
      kind,
      fetchedAt: now,
      nextRefreshAt: new Date(now.getTime() + options.ttlMinutes * 60_000),
      totalPages: options.totalPages,
      totalRecords: options.totalRecords,
    };
    return this.prisma.$transaction(async (transaction) => {
      const snapshot = await transaction.snapshot.upsert({
        where: { key },
        update: data,
        create: { key, ...data },
      });
      await transaction.snapshotItem.deleteMany({
        where: { snapshotId: snapshot.id },
      });
      await transaction.snapshotItem.createMany({
        data: entries.map((entry, position) => ({
          snapshotId: snapshot.id,
          animeId: entry.animeId,
          episodeId: entry.episodeId,
          label: entry.label,
          position,
        })),
      });
      return snapshot;
    });
  }

  async markNotFound(slug: string) {
    const anime = await this.prisma.anime.findUnique({ where: { slug } });
    if (!anime) return;
    const count = anime.notFoundCount + 1;
    await this.prisma.anime.update({
      where: { id: anime.id },
      data: {
        notFoundCount: count,
        availability:
          count >= 2
            ? SourceAvailability.UNAVAILABLE
            : SourceAvailability.AVAILABLE,
      },
    });
  }

  private async replaceRelations(animeId: string, relations: SourceRelation[]) {
    // Resolve targets before the transaction: reciprocal relations must not
    // hold writes on each other's anime while inserting their foreign keys.
    const targets = await Promise.all(
      relations.map((relation) => this.upsertAnime(relation.anime)),
    );
    const replace = async (tx: Prisma.TransactionClient) => {
      // Serialize replacements even when the source has no existing edges.
      // An advisory lock avoids blocking foreign keys from other anime.
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${`animehub:relations:${animeId}`}, 0))
      `;
      // Only the difference is written: an unchanged list changes nothing.
      const stored = new Map(
        (
          await tx.animeRelation.findMany({ where: { sourceAnimeId: animeId } })
        ).map((edge) => [`${edge.kind} ${edge.targetSlug}`, edge]),
      );
      const created: Prisma.AnimeRelationCreateManyInput[] = [];
      const updated: { id: string; data: (typeof created)[number] }[] = [];
      for (const [position, { anime, kind }] of relations.entries()) {
        const data = {
          sourceAnimeId: animeId,
          targetAnimeId: targets[position].id,
          targetSourceId: anime.id,
          targetSlug: anime.slug,
          targetTitle: anime.title,
          targetPosterUrl: anime.posterUrl,
          targetYear: anime.startDate?.getUTCFullYear() ?? null,
          kind,
          position,
        };
        const key = `${kind} ${anime.slug}`;
        const edge = stored.get(key);
        // A repeated edge finds none left and violates the unique key.
        stored.delete(key);
        if (!edge) created.push(data);
        else if (!isDeepStrictEqual({ ...edge, ...data }, edge))
          updated.push({ id: edge.id, data });
      }
      const removed = [...stored.values()];
      if (created.length + updated.length + removed.length === 0) return;
      // Home stores its anime in its own order, so these may deadlock with
      // it. Give up before PostgreSQL looks for deadlocks (1 s) and before
      // home's statements expire (1.5 s): this one can be retried.
      await tx.$queryRaw`SELECT set_config('lock_timeout', '500ms', true)`;
      await this.lockAnime(tx, [
        animeId,
        ...[...created, ...removed, ...updated.map(({ data }) => data)].flatMap(
          ({ targetAnimeId }) => targetAnimeId ?? [],
        ),
      ]);
      await tx.animeRelation.deleteMany({
        where: { id: { in: removed.map(({ id }) => id) } },
      });
      for (const { id, data } of updated) {
        await tx.animeRelation.update({ where: { id }, data });
      }
      await tx.animeRelation.createMany({ data: created });
    };
    // Retry only transactions PostgreSQL has rolled back.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(replace);
      } catch (error) {
        if (!isWriteConflict(error) || attempt === 3) throw error;
      }
    }
  }
}
