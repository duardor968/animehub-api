import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DesktopService } from './desktop.service';

// Periodic backup reconciliation so missed release webhooks self-heal without
// hammering GitHub's API.
export const DESKTOP_RELEASE_SYNC_INTERVAL_MS = 15 * 60_000;
export const DESKTOP_RELEASE_STARTUP_DELAY_MS = 30_000;

@Injectable()
export class DesktopReleaseScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DesktopReleaseScheduler.name);
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private active?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly config: ConfigService,
    private readonly desktop: DesktopService,
  ) {}

  onModuleInit() {
    if (
      this.config.get<string>('JOBS_ENABLED', 'true') === 'false' ||
      this.config.get<string>('NODE_ENV') === 'test'
    ) {
      return;
    }
    this.timer = setTimeout(() => {
      void this.run();
    }, DESKTOP_RELEASE_STARTUP_DELAY_MS);
    this.timer.unref?.();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
    await this.active;
  }

  reconcileOnce() {
    const controller = new AbortController();
    this.controller = controller;
    const task = this.desktop
      .syncLatestRelease('stable', { signal: controller.signal })
      .then(() => undefined)
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.logger.warn(
          `Scheduled desktop release sync failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        if (this.controller === controller) {
          this.controller = undefined;
        }
        if (this.active === task) {
          this.active = undefined;
        }
      });
    this.active = task;
    return task;
  }

  private async run() {
    await this.reconcileOnce();
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.run();
    }, DESKTOP_RELEASE_SYNC_INTERVAL_MS);
    this.timer.unref?.();
  }
}
