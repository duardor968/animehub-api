import {
  BadRequestException,
  ConflictException,
  Injectable,
  OnModuleInit,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import pLimit from 'p-limit';
import type { PgBoss } from 'pg-boss';
import {
  DownloadJobItemStatus,
  DownloadJobStatus,
  Prisma,
} from '../generated/prisma/client';
import { AnimeService } from '../anime/anime.service';
import { JobQueue } from '../jobs/job-queue';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateDownloadJobDto,
  DownloadJobReceiptResponseDto,
  DownloadJobResponseDto,
  DownloadScopeDto,
  ProviderDto,
  RequestedAudioDto,
  ResolvedEpisodeDto,
} from './download.dto';
import { DownloadResolverService } from './download-resolver.service';

const QUEUE_NAME = 'animehub-download-job';

const ACTIVE_JOB_STATUSES: DownloadJobStatus[] = [
  DownloadJobStatus.QUEUED,
  DownloadJobStatus.RUNNING,
];
const RETRYABLE_JOB_STATUSES: DownloadJobStatus[] = [
  DownloadJobStatus.PARTIAL,
  DownloadJobStatus.FAILED,
];
const UNFINISHED_ITEM_STATUSES: DownloadJobItemStatus[] = [
  DownloadJobItemStatus.PENDING,
  DownloadJobItemStatus.RUNNING,
];

const JOB_LIFETIME_MS = 24 * 60 * 60_000;
// Bounds the tokens stored for one job; each POST is rate limited as well.
const MAX_IDEMPOTENT_REPLAYS = 10;
// An item resolves within a minute (one source request, bounded retries). One
// RUNNING for longer was left by a worker that died; a newer one may belong to
// another live instance, such as the old one during a rolling deploy.
export const ITEM_LEASE_MS = 5 * 60_000;

const abandonedItems = () => ({
  status: DownloadJobItemStatus.RUNNING,
  updatedAt: { lt: new Date(Date.now() - ITEM_LEASE_MS) },
});

// A running job's worker refreshes its heartbeat every 15 s; pg-boss retries
// the job only once those stop, i.e. its worker died. Expiration just bounds a
// hung handler: 100 uncached episodes took 9 s (about 11/s), so One Piece's
// 1,180 take about 2 min, and about 1.5 h if every source request times out
// (3 × 12 s, 8 at a time); two such jobs share the worker. The retry waits out
// ITEM_LEASE_MS so that it can reclaim the dead run's items.
const QUEUE_OPTIONS = {
  notify: true,
  heartbeatSeconds: 30,
  expireInSeconds: 6 * 60 * 60,
  retryDelay: ITEM_LEASE_MS / 1000,
};
// pg-boss job states of a job it still runs or will retry by itself.
const HELD_STATES = new Set(['created', 'retry', 'active']);

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function hashCapabilityToken(token: string) {
  return sha256(token);
}

function newCapabilityToken() {
  return randomBytes(32).toString('base64url');
}

/** EPISODES numbers as selected: unique, ascending, -0 → 0. */
function requestedEpisodeNumbers(input: CreateDownloadJobDto) {
  return [
    ...new Set((input.episodeNumbers ?? []).map((value) => value + 0)),
  ].sort((a, b) => a - b);
}

/**
 * Identifies what a request asks for, ignoring what the job ignores (bounds
 * sent with ALL, order and duplicates of episode numbers), so an idempotent
 * retry matches its original and a reused key with another request does not.
 */
export function requestFingerprint(input: CreateDownloadJobDto) {
  return sha256(
    JSON.stringify({
      scope: input.scope,
      audio: input.audio,
      providers: input.providers,
      from: input.scope === DownloadScopeDto.RANGE ? input.from : null,
      to: input.scope === DownloadScopeDto.RANGE ? input.to : null,
      episodeNumbers:
        input.scope === DownloadScopeDto.EPISODES
          ? requestedEpisodeNumbers(input)
          : null,
    }),
  );
}

