import { MessageEvent, Module, UnauthorizedException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { EMPTY, ignoreElements, interval, tap } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../configure-app';
import { createFastifyAdapter } from '../fastify-adapter';
import {
  GONE_MAX_ENTRIES,
  GONE_TTL_MS,
  HEARTBEAT_MS,
  RemoteEvents,
} from './remote-events';
import { RemoteController } from './remote.controller';
import { RemoteService } from './remote.service';

describe('RemoteEvents', () => {
  afterEach(() => vi.useRealTimers());
  it('delivers only the audience and id it names, plus a heartbeat', () => {
    vi.useFakeTimers();
    const events = new RemoteEvents();
    const got: MessageEvent[] = [];
    const stream = events.stream('device', 'pc').subscribe((e) => got.push(e));
    events.session('pc', 'devices');
    events.device('other', 'inbox');
    events.device('pc', 'links', 'inbox', 'links');
    expect(got.map((e) => e.type)).toEqual(['links', 'inbox']);
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(got.at(-1)).toEqual({ comment: '' });
    stream.unsubscribe();
  });
  it('knows a PC is offline as soon as its last channel closes, and says so', () => {
    const events = new RemoteEvents();
    const changed = vi.fn();
    expect(events.presence('pc')).toBeNull();
    const first = events.deviceStream('pc', EMPTY, changed).subscribe();
    const second = events.deviceStream('pc', EMPTY, changed).subscribe();
    expect(events.presence('pc')).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);
    first.unsubscribe();
    expect(events.presence('pc')).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);
    second.unsubscribe();
    expect(events.presence('pc')).toBe(false);
    expect(changed).toHaveBeenCalledTimes(3);
    // Shutting down closes channels, not PCs: nothing to announce.
    events.deviceStream('pc', EMPTY, changed).subscribe();
    expect(events.presence('pc')).toBe(true);
    events.onModuleDestroy();
    expect(changed).toHaveBeenCalledTimes(4);
  });
  it('ends every stream, and what runs alongside it, on shutdown', () => {
    vi.useFakeTimers();
    const events = new RemoteEvents();
    let completed = false;
    let ticks = 0;
    const alongside = interval(1000).pipe(
      tap(() => ticks++),
      ignoreElements(),
    );
    events
      .stream('session', 's', alongside)
      .subscribe({ complete: () => (completed = true) });
    vi.advanceTimersByTime(1000);
    events.onModuleDestroy();
    vi.advanceTimersByTime(HEARTBEAT_MS * 2);
    expect(completed).toBe(true);
    expect(ticks).toBe(1);
  });
  it('expires disconnected devices from gone after GONE_TTL_MS and bounds gone size at GONE_MAX_ENTRIES', () => {
    vi.useFakeTimers();
    const events = new RemoteEvents();
    const changed = vi.fn();

    const sub = events.deviceStream('pc-ttl', EMPTY, changed).subscribe();
    sub.unsubscribe();
    expect(events.presence('pc-ttl')).toBe(false);

    vi.advanceTimersByTime(GONE_TTL_MS - 1);
    expect(events.presence('pc-ttl')).toBe(false);

    vi.advanceTimersByTime(1);
    expect(events.presence('pc-ttl')).toBeNull();

    // Exceeding GONE_MAX_ENTRIES evicts the oldest disconnected device IDs.
    for (let i = 0; i < GONE_MAX_ENTRIES + 5; i += 1) {
      events
        .deviceStream(`pc-${i}`, EMPTY, () => undefined)
        .subscribe()
        .unsubscribe();
    }
    expect(events.presence('pc-0')).toBeNull();
    expect(events.presence('pc-4')).toBeNull();
    expect(events.presence('pc-5')).toBe(false);
    expect(events.presence(`pc-${GONE_MAX_ENTRIES + 4}`)).toBe(false);
  });
});

const events = new RemoteEvents();
const deviceEvents = vi.fn((auth?: string) => {
  if (auth !== `Bearer ${'a'.repeat(43)}`) throw new UnauthorizedException();
  return Promise.resolve(events.stream('device', 'pc'));
});
const sessionEvents = vi.fn((auth?: string) => {
  if (auth !== `Bearer ${'a'.repeat(43)}`) throw new UnauthorizedException();
  return Promise.resolve(events.stream('session', 'browser'));
});
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
  controllers: [RemoteController],
  providers: [
    { provide: RemoteService, useValue: { deviceEvents, sessionEvents } },
    { provide: RemoteEvents, useValue: events },
  ],
})
class StreamTestModule {}

describe('Remote live channel over HTTP', () => {
  it('refuses a missing credential before streaming, streams with CORS and no transform, and ends on shutdown', async () => {
    const app = await NestFactory.create<NestFastifyApplication>(
      StreamTestModule,
      createFastifyAdapter(),
      { logger: false },
    );
    await configureApp(app);
    await app.listen(0, '127.0.0.1');
    const url = `${await app.getUrl()}/api/v1/remote/devices/me/events`;
    try {
      const refused = await fetch(url);
      expect(refused.status).toBe(401);
      expect(refused.headers.get('content-type')).not.toContain(
        'text/event-stream',
      );

      const response = await fetch(url, {
        headers: {
          authorization: `Bearer ${'a'.repeat(43)}`,
          origin: 'http://localhost:3000',
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      expect(response.headers.get('cache-control')).toContain('no-transform');
      expect(response.headers.get('access-control-allow-origin')).toBe(
        'http://localhost:3000',
      );
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      events.device('pc', 'inbox');
      while (!text.includes('event: inbox')) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
      expect(text).toContain('event: inbox\n');
      const ended = (async () => {
        for (;;) if ((await reader.read()).done) return true;
      })();
      await app.close();
      expect(await ended).toBe(true);
    } finally {
      await app.close().catch(() => undefined);
    }
  });

  it.each(['remote/events', 'remote/devices/me/events'])(
    'streams %s uncompressed, with a heartbeat every 25 s, to a client that accepts br and gzip',
    async (path) => {
      const app = await NestFactory.create<NestFastifyApplication>(
        StreamTestModule,
        createFastifyAdapter(),
        { logger: false },
      );
      await configureApp(app);
      await app.listen(0, '127.0.0.1');
      // Only the heartbeat's interval is faked; sockets keep real time.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const response = await fetch(`${await app.getUrl()}/api/v1/${path}`, {
          headers: {
            authorization: `Bearer ${'a'.repeat(43)}`,
            'accept-encoding': 'br, gzip',
          },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('text/event-stream');
        expect(response.headers.get('content-encoding')).toBeNull();
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let text = '';
        for (let beat = 1; beat <= 2; beat += 1) {
          vi.advanceTimersByTime(HEARTBEAT_MS - 1);
          vi.advanceTimersByTime(1);
          while ((text.match(/^:/gm) ?? []).length < beat) {
            const { value, done } = await reader.read();
            if (done) throw new Error('stream ended before a heartbeat');
            text += decoder.decode(value);
          }
        }
        expect(text.match(/^:/gm)).toHaveLength(2);
        void reader.cancel();
      } finally {
        vi.useRealTimers();
        await app.close();
      }
    },
  );
});
