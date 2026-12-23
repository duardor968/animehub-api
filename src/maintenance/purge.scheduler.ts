import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CATALOG_PASS_KEY } from '../catalog/catalog.service';
import { Prisma } from '../generated/prisma/client';
import { RemoteRequestStatus } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';

const INTERVAL_MS = 6 * 60 * 60_000;
/** Not at start, where the other jobs run their first round. */
const FIRST_RUN_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;
/**
 * A search page is still served, stale, while the source is down; one not
 * renewed for a day is a query nobody repeats.
 */
export const SEARCH_RETENTION_MS = 24 * HOUR_MS;
/**
 * An expired download job no longer opens with its capability; the margin
 * outlasts a worker still running it (pg-boss expires a run after 6 h).
 */
export const DOWNLOAD_JOB_RETENTION_MS = 6 * HOUR_MS;
/**
 * A remote request the PC accepted, refused or the browser cancelled stays
 * in the browser's history for this long; pending ones wait for the PC.
 */
export const REMOTE_REQUEST_RETENTION_MS = 30 * 24 * HOUR_MS;
/**
 * Rows per DELETE, cascades included: each statement stays far below the
 * 10 s statement_timeout however large the backlog.
 */
export const PURGE_BATCH = 500;
/**
 * Fewer download jobs per DELETE: each cascades to one item per episode, up
 * to about 1,180 in the longest series.
 */
export const DOWNLOAD_JOB_PURGE_BATCH = 25;
/**
 * Batches per table and run; a larger backlog goes on in the next run, so
 * one run never holds a connection for long.
 */
export const PURGE_MAX_BATCHES = 20;
/** Answered requests, listed so the purge reads the (status, createdAt) index. */
const ANSWERED_REQUESTS = Object.values(RemoteRequestStatus).filter(
  (status) => status !== RemoteRequestStatus.pending,
);

/** A model whose expired rows are deleted by id, a batch at a time. */
interface Purgeable<Where> {
  findMany(args: {
    where: Where;
    select: { id: true };
    take: number;
  }): Promise<{ id: string }[]>;
  deleteMany(args: { where: Where }): Promise<{ count: number }>;
}

/**
 * Deletes, every 6 hours, the rows nothing reads any more: stored search
 * pages long past their renewal (never the record of the catalog pass),
 * expired download jobs with their items, and old answered remote
 * requests. Each delete is idempotent, so replicas need no lease.
 */
@Injectable()
export class PurgeScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PurgeScheduler.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<unknown>;
  private stopped = false;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    if (this.config.get<string>('JOBS_ENABLED', 'true') !== 'false')
      this.schedule(FIRST_RUN_MS);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
  }

  async purge(now = new Date()) {
    const before = (ms: number) => new Date(now.getTime() - ms);
    const snapshots = await this.deleteInBatches<Prisma.SnapshotWhereInput>(
      this.prisma.snapshot,
      {
        kind: 'CATALOG',
        key: { not: CATALOG_PASS_KEY },
        nextRefreshAt: { lt: before(SEARCH_RETENTION_MS) },
      },
    );
    const downloadJobs =
      await this.deleteInBatches<Prisma.DownloadJobWhereInput>(
        this.prisma.downloadJob,
        { expiresAt: { lt: before(DOWNLOAD_JOB_RETENTION_MS) } },
        DOWNLOAD_JOB_PURGE_BATCH,
      );
    const remoteRequests =
      await this.deleteInBatches<Prisma.RemoteRequestWhereInput>(
        this.prisma.remoteRequest,
        {
          status: { in: ANSWERED_REQUESTS },
          createdAt: { lt: before(REMOTE_REQUEST_RETENTION_MS) },
        },
      );
    const deleted = {
      snapshots,
      downloadJobs,
      remoteRequests,
    };
    if (Object.values(deleted).some(Boolean))
      this.logger.log({ event: 'purge', ...deleted });
    return deleted;
  }

  /**
   * Deletes the rows matching `where`, up to `size` per statement and
   * PURGE_MAX_BATCHES statements. The delete repeats `where` so a row renewed
   * after it was listed stays.
   */
  private async deleteInBatches<Where>(
    model: Purgeable<Where>,
    where: Where,
    size = PURGE_BATCH,
  ): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < PURGE_MAX_BATCHES && !this.stopped; batch++) {
      const ids = (
        await model.findMany({ where, select: { id: true }, take: size })
      ).map(({ id }) => id);
      if (ids.length === 0) break;
      deleted += (
        await model.deleteMany({
          where: { AND: [where, { id: { in: ids } }] } as Where,
        })
      ).count;
      if (ids.length < size) break;
    }
    return deleted;
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.active = this.purge()
        .catch((error: unknown) =>
          this.logger.warn(`Purge failed: ${String(error)}`),
        )
        .finally(() => {
          this.active = undefined;
          this.schedule(INTERVAL_MS);
        });
    }, delay);
    this.timer.unref?.();
  }
}
