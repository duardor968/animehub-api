import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_RELEASE_STARTUP_DELAY_MS,
  DESKTOP_RELEASE_SYNC_INTERVAL_MS,
  DesktopReleaseScheduler,
} from './desktop-release.scheduler';
import { DesktopService } from './desktop.service';

describe('DesktopReleaseScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not start when JOBS_ENABLED is false or NODE_ENV is test', () => {
    const syncLatestRelease = vi.fn(() => Promise.resolve({ data: {} }));
    const desktop = { syncLatestRelease } as unknown as DesktopService;

    const disabledJobs = new DesktopReleaseScheduler(
      new ConfigService({ JOBS_ENABLED: 'false', NODE_ENV: 'production' }),
      desktop,
    );
    disabledJobs.onModuleInit();

    const testEnv = new DesktopReleaseScheduler(
      new ConfigService({ JOBS_ENABLED: 'true', NODE_ENV: 'test' }),
      desktop,
    );
    testEnv.onModuleInit();

    expect(syncLatestRelease).not.toHaveBeenCalled();
  });

  it('staggers startup, reconciles every 15 minutes, and survives GitHub outages without throwing', async () => {
    vi.useFakeTimers();
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const syncLatestRelease = vi
      .fn()
      .mockRejectedValueOnce(new Error('GitHub 502'))
      .mockResolvedValue({ data: {} });
    const scheduler = new DesktopReleaseScheduler(
      new ConfigService({ JOBS_ENABLED: 'true', NODE_ENV: 'production' }),
      { syncLatestRelease } as unknown as DesktopService,
    );

    scheduler.onModuleInit();
    await Promise.resolve();
    expect(syncLatestRelease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DESKTOP_RELEASE_STARTUP_DELAY_MS);
    expect(syncLatestRelease).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(DESKTOP_RELEASE_SYNC_INTERVAL_MS);
    expect(syncLatestRelease).toHaveBeenCalledTimes(2);
    expect(DESKTOP_RELEASE_SYNC_INTERVAL_MS).toBe(15 * 60_000);

    await scheduler.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(DESKTOP_RELEASE_SYNC_INTERVAL_MS);
    expect(syncLatestRelease).toHaveBeenCalledTimes(2);
  });

  it('aborts an active sync cleanly on shutdown', async () => {
    let aborted = false;
    const syncLatestRelease = vi.fn(
      (_channel: string, options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
    );
    const scheduler = new DesktopReleaseScheduler(
      new ConfigService({ JOBS_ENABLED: 'false' }),
      { syncLatestRelease } as unknown as DesktopService,
    );

    const pending = scheduler.reconcileOnce();
    await vi.waitFor(() => expect(syncLatestRelease).toHaveBeenCalledTimes(1));
    await scheduler.onModuleDestroy();
    await pending;

    expect(aborted).toBe(true);
  });
});
