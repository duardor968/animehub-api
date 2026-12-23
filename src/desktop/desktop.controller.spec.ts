import { HttpStatus, Module } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PUBLIC_CACHE_CONTROL } from '../common/http-cache';
import { API_CACHE_CONTROL } from '../common/no-store.interceptor';
import { RETRY_AFTER_SECONDS } from '../common/problem-details.filter';
import { configureApp } from '../configure-app';
import { createFastifyAdapter } from '../fastify-adapter';
import type { DesktopRelease } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DesktopController } from './desktop.controller';
import { DesktopService } from './desktop.service';

const releaseRow: DesktopRelease = {
  channel: 'stable',
  version: '0.5.0',
  tag: 'v0.5.0',
  publishedAt: new Date('2026-11-27T18:00:00Z'),
  notes: 'Release notes',
  releaseUrl:
    'https://github.com/duardor968/animehub-desktop/releases/tag/v0.5.0',
  paused: false,
  minSupportedVersion: null,
  assets: {
    windowsInstaller: {
      fileName: 'AnimeHub-0.5.0-win64-setup.exe',
      size: 42_000_000,
      sha256: 'a'.repeat(64),
      urls: [
        'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-win64-setup.exe',
      ],
    },
    windowsPortable: null,
    linuxAppImage: null,
    linuxDeb: null,
  },
  manifests: { win64: null, linuxX64: null },
  syncedAt: new Date('2026-11-27T18:05:00Z'),
  updatedAt: new Date('2026-11-27T18:05:00Z'),
};

function createApp(
  env: Record<string, string | undefined>,
  stored: () => DesktopRelease | null,
  onUpsert: (row: DesktopRelease) => void,
) {
  const prisma = {
    desktopRelease: {
      findUnique: vi.fn(({ where }: { where: { channel: string } }) => {
        const current = stored();
        return Promise.resolve(
          current && current.channel === where.channel ? current : null,
        );
      }),
      upsert: vi.fn(
        ({
          create,
          update,
        }: {
          create: Omit<DesktopRelease, 'updatedAt'>;
          update: Omit<DesktopRelease, 'channel' | 'updatedAt'>;
        }) => {
          const current = stored();
          const now = new Date();
          const next: DesktopRelease = current
            ? { ...current, ...update, updatedAt: now }
            : { ...create, updatedAt: now };
          onUpsert(next);
          return Promise.resolve(next);
        },
      ),
    },
  };

  @Module({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
    controllers: [DesktopController],
    providers: [
      {
        provide: DesktopService,
        useFactory: () =>
          new DesktopService(
            prisma as unknown as PrismaService,
            new ConfigService(env),
          ),
      },
    ],
  })
  class DesktopTestModule {}

  return NestFactory.create<NestFastifyApplication>(
    DesktopTestModule,
    createFastifyAdapter(),
    { logger: false },
  );
}

