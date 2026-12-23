import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
  ) {}

  onModuleInit() {
    if (this.config.get<string>('JOBS_ENABLED', 'true') === 'false') return;
    // Stagger startup after HomeRefreshScheduler so HomeStore is already warm.
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      if (this.stopped) return;
      this.runRefresh();
      this.timer = setInterval(
        () => this.runRefresh(),
        SCHEDULE_REFRESH_INTERVAL_MS,
      );
      this.timer.unref?.();
    }, SCHEDULE_STARTUP_DELAY_MS);
    this.startupTimer.unref?.();
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.timer) clearInterval(this.timer);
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