function isUniqueViolation(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

@Injectable()
export class DownloadJobsService implements OnModuleInit {
  private readonly episodeLimit = pLimit(8);
  private boss: PgBoss | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly animeService: AnimeService,
    private readonly resolver: DownloadResolverService,
    private readonly queue: JobQueue,
  ) {}

  async onModuleInit() {
    this.boss = await this.queue.open(QUEUE_NAME, 'standard', QUEUE_OPTIONS);
    if (!this.boss) return;
    await this.boss.work<{ jobId: string }>(
      QUEUE_NAME,
      // notify wakes the worker when a job is sent; the poll (every 30 s,
      // pg-boss's default, or 10 s without LISTEN) is only the backstop.
      { localConcurrency: 2, groupConcurrency: 2, pollingIntervalSeconds: 10 },
      async (jobs) => {
        for (const job of jobs) await this.process(job.data.jobId);
      },
    );
    // Requeue the jobs a dead worker left behind that pg-boss no longer holds
    // (retries spent, or finished around stuck items): process() reclaims
    // their abandoned items. Those it holds, it retries itself.
    const interrupted = await this.prisma.downloadJob.findMany({
      where: {
        status: { in: ACTIVE_JOB_STATUSES },
        expiresAt: { gt: new Date() },
        items: { some: abandonedItems() },
      },
      select: { id: true },
    });
    for (const { id } of interrupted) {
      const held = await this.boss.findJobs(QUEUE_NAME, {
        data: { jobId: id },
      });
      if (!held.some((job) => HELD_STATES.has(job.state))) {
        await this.enqueue(id);
      }
    }
  }

  /**
   * Creates a job, or, when `idempotencyKey` was already used for this anime
   * with the same request in the job's lifetime, returns that job with a new
   * capability token: the client that lost the first response (aborted, timed
   * out) can still poll or cancel the job, and a retried POST does not start
   * a duplicate. Tokens issued earlier for the job stay valid.
   */
  async create(
    slug: string,
    input: CreateDownloadJobDto,
    idempotencyKey?: string,
  ): Promise<DownloadJobReceiptResponseDto> {
    const idempotency = idempotencyKey
      ? {
          keyHash: sha256(idempotencyKey),
          fingerprint: requestFingerprint(input),
        }
      : undefined;
    // Answer a replay from the database, without the anime refresh below.
    if (idempotency) {
      const replayed = await this.replay(slug, input, idempotency);
      if (replayed) return replayed;
    }
    const anime = await this.animeService.ensureAnime(slug);
    const { episodes, missingEpisodeNumbers } = await this.selectEpisodes(
      anime.id,
      input,
    );
    if (episodes.length === 0) {
      throw new BadRequestException('No episodes match the requested scope.');
    }
    const accessToken = newCapabilityToken();
    const expiresAt = new Date(Date.now() + JOB_LIFETIME_MS);
    let job: { id: string };
    try {
      job = await this.prisma.downloadJob.create({
        data: {
          animeId: anime.id,
          accessTokenHash: hashCapabilityToken(accessToken),
          requestedAudio: input.audio,
          providers: input.providers,
          packageName: anime.title,
          totalItems: episodes.length,
          expiresAt,
          idempotencyKeyHash: idempotency?.keyHash,
          requestFingerprint: idempotency?.fingerprint,
          items: {
            create: episodes.map((episode) => ({ episodeId: episode.id })),
          },
        },
        select: { id: true },
      });
    } catch (error) {
      // A concurrent request with the same key created the job first.
      if (idempotency && isUniqueViolation(error)) {
        const replayed = await this.replay(slug, input, idempotency);
        if (replayed) return replayed;
      }
      throw error;
    }
    await this.enqueue(job.id);
    return {
      data: {
        jobId: job.id,
        accessToken,
        expiresAt: expiresAt.toISOString(),
        missingEpisodeNumbers,
      },
    };
  }

  private async replay(
    slug: string,
    input: CreateDownloadJobDto,
    idempotency: { keyHash: string; fingerprint: string },
  ): Promise<DownloadJobReceiptResponseDto | null> {
    const job = await this.prisma.downloadJob.findFirst({
      where: {
        idempotencyKeyHash: idempotency.keyHash,
        anime: { slug: { equals: slug, mode: 'insensitive' } },
      },
      select: {
        id: true,
        expiresAt: true,
        requestFingerprint: true,
        replayTokenHashes: true,
        items: { select: { episode: { select: { number: true } } } },
      },
    });
    if (!job) return null;
    if (job.expiresAt <= new Date()) {
      // A key lives as long as its job: free it for a new one.
      await this.prisma.downloadJob.updateMany({
        where: { id: job.id, idempotencyKeyHash: idempotency.keyHash },
        data: { idempotencyKeyHash: null },
      });
      return null;
    }
    if (job.requestFingerprint !== idempotency.fingerprint) {
      throw new UnprocessableEntityException(
        'This Idempotency-Key was already used with a different request.',
      );
    }
    if (job.replayTokenHashes.length >= MAX_IDEMPOTENT_REPLAYS) {
      throw new ConflictException(
        'This Idempotency-Key was replayed too many times; start a new job.',
      );
    }
    const accessToken = newCapabilityToken();
    await this.prisma.downloadJob.update({
      where: { id: job.id },
      data: {
        replayTokenHashes: { push: hashCapabilityToken(accessToken) },
      },
    });
    const queued = new Set(job.items.map((item) => item.episode.number));
    return {
      data: {
        jobId: job.id,
        accessToken,
        expiresAt: job.expiresAt.toISOString(),
        missingEpisodeNumbers:
          input.scope === DownloadScopeDto.EPISODES
            ? requestedEpisodeNumbers(input).filter(
                (value) => !queued.has(value),
              )
            : [],
      },
    };
  }

  private async selectEpisodes(animeId: string, input: CreateDownloadJobDto) {
    if (input.scope === DownloadScopeDto.EPISODES) {
      const requested = requestedEpisodeNumbers(input);
      const episodes = await this.prisma.episode.findMany({
        where: { animeId, number: { in: requested } },
        orderBy: { number: 'asc' },
        select: { id: true, number: true },
      });
      const found = new Set(episodes.map((episode) => episode.number));
      return {
        episodes,
        missingEpisodeNumbers: requested.filter((value) => !found.has(value)),
      };
    }
    // RANGE always carries both bounds (validated, from <= to); ALL ignores
    // any bounds older clients still send.
    const episodes = await this.prisma.episode.findMany({
      where:
        input.scope === DownloadScopeDto.RANGE
          ? { animeId, number: { gte: input.from, lte: input.to } }
          : { animeId },
      orderBy: { number: 'asc' },
      select: { id: true, number: true },
    });
    return { episodes, missingEpisodeNumbers: [] as number[] };
  }

  async get(jobId: string, token: string): Promise<DownloadJobResponseDto> {
    const job = await this.authorize(jobId, token);
    return { data: this.serialize(job) };
  }

  /**
   * Cancels a job that is still QUEUED or RUNNING: the job and its unfinished
   * items become CANCELLED in one transaction. A job that already finished
   * (COMPLETED, PARTIAL or FAILED) is left untouched and returned as is, so the
   * caller can tell from `status` that the cancellation came too late.
   */
  async cancel(jobId: string, token: string): Promise<DownloadJobResponseDto> {
    await this.authorize(jobId, token);
    await this.prisma.$transaction(async (transaction) => {
      const cancelled = await transaction.downloadJob.updateMany({
        where: { id: jobId, status: { in: ACTIVE_JOB_STATUSES } },
        data: { status: DownloadJobStatus.CANCELLED, completedAt: new Date() },
      });
      if (cancelled.count === 0) return;
      // Items being resolved right now are cancelled too: process() only
      // records a result over a RUNNING item, so the job stays as cancelled.
      await transaction.downloadJobItem.updateMany({
        where: { jobId, status: { in: UNFINISHED_ITEM_STATUSES } },
        data: { status: DownloadJobItemStatus.CANCELLED },
      });
    });
    return this.get(jobId, token);
  }

  /**
   * Re-queues the failed items of a finished PARTIAL or FAILED job. A job that
   * is still active, was cancelled or has no failures cannot be retried.
   */
  async retry(jobId: string, token: string): Promise<DownloadJobResponseDto> {
    await this.authorize(jobId, token);
    await this.prisma.$transaction(async (transaction) => {
      const requeued = await transaction.downloadJob.updateMany({
        where: { id: jobId, status: { in: RETRYABLE_JOB_STATUSES } },
        data: {
          status: DownloadJobStatus.QUEUED,
          failedItems: 0,
          completedAt: null,
        },
      });
      if (requeued.count === 0) {
        throw new BadRequestException(
          'Only a finished job with failed episodes can be retried.',
        );
      }
      const reset = await transaction.downloadJobItem.updateMany({
        where: { jobId, status: DownloadJobItemStatus.FAILED },
        data: {
          status: DownloadJobItemStatus.PENDING,
          errorCode: null,
          links: Prisma.JsonNull,
        },
      });
      // Throwing rolls the job update back as well.
      if (reset.count === 0)
        throw new BadRequestException('The job has no failed episodes.');
    });
    await this.enqueue(jobId);
    return this.get(jobId, token);
  }

  // Without workers (JOBS_ENABLED=false) the job runs in this process.
  private async enqueue(jobId: string) {
    if (this.boss) {
      await this.boss.send(QUEUE_NAME, { jobId }, { group: { id: 'bulk' } });
    } else void this.process(jobId);
  }

  // Every write below is guarded on the state it expects, so a concurrent
  // cancel() always wins: process() never revives a CANCELLED job or item.
  private async process(jobId: string) {
    const job = await this.prisma.downloadJob.findUnique({
      where: { id: jobId },
      include: { anime: { select: { slug: true } } },
    });
    if (
      !job ||
      job.status === DownloadJobStatus.CANCELLED ||
      job.expiresAt <= new Date()
    ) {
      return;
    }
    const started = await this.prisma.downloadJob.updateMany({
      where: { id: jobId, status: { in: ACTIVE_JOB_STATUSES } },
      data: {
        status: DownloadJobStatus.RUNNING,
        startedAt: job.startedAt ?? new Date(),
      },
    });
    if (started.count === 0) return;
    await this.prisma.downloadJobItem.updateMany({
      where: { jobId, ...abandonedItems() },
      data: { status: DownloadJobItemStatus.PENDING },
    });
    const pending = await this.prisma.downloadJobItem.findMany({
      where: { jobId, status: DownloadJobItemStatus.PENDING },
      orderBy: { episode: { number: 'asc' } },
      select: { id: true, episode: { select: { number: true } } },
    });
    for (let offset = 0; offset < pending.length; offset += 50) {
      const block = pending.slice(offset, offset + 50);
      await Promise.all(
        block.map((item) =>
          this.episodeLimit(async () => {
            // cancel() turns PENDING items into CANCELLED in the same
            // transaction as the job, so a cancelled item is never claimed.
            const claimed = await this.prisma.downloadJobItem.updateMany({
              where: { id: item.id, status: DownloadJobItemStatus.PENDING },
              data: {
                status: DownloadJobItemStatus.RUNNING,
                attempts: { increment: 1 },
              },
            });
            if (claimed.count === 0) return;
            let result: Prisma.DownloadJobItemUpdateManyMutationInput;
            try {
              const resolved = await this.resolver.resolveEpisode(
                job.animeId,
                job.anime.slug,
                item.episode.number,
                job.requestedAudio as RequestedAudioDto,
                job.providers as ProviderDto[],
              );
              result = {
                status: resolved.errorCode
                  ? DownloadJobItemStatus.FAILED
                  : DownloadJobItemStatus.COMPLETED,
                resolvedAudio: resolved.audio,
                links: resolved.links as unknown as Prisma.InputJsonValue,
                errorCode: resolved.errorCode,
              };
            } catch {
              result = {
                status: DownloadJobItemStatus.FAILED,
                errorCode: 'SOURCE_UNAVAILABLE',
              };
            }
            // A cancel() during the resolution already moved the item on.
            await this.prisma.downloadJobItem.updateMany({
              where: { id: item.id, status: DownloadJobItemStatus.RUNNING },
              data: result,
            });
          }),
        ),
      );
    }
    const [completedItems, failedItems, cancelledItems] = await Promise.all([
      this.prisma.downloadJobItem.count({
        where: { jobId, status: DownloadJobItemStatus.COMPLETED },
      }),
      this.prisma.downloadJobItem.count({
        where: { jobId, status: DownloadJobItemStatus.FAILED },
      }),
      this.prisma.downloadJobItem.count({
        where: { jobId, status: DownloadJobItemStatus.CANCELLED },
      }),
    ]);
    const status =
      cancelledItems === job.totalItems
        ? DownloadJobStatus.CANCELLED
        : completedItems === job.totalItems
          ? DownloadJobStatus.COMPLETED
          : completedItems > 0
            ? DownloadJobStatus.PARTIAL
            : DownloadJobStatus.FAILED;
    const finished = await this.prisma.downloadJob.updateMany({
      where: { id: jobId, status: DownloadJobStatus.RUNNING },
      data: { status, completedItems, failedItems, completedAt: new Date() },
    });
    if (finished.count === 0) {
      // Cancelled meanwhile: keep CANCELLED and its completedAt, but record
      // the items that were resolved before the cancellation.
      await this.prisma.downloadJob.updateMany({
        where: { id: jobId, status: DownloadJobStatus.CANCELLED },
        data: { completedItems, failedItems },
      });
    }
  }

  private async authorize(jobId: string, token: string) {
    const job = await this.prisma.downloadJob.findUnique({
      where: { id: jobId },
      include: {
        items: {
          orderBy: { episode: { number: 'asc' } },
          select: {
            status: true,
            resolvedAudio: true,
            links: true,
            errorCode: true,
            episode: { select: { number: true } },
          },
        },
      },
    });
    const tokenHash = hashCapabilityToken(token);
    if (
      !job ||
      job.expiresAt <= new Date() ||
      (tokenHash !== job.accessTokenHash &&
        !job.replayTokenHashes.includes(tokenHash))
    ) {
      throw new UnauthorizedException('Invalid or expired job capability.');
    }
    return job;
  }

  private serialize(
    job: Awaited<ReturnType<DownloadJobsService['authorize']>>,
  ) {
    const completedItems = job.items.filter(
      (item) => item.status === DownloadJobItemStatus.COMPLETED,
    ).length;
    const failedItems = job.items.filter(
      (item) => item.status === DownloadJobItemStatus.FAILED,
    ).length;
    return {
      id: job.id,
      status: job.status,
      packageName: job.packageName,
      totalItems: job.totalItems,
      // Item state is the live source of truth while a bulk job is running.
      // The aggregate columns are finalized only when the worker completes.
      completedItems,
      failedItems,
      expiresAt: job.expiresAt.toISOString(),
      episodes: job.items
        .filter(
          (item) =>
            item.status === DownloadJobItemStatus.COMPLETED ||
            item.status === DownloadJobItemStatus.FAILED ||
            item.status === DownloadJobItemStatus.CANCELLED,
        )
        .map((item): ResolvedEpisodeDto => ({
          episodeNumber: item.episode.number,
          audio: (item.resolvedAudio ??
            job.requestedAudio) as RequestedAudioDto,
          links: Array.isArray(item.links)
            ? (item.links as Array<{ provider: ProviderDto; url: string }>)
            : [],
          errorCode: item.errorCode,
        })),
    };
  }
}