describe('DesktopController HTTP boundary', () => {
  let app: NestFastifyApplication;
  let currentRow: DesktopRelease | null = releaseRow;

  beforeAll(async () => {
    app = await createApp(
      { DESKTOP_RELEASE_WEBHOOK_SECRET: 'ci-webhook-secret' },
      () => currentRow,
      (row) => {
        currentRow = row;
      },
    );
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(() => {
    currentRow = releaseRow;
    // Each test stubs its own stored release: forget the in-memory copy.
    app
      .get<DesktopService, { releaseCache: Map<string, unknown> }>(
        DesktopService,
      )
      .releaseCache.clear();
    vi.unstubAllGlobals();
  });

  afterAll(() => app.close());

  it('declares HTTP 200 on POST /sync as documented in OpenAPI', () => {
    const handler: unknown = Object.getOwnPropertyDescriptor(
      DesktopController.prototype,
      'sync',
    )?.value;
    expect(handler).toBeTypeOf('function');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler as object)).toBe(
      HttpStatus.OK,
    );
  });

  it('serves GET /api/v1/desktop/releases/latest with default stable channel and public cache header', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/desktop/releases/latest',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe(
      PUBLIC_CACHE_CONTROL.desktopRelease,
    );
    expect(response.headers.etag).toMatch(/^W\/"/);
    expect(response.json()).toEqual({
      data: {
        version: '0.5.0',
        tag: 'v0.5.0',
        channel: 'stable',
        publishedAt: '2026-11-27T18:00:00.000Z',
        notes: 'Release notes',
        releaseUrl:
          'https://github.com/duardor968/animehub-desktop/releases/tag/v0.5.0',
        paused: false,
        minSupportedVersion: null,
        assets: releaseRow.assets,
        manifests: releaseRow.manifests,
      },
    });
  });

  it('keeps the default response byte for byte what installed clients read, and trims manifests only on request', async () => {
    const win64 = {
      url: 'https://github.com/duardor968/animehub-desktop/releases/download/v0.7.1/update-win64.json',
      sha256: 'b'.repeat(64),
      envelope: { signature: 'sig', manifest: { files: ['x'.repeat(2048)] } },
    };
    const linuxX64 = {
      url: 'https://github.com/duardor968/animehub-desktop/releases/download/v0.7.1/update-linux-x64.json',
      sha256: 'c'.repeat(64),
      envelope: { signature: 'sig', manifest: { files: ['y'.repeat(2048)] } },
    };
    currentRow = { ...releaseRow, manifests: { win64, linuxX64 } };
    // The literal shape and key order the 0.5-0.7.1 updaters parse.
    const shipped = JSON.stringify({
      data: {
        version: '0.5.0',
        tag: 'v0.5.0',
        channel: 'stable',
        publishedAt: '2026-11-27T18:00:00.000Z',
        notes: 'Release notes',
        releaseUrl:
          'https://github.com/duardor968/animehub-desktop/releases/tag/v0.5.0',
        paused: false,
        minSupportedVersion: null,
        assets: releaseRow.assets,
        manifests: { win64, linuxX64 },
      },
    });
    const get = (query: string) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/desktop/releases/latest${query}`,
      });

    for (const query of ['', '?channel=stable', '?manifests=all']) {
      const response = await get(query);
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(shipped);
    }

    const forWindows = await get('?channel=stable&manifests=win64');
    const forLinux = await get('?manifests=linuxX64');
    const forWeb = await get('?manifests=none');
    const shippedData = (JSON.parse(shipped) as { data: object }).data;
    expect(forWindows.json()).toEqual({
      data: { ...shippedData, manifests: { win64, linuxX64: null } },
    });
    expect(forLinux.json()).toEqual({
      data: { ...shippedData, manifests: { win64: null, linuxX64 } },
    });
    expect(forWeb.json()).toEqual({
      data: { ...shippedData, manifests: { win64: null, linuxX64: null } },
    });
    expect(forWeb.body.length).toBeLessThan(shipped.length / 4);
    expect(forWindows.headers.etag).not.toBe(forWeb.headers.etag);

    const invalid = await get('?manifests=linux-x64');
    expect(invalid.statusCode).toBe(400);
  });

  it('rejects unsupported channels with 400 Problem Details', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/desktop/releases/latest?channel=beta',
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain(
      'application/problem+json',
    );
  });

  it('returns 404 Problem Details when no cached release exists and GitHub has none', async () => {
    currentRow = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('Not Found', { status: 404 }))),
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/desktop/releases/latest?channel=stable',
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain(
      'application/problem+json',
    );
    expect(response.json()).toMatchObject({ status: 404 });
  });

  it('returns 401 on POST /sync when Bearer authorization is missing or wrong', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/desktop/releases/sync',
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['content-type']).toContain(
      'application/problem+json',
    );

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/v1/desktop/releases/sync',
      headers: { authorization: 'Bearer wrong-secret' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.headers['content-type']).toContain('application/problem+json');
  });

  it('syncs and returns 200 on POST /sync with valid Bearer secret and empty body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              tag_name: 'v0.6.0',
              body: 'New release',
              html_url:
                'https://github.com/duardor968/animehub-desktop/releases/tag/v0.6.0',
              published_at: '2026-11-28T12:00:00Z',
              draft: false,
              prerelease: false,
              assets: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      ),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/desktop/releases/sync',
      headers: { authorization: 'Bearer ci-webhook-secret' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe(API_CACHE_CONTROL);
    expect(response.json()).toMatchObject({
      data: {
        version: '0.6.0',
        tag: 'v0.6.0',
        channel: 'stable',
      },
    });
  });

  it('returns 503 with Retry-After on POST /sync when DESKTOP_RELEASE_WEBHOOK_SECRET is unset', async () => {
    const unconfiguredApp = await createApp(
      {},
      () => releaseRow,
      () => undefined,
    );
    await configureApp(unconfiguredApp);
    await unconfiguredApp.init();
    await unconfiguredApp.getHttpAdapter().getInstance().ready();

    try {
      const response = await unconfiguredApp.inject({
        method: 'POST',
        url: '/api/v1/desktop/releases/sync',
        headers: { authorization: 'Bearer anything' },
      });

      expect(response.statusCode).toBe(503);
      expect(response.headers['retry-after']).toBe(String(RETRY_AFTER_SECONDS));
      expect(response.headers['content-type']).toContain(
        'application/problem+json',
      );
    } finally {
      await unconfiguredApp.close();
    }
  });
});
