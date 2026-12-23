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
 * A remote request stays in the browser's history for this long after it was
 * sent (the table has no date of the answer), if the PC accepted or refused
 * it or the browser cancelled it; pending ones wait for the PC. One answered
 * later than that goes in the next purge.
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
/** Rows per table and run; a larger backlog goes on in the next run. */
export const PURGE_MAX_ROWS = 10_000;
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
 * expired download jobs with their items, and answered remote requests
 * sent long ago. Each delete is idempotent, so replicas need no lease.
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
   * Deletes the rows matching `where`, `size` per statement and up to
   * PURGE_MAX_ROWS. The delete repeats `where` so a row renewed after it was
   * listed stays.
   */
  private async deleteInBatches<Where>(
    model: Purgeable<Where>,
    where: Where,
    size = PURGE_BATCH,
  ): Promise<number> {
    let deleted = 0;
    for (let seen = 0; seen < PURGE_MAX_ROWS && !this.stopped; seen += size) {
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
