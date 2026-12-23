import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CATALOG_PASS_KEY } from '../catalog/catalog.service';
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
    const snapshots = await this.prisma.snapshot.deleteMany({
      where: {
        kind: 'CATALOG',
        key: { not: CATALOG_PASS_KEY },
        nextRefreshAt: { lt: before(SEARCH_RETENTION_MS) },
      },
    });
    const downloadJobs = await this.prisma.downloadJob.deleteMany({
      where: { expiresAt: { lt: before(DOWNLOAD_JOB_RETENTION_MS) } },
    });
    const remoteRequests = await this.prisma.remoteRequest.deleteMany({
      where: {
        status: { not: 'pending' },
        createdAt: { lt: before(REMOTE_REQUEST_RETENTION_MS) },
      },
    });
    const deleted = {
      snapshots: snapshots.count,
      downloadJobs: downloadJobs.count,
      remoteRequests: remoteRequests.count,
    };
    if (Object.values(deleted).some(Boolean))
      this.logger.log({ event: 'purge', ...deleted });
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
