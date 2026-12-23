import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { ScheduleService } from './schedule.service';

// The weekly board changes slowly (its roster ~once a day, each show's latest
// episode ~once a week), so a few-minute cadence keeps it fresh without hammering
// the source. This decouples freshness from visitor traffic, so the first visitor
// after a new episode airs already sees it — no "warm-up" refresh needed.
export const SCHEDULE_REFRESH_INTERVAL_MS = 4 * 60_000;
export const SCHEDULE_STARTUP_DELAY_MS = 12_000;

@Injectable()
export class ScheduleRefreshScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScheduleRefreshScheduler.name);
  private startupTimer?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly config: ConfigService,
    private readonly schedule: ScheduleService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit() {
    if (this.config.get<string>('JOBS_ENABLED', 'true') === 'false') return;
    // Stagger startup after HomeRefreshScheduler so HomeStore is already warm.
    this.startupTimer = setTimeout(() => {
      void this.start();
    }, SCHEDULE_STARTUP_DELAY_MS);
    this.startupTimer.unref?.();
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.timer) clearInterval(this.timer);
  }

  /** A restart asks the source only once the stored schedule expires. */
  private async start() {
    const wait = Math.min(
      await this.storedFreshness(),
      SCHEDULE_REFRESH_INTERVAL_MS,
    );
    if (this.stopped) return;
    if (wait <= 0) {
      this.runPeriodically();
      return;
    }
    this.startupTimer = setTimeout(() => this.runPeriodically(), wait);
    this.startupTimer.unref?.();
  }

  /** Milliseconds until the stored schedule expires; 0 without one. */
  private async storedFreshness() {
    try {
      const stored = await this.prisma.snapshot.findUnique({
        where: { key: 'schedule:weekly' },
        select: { nextRefreshAt: true },
      });
      return stored ? stored.nextRefreshAt.getTime() - Date.now() : 0;
    } catch (error) {
      // A refresh could not be stored either: try at the next interval.
      this.logger.warn(`Stored schedule unavailable: ${String(error)}`);
      return SCHEDULE_REFRESH_INTERVAL_MS;
    }
  }

  private runPeriodically() {
    this.runRefresh();
    this.timer = setInterval(
      () => this.runRefresh(),
      SCHEDULE_REFRESH_INTERVAL_MS,
    );
    this.timer.unref?.();
  }

  private runRefresh() {
    void this.schedule.refresh().catch((error) => {
      this.logger.warn(
        `Scheduled schedule refresh failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }
}
