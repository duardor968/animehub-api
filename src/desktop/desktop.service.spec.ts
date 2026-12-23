import {
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateEnvironment } from '../config/environment';
import { Prisma, type DesktopRelease } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildAssetUrls,
  DESKTOP_RELEASE_CACHE_TTL_MS,
  DesktopService,
  isStrictlyNewerRelease,
  normalizeVersionFromTag,
  parseSha256Sums,
  verifyWebhookSecret,
} from './desktop.service';

const sha256Hex = (value: string) =>
  createHash('sha256').update(value).digest('hex');

function makeReleasePayload(overrides: Record<string, unknown> = {}) {
  return {
    tag_name: 'v0.5.0',
    name: 'AnimeHub Desktop v0.5.0',
    body: '## Changes\n- Added auto-updater',
    html_url:
      'https://github.com/duardor968/animehub-desktop/releases/tag/v0.5.0',
    published_at: '2026-11-27T18:00:00Z',
    draft: false,
    prerelease: false,
    assets: [
      {
        name: 'AnimeHub-0.5.0-win64-setup.exe',
        size: 42_000_000,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-win64-setup.exe',
      },
      {
        name: 'AnimeHub-0.5.0-win64.zip',
        size: 45_000_000,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-win64.zip',
      },
      {
        name: 'AnimeHub-0.5.0-x86_64.AppImage',
        size: 51_000_000,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-x86_64.AppImage',
      },
      {
        name: 'AnimeHub-0.5.0-x86_64.AppImage.zsync',
        size: 120_000,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-x86_64.AppImage.zsync',
      },
      {
        name: 'animehub_0.5.0_amd64.deb',
        size: 48_000_000,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/animehub_0.5.0_amd64.deb',
      },
      {
        name: 'SHA256SUMS.txt',
        size: 512,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/SHA256SUMS.txt',
      },
      {
        name: 'update-win64.json',
        size: 320,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/update-win64.json',
      },
      {
        name: 'update-linux-x64.json',
        size: 320,
        browser_download_url:
          'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/update-linux-x64.json',
      },
    ],
    ...overrides,
  };
}

function createHarness(
  configValues: Record<string, string | undefined> = {},
  initialRow: DesktopRelease | null = null,
) {
  let storedRow: DesktopRelease | null = initialRow;
  const prisma = {
    desktopRelease: {
      findUnique: vi.fn(({ where }: { where: { channel: string } }) =>
        Promise.resolve(
          storedRow && storedRow.channel === where.channel ? storedRow : null,
        ),
      ),
      upsert: vi.fn(
        ({
          where,
          create,
          update,
        }: {
          where: { channel: string };
          create: Omit<DesktopRelease, 'updatedAt'>;
          update: Omit<DesktopRelease, 'channel' | 'updatedAt'>;
        }) => {
          const now = new Date();
          storedRow =
            storedRow && storedRow.channel === where.channel
              ? { ...storedRow, ...update, updatedAt: now }
              : { ...create, updatedAt: now };
          return Promise.resolve(storedRow);
        },
      ),
    },
  };
  const service = new DesktopService(
    prisma as unknown as PrismaService,
    new ConfigService(configValues),
  );
  return {
    service,
    prisma,
    getRow: () => storedRow,
    setRow: (row: DesktopRelease | null) => {
      storedRow = row;
    },
  };
}

function textResponse(body: string, status = 200) {
  return new Response(body, { status });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('DesktopService pure helpers', () => {
  it('parses SHA256SUMS.txt in GNU, binary-mode, and path-prefixed formats', () => {
    const h1 = 'A'.repeat(64);
    const h2 = 'b'.repeat(64);
    const h3 = 'c'.repeat(64);
    const sums = parseSha256Sums(
      [
        '# release checksums',
        `${h1}  AnimeHub-0.5.0-win64-setup.exe`,
        `${h2} *./dist/AnimeHub-0.5.0-win64.zip`,
        `${h3} animehub_0.5.0_amd64.deb`,
        'not-a-valid-line',
        '',
      ].join('\n'),
    );

    expect(sums.get('AnimeHub-0.5.0-win64-setup.exe')).toBe(h1.toLowerCase());
    expect(sums.get('dist/AnimeHub-0.5.0-win64.zip')).toBe(h2);
    expect(sums.get('AnimeHub-0.5.0-win64.zip')).toBe(h2);
    expect(sums.get('animehub_0.5.0_amd64.deb')).toBe(h3);
    expect(sums.size).toBe(4);
  });

  it('compares semver tags accurately without lexicographical bugs', () => {
    const t1 = new Date('2026-11-01T00:00:00Z');
    const t2 = new Date('2026-11-02T00:00:00Z');
    expect(
      isStrictlyNewerRelease(
        { tag: 'v0.5.0', publishedAt: t2 },
        { tag: 'v0.4.0', publishedAt: t1 },
      ),
    ).toBe(true);
    expect(
      isStrictlyNewerRelease(
        { tag: 'v0.10.0', publishedAt: t2 },
        { tag: 'v0.9.0', publishedAt: t1 },
      ),
    ).toBe(true);
    expect(
      isStrictlyNewerRelease(
        { tag: 'v0.5.0', publishedAt: t2 },
        { tag: 'v0.5.0', publishedAt: t1 },
      ),
    ).toBe(false);
    expect(
      isStrictlyNewerRelease(
        { tag: '0.5.0', publishedAt: t2 },
        { tag: 'v0.5.0', publishedAt: t1 },
      ),
    ).toBe(false);
    expect(
      isStrictlyNewerRelease(
        { tag: 'v0.4.9', publishedAt: t2 },
        { tag: 'v0.5.0', publishedAt: t1 },
      ),
    ).toBe(false);
    expect(
      isStrictlyNewerRelease(
        { tag: 'v0.5.0', publishedAt: t2 },
        { tag: 'v0.5.0-rc.1', publishedAt: t1 },
      ),
    ).toBe(true);
    expect(normalizeVersionFromTag('v0.5.0')).toBe('0.5.0');
    expect(normalizeVersionFromTag('0.5.0')).toBe('0.5.0');
  });

  it('injects DESKTOP_MIRROR_BASE_URL ahead of the GitHub download URL', () => {
    const githubUrl =
      'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-win64-setup.exe';
    expect(
      buildAssetUrls(githubUrl, 'v0.5.0', 'AnimeHub-0.5.0-win64-setup.exe'),
    ).toEqual([githubUrl]);
    expect(
      buildAssetUrls(
        githubUrl,
        'v0.5.0',
        'AnimeHub-0.5.0-win64-setup.exe',
        'https://mirror.duardo.dev/desktop///',
      ),
    ).toEqual([
      'https://mirror.duardo.dev/desktop/v0.5.0/AnimeHub-0.5.0-win64-setup.exe',
      githubUrl,
    ]);
  });

  it('verifies webhook secrets with 503 when unset and 401 on invalid credentials', () => {
    expect(() => verifyWebhookSecret('Bearer any', undefined)).toThrow(
      ServiceUnavailableException,
    );
    expect(() => verifyWebhookSecret('Bearer any', '   ')).toThrow(
      ServiceUnavailableException,
    );
    expect(() => verifyWebhookSecret(undefined, 'super-secret')).toThrow(
      UnauthorizedException,
    );
    expect(() => verifyWebhookSecret('Basic abc', 'super-secret')).toThrow(
      UnauthorizedException,
    );
    expect(() => verifyWebhookSecret('Bearer short', 'super-secret')).toThrow(
      UnauthorizedException,
    );
    expect(() =>
      verifyWebhookSecret('Bearer wrong-secret-of-other-len', 'super-secret'),
    ).toThrow(UnauthorizedException);
    expect(() =>
      verifyWebhookSecret('Bearer super-secret', 'super-secret'),
    ).not.toThrow();
  });

  it('validates desktop environment variables cleanly', () => {
    const base = { DATABASE_URL: 'postgresql://user:pass@localhost:5432/db' };
    expect(validateEnvironment(base).DESKTOP_GITHUB_REPO).toBe(
      'duardor968/animehub-desktop',
    );
    expect(
      validateEnvironment({ ...base, DESKTOP_GITHUB_REPO: '' })
        .DESKTOP_GITHUB_REPO,
    ).toBe('duardor968/animehub-desktop');
    expect(
      validateEnvironment({
        ...base,
        DESKTOP_MIRROR_BASE_URL: 'https://s3.duardo.dev/desktop',
      }).DESKTOP_MIRROR_BASE_URL,
    ).toBe('https://s3.duardo.dev/desktop');
    expect(() =>
      validateEnvironment({
        ...base,
        DESKTOP_MIRROR_BASE_URL: 'http://insecure.example.com/desktop',
      }),
    ).toThrow();
    expect(() =>
      validateEnvironment({
        ...base,
        DESKTOP_GITHUB_REPO: 'invalid-repo-name',
      }),
    ).toThrow();
  });
});

describe('DesktopService sync & cache behavior', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses full release with signed manifests, SHA256SUMS.txt, .zsync pairing, and mirror URLs', async () => {
    const winEnvelope = {
      schemaVersion: 1,
      payload: { version: '0.5.0', target: 'win64' },
      signature: 'ed25519-sig-win',
    };
    const linuxEnvelope = {
      schemaVersion: 1,
      payload: { version: '0.5.0', target: 'linux-x64' },
      signature: 'ed25519-sig-linux',
    };
    const winEnvelopeText = JSON.stringify(winEnvelope);
    const linuxEnvelopeText = JSON.stringify(linuxEnvelope);
    const installerHash = '1'.repeat(64);
    const portableHash = '2'.repeat(64);
    const appImageHash = '3'.repeat(64);
    const debHash = '4'.repeat(64);
    const winManifestHash = sha256Hex(winEnvelopeText);

    const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/releases/latest')) {
        expect(init?.headers).toMatchObject({
          Accept: 'application/vnd.github+json',
          'User-Agent': 'animehub-api',
          Authorization: 'Bearer gh-token-123',
        });
        return Promise.resolve(jsonResponse(makeReleasePayload()));
      }
      // Token must never be forwarded to release asset download URLs.
      expect(init?.headers).not.toHaveProperty('Authorization');
      if (url.endsWith('/SHA256SUMS.txt')) {
        return Promise.resolve(
          textResponse(
            [
              `${installerHash}  AnimeHub-0.5.0-win64-setup.exe`,
              `${portableHash}  AnimeHub-0.5.0-win64.zip`,
              `${appImageHash}  AnimeHub-0.5.0-x86_64.AppImage`,
              `${debHash}  animehub_0.5.0_amd64.deb`,
              `${winManifestHash}  update-win64.json`,
            ].join('\n'),
          ),
        );
      }
      if (url.endsWith('/update-win64.json')) {
        return Promise.resolve(textResponse(winEnvelopeText));
      }
      if (url.endsWith('/update-linux-x64.json')) {
        return Promise.resolve(textResponse(linuxEnvelopeText));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness({
      DESKTOP_GITHUB_REPO: 'duardor968/animehub-desktop',
      DESKTOP_GITHUB_TOKEN: 'gh-token-123',
      DESKTOP_RELEASE_WEBHOOK_SECRET: 'hook-secret',
      DESKTOP_MIRROR_BASE_URL: 'https://mirror.duardo.dev/releases/',
    });

    const result = await h.service.syncFromWebhook('Bearer hook-secret');

    expect(result).toEqual({
      data: {
        version: '0.5.0',
        tag: 'v0.5.0',
        channel: 'stable',
        publishedAt: '2026-11-27T18:00:00.000Z',
        notes: '## Changes\n- Added auto-updater',
        releaseUrl:
          'https://github.com/duardor968/animehub-desktop/releases/tag/v0.5.0',
        paused: false,
        minSupportedVersion: null,
        assets: {
          windowsInstaller: {
            fileName: 'AnimeHub-0.5.0-win64-setup.exe',
            size: 42_000_000,
            sha256: installerHash,
            urls: [
              'https://mirror.duardo.dev/releases/v0.5.0/AnimeHub-0.5.0-win64-setup.exe',
              'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-win64-setup.exe',
            ],
          },
          windowsPortable: {
            fileName: 'AnimeHub-0.5.0-win64.zip',
            size: 45_000_000,
            sha256: portableHash,
            urls: [
              'https://mirror.duardo.dev/releases/v0.5.0/AnimeHub-0.5.0-win64.zip',
              'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-win64.zip',
            ],
          },
          linuxAppImage: {
            fileName: 'AnimeHub-0.5.0-x86_64.AppImage',
            size: 51_000_000,
            sha256: appImageHash,
            urls: [
              'https://mirror.duardo.dev/releases/v0.5.0/AnimeHub-0.5.0-x86_64.AppImage',
              'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-x86_64.AppImage',
            ],
            zsyncUrl:
              'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/AnimeHub-0.5.0-x86_64.AppImage.zsync',
          },
          linuxDeb: {
            fileName: 'animehub_0.5.0_amd64.deb',
            size: 48_000_000,
            sha256: debHash,
            urls: [
              'https://mirror.duardo.dev/releases/v0.5.0/animehub_0.5.0_amd64.deb',
              'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/animehub_0.5.0_amd64.deb',
            ],
          },
        },
        manifests: {
          win64: {
            url: 'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/update-win64.json',
            sha256: winManifestHash,
            envelope: winEnvelope,
          },
          linuxX64: {
            url: 'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/update-linux-x64.json',
            sha256: sha256Hex(linuxEnvelopeText),
            envelope: linuxEnvelope,
          },
        },
      },
    });
  });

  it('gracefully parses v0.4.0-style releases without signed manifests or .zsync', async () => {
    const installerHash = 'a'.repeat(64);
    const release = makeReleasePayload({
      tag_name: 'v0.4.0',
      body: null,
      assets: [
        {
          name: 'AnimeHub-0.4.0-win64-setup.exe',
          size: 40_000_000,
          browser_download_url:
            'https://github.com/duardor968/animehub-desktop/releases/download/v0.4.0/AnimeHub-0.4.0-win64-setup.exe',
        },
        {
          name: 'AnimeHub-0.4.0-x86_64.AppImage',
          size: 50_000_000,
          browser_download_url:
            'https://github.com/duardor968/animehub-desktop/releases/download/v0.4.0/AnimeHub-0.4.0-x86_64.AppImage',
          digest: `sha256:${'f'.repeat(64)}`,
        },
        {
          name: 'SHA256SUMS.txt',
          size: 128,
          browser_download_url:
            'https://github.com/duardor968/animehub-desktop/releases/download/v0.4.0/SHA256SUMS.txt',
        },
      ],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) =>
        String(input).endsWith('/SHA256SUMS.txt')
          ? Promise.resolve(
              textResponse(`${installerHash}  AnimeHub-0.4.0-win64-setup.exe`),
            )
          : Promise.resolve(jsonResponse(release)),
      ),
    );

    const h = createHarness();
    const { data } = await h.service.syncLatestRelease('stable');

    expect(data.version).toBe('0.4.0');
    expect(data.notes).toBe('');
    expect(data.assets.windowsInstaller?.sha256).toBe(installerHash);
    expect(data.assets.windowsPortable).toBeNull();
    expect(data.assets.linuxAppImage?.zsyncUrl).toBeNull();
    expect(data.assets.linuxAppImage?.sha256).toBe('f'.repeat(64));
    expect(data.assets.linuxDeb).toBeNull();
    expect(data.manifests).toEqual({ win64: null, linuxX64: null });
  });

  it('preserves paused & minSupportedVersion on same-tag or rollback sync and resets paused only on strictly newer tag', async () => {
    const baseRow: DesktopRelease = {
      channel: 'stable',
      version: '0.4.0',
      tag: 'v0.4.0',
      publishedAt: new Date('2026-11-20T00:00:00Z'),
      notes: 'old',
      releaseUrl:
        'https://github.com/duardor968/animehub-desktop/releases/tag/v0.4.0',
      paused: true,
      minSupportedVersion: '0.3.0',
      assets: {
        windowsInstaller: null,
        windowsPortable: null,
        linuxAppImage: null,
        linuxDeb: null,
      },
      manifests: { win64: null, linuxX64: null },
      syncedAt: new Date('2026-11-20T00:05:00Z'),
      updatedAt: new Date('2026-11-20T00:05:00Z'),
    };
    const h = createHarness({}, baseRow);

    const mockRelease = (tag: string, publishedAt: string) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve(
            jsonResponse(
              makeReleasePayload({
                tag_name: tag,
                published_at: publishedAt,
                assets: [],
              }),
            ),
          ),
        ),
      );

    // 1. Same-tag re-sync preserves paused=true and minSupportedVersion.
    mockRelease('v0.4.0', '2026-11-20T00:00:00Z');
    const sameTag = await h.service.syncLatestRelease('stable');
    expect(sameTag.data.paused).toBe(true);
    expect(sameTag.data.minSupportedVersion).toBe('0.3.0');

    // 2. Older tag (rollback) preserves paused=true and minSupportedVersion.
    mockRelease('v0.3.9', '2026-11-21T00:00:00Z');
    const olderTag = await h.service.syncLatestRelease('stable');
    expect(olderTag.data.paused).toBe(true);
    expect(olderTag.data.minSupportedVersion).toBe('0.3.0');

    // Restore v0.4.0 with paused=true before testing upgrade.
    h.setRow({ ...baseRow });

    // 3. Strictly newer tag resets paused=false while keeping minSupportedVersion.
    mockRelease('v0.5.0', '2026-11-27T18:00:00Z');
    const newerTag = await h.service.syncLatestRelease('stable');
    expect(newerTag.data.version).toBe('0.5.0');
    expect(newerTag.data.paused).toBe(false);
    expect(newerTag.data.minSupportedVersion).toBe('0.3.0');
  });

  describe('a release paused by hand while it is being synced', () => {
    const stored: DesktopRelease = {
      channel: 'stable',
      version: '0.5.0',
      tag: 'v0.5.0',
      publishedAt: new Date('2026-11-27T18:00:00Z'),
      notes: 'old',
      releaseUrl:
        'https://github.com/duardor968/animehub-desktop/releases/tag/v0.5.0',
      paused: false,
      minSupportedVersion: null,
      assets: {
        windowsInstaller: null,
        windowsPortable: null,
        linuxAppImage: null,
        linuxDeb: null,
      },
      manifests: { win64: null, linuxX64: null },
      syncedAt: new Date('2026-11-27T18:01:00Z'),
      updatedAt: new Date('2026-11-27T18:01:00Z'),
    };

    /** Someone writes to the row while GitHub answers. */
    function pausedDuring(answer: () => Response) {
      const h = createHarness({}, { ...stored });
      vi.stubGlobal(
        'fetch',
        vi.fn(() => {
          h.setRow({
            ...h.getRow()!,
            paused: true,
            minSupportedVersion: '0.4.0',
          });
          return Promise.resolve(answer());
        }),
      );
      return h;
    }
    const released = (tag: string, etag?: string) => () =>
      new Response(
        JSON.stringify(makeReleasePayload({ tag_name: tag, assets: [] })),
        { headers: etag ? { etag } : {} },
      );

    it.each(['v0.5.0', 'v0.4.9'])(
      'stays paused when GitHub answers %s',
      async (tag) => {
        const h = pausedDuring(released(tag));
        await h.service.syncLatestRelease('stable');

        expect(h.getRow()).toMatchObject({
          paused: true,
          minSupportedVersion: '0.4.0',
        });
        const { update } = h.prisma.desktopRelease.upsert.mock.calls[0][0];
        expect(update).not.toHaveProperty('paused');
        expect(update).not.toHaveProperty('minSupportedVersion');
        expect((await h.service.getLatest('stable')).data.paused).toBe(true);
      },
    );

    it('is released by a newer version, which keeps the minimum version', async () => {
      const h = pausedDuring(released('v0.6.0'));
      await h.service.syncLatestRelease('stable');

      expect(h.getRow()).toMatchObject({
        version: '0.6.0',
        paused: false,
        minSupportedVersion: '0.4.0',
      });
    });

    it('is seen within a minute when GitHub has nothing new', async () => {
      vi.useFakeTimers();
      try {
        const h = createHarness({}, { ...stored });
        vi.stubGlobal(
          'fetch',
          vi.fn(() => Promise.resolve(released('v0.5.0', 'W/"r"')())),
        );
        await h.service.syncLatestRelease('stable');
        await vi.advanceTimersByTimeAsync(DESKTOP_RELEASE_CACHE_TTL_MS - 1);
        vi.stubGlobal(
          'fetch',
          vi.fn(() => {
            h.setRow({ ...h.getRow()!, paused: true });
            return Promise.resolve(new Response(null, { status: 304 }));
          }),
        );
        await h.service.syncLatestRelease('stable');
        await vi.advanceTimersByTimeAsync(1);

        expect((await h.service.getLatest('stable')).data.paused).toBe(true);
        expect(DESKTOP_RELEASE_CACHE_TTL_MS).toBe(60_000);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('serves cached row on getLatest without calling GitHub', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const cached: DesktopRelease = {
      channel: 'stable',
      version: '0.4.0',
      tag: 'v0.4.0',
      publishedAt: new Date('2026-11-20T00:00:00Z'),
      notes: 'Cached notes',
      releaseUrl:
        'https://github.com/duardor968/animehub-desktop/releases/tag/v0.4.0',
      paused: false,
      minSupportedVersion: null,
      assets: {
        windowsInstaller: null,
        windowsPortable: null,
        linuxAppImage: null,
        linuxDeb: null,
      },
      manifests: { win64: null, linuxX64: null },
      syncedAt: new Date('2026-11-20T00:01:00Z'),
      updatedAt: new Date('2026-11-20T00:01:00Z'),
    };
    const h = createHarness({}, cached);

    const response = await h.service.getLatest('stable');

    expect(response.data.version).toBe('0.4.0');
    expect(response.data.notes).toBe('Cached notes');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('coalesces concurrent cold-start getLatest requests into a single GitHub fetch', async () => {
    let releaseFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          releaseFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    const first = h.service.getLatest('stable');
    const second = h.service.getLatest('stable');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    releaseFetch(jsonResponse(makeReleasePayload({ assets: [] })));
    const [r1, r2] = await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1.data.version).toBe('0.5.0');
    expect(r2.data.version).toBe('0.5.0');
  });

  it('throws 404 on cold-start getLatest when GitHub has no release or is unreachable', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(textResponse('Not Found', 404))),
    );
    const h = createHarness();
    await expect(h.service.getLatest('stable')).rejects.toThrow(
      NotFoundException,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network down'))),
    );
    await expect(h.service.getLatest('stable')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('propagates database outage errors instead of masking them as 404 during cold-start sync', async () => {
    const dbTimeout = new Prisma.PrismaClientKnownRequestError('Timeout', {
      code: 'P2039',
      clientVersion: '7.10.0',
      meta: { driverAdapterError: { cause: { originalCode: '57014' } } },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(jsonResponse(makeReleasePayload({ assets: [] }))),
      ),
    );
    const h = createHarness();
    h.prisma.desktopRelease.upsert.mockRejectedValueOnce(dbTimeout);

    await expect(h.service.getLatest('stable')).rejects.toBe(dbTimeout);
  });

  it('rejects malformed GitHub payloads, non-JSON responses, drafts, and broken SHA256SUMS downloads', async () => {
    const h = createHarness();

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(textResponse('not-json', 200))),
    );
    await expect(h.service.syncLatestRelease('stable')).rejects.toThrow(
      ServiceUnavailableException,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jsonResponse({ tag_name: '' }))),
    );
    await expect(h.service.syncLatestRelease('stable')).rejects.toThrow(
      ServiceUnavailableException,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(makeReleasePayload({ draft: true, assets: [] })),
        ),
      ),
    );
    await expect(h.service.syncLatestRelease('stable')).rejects.toThrow(
      NotFoundException,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(makeReleasePayload({ prerelease: true, assets: [] })),
        ),
      ),
    );
    await expect(h.service.syncLatestRelease('stable')).rejects.toThrow(
      NotFoundException,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(textResponse('rate limited', 403))),
    );
    await expect(h.service.syncLatestRelease('stable')).rejects.toThrow(
      ServiceUnavailableException,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) =>
        String(input).endsWith('/SHA256SUMS.txt')
          ? Promise.resolve(textResponse('upstream error', 502))
          : Promise.resolve(jsonResponse(makeReleasePayload())),
      ),
    );
    await expect(h.service.syncLatestRelease('stable')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('keeps release sync healthy when an optional manifest asset returns invalid JSON', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const release = makeReleasePayload({
      assets: [
        {
          name: 'update-win64.json',
          size: 32,
          browser_download_url:
            'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/update-win64.json',
        },
      ],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) =>
        String(input).endsWith('/update-win64.json')
          ? Promise.resolve(textResponse('{broken-json'))
          : Promise.resolve(jsonResponse(release)),
      ),
    );

    const h = createHarness();
    const { data } = await h.service.syncLatestRelease('stable');
    expect(data.manifests.win64).toEqual({
      url: 'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/update-win64.json',
      sha256: '',
      envelope: null,
    });
  });

  it('caches latest DesktopRelease in memory so a second getLatest does not hit the DB', async () => {
    vi.useFakeTimers();
    try {
      const cached: DesktopRelease = {
        channel: 'stable',
        version: '0.5.0',
        tag: 'v0.5.0',
        publishedAt: new Date('2026-11-27T18:00:00Z'),
        notes: 'Cached notes',
        releaseUrl:
          'https://github.com/duardor968/animehub-desktop/releases/tag/v0.5.0',
        paused: false,
        minSupportedVersion: null,
        assets: {
          windowsInstaller: null,
          windowsPortable: null,
          linuxAppImage: null,
          linuxDeb: null,
        },
        manifests: { win64: null, linuxX64: null },
        syncedAt: new Date('2026-11-27T18:01:00Z'),
        updatedAt: new Date('2026-11-27T18:01:00Z'),
      };
      const h = createHarness({}, cached);

      const first = await h.service.getLatest('stable');
      const second = await h.service.getLatest('stable');

      expect(first).toEqual(second);
      expect(h.prisma.desktopRelease.findUnique).toHaveBeenCalledTimes(1);

      // Once the cache TTL expires, the next read refreshes from DB.
      await vi.advanceTimersByTimeAsync(DESKTOP_RELEASE_CACHE_TTL_MS + 1);
      await h.service.getLatest('stable');
      expect(h.prisma.desktopRelease.findUnique).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls GitHub with If-None-Match ETag and skips asset downloads and DB writes on 304', async () => {
    const fetchMock = vi
      .fn<(input: string | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeReleasePayload({ assets: [] })), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            etag: 'W/"release-v0.5.0"',
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 304,
          headers: { etag: 'W/"release-v0.5.0"' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    const first = await h.service.syncLatestRelease('stable');
    const second = await h.service.syncLatestRelease('stable');

    expect(first.data.version).toBe('0.5.0');
    expect(second.data.version).toBe('0.5.0');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty(
      'If-None-Match',
    );
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
      'If-None-Match': 'W/"release-v0.5.0"',
    });
    expect(h.prisma.desktopRelease.upsert).toHaveBeenCalledTimes(1);
  });

  it('does not store GitHub ETag when an expected manifest has envelope === null so the next sync repairs it', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const release = makeReleasePayload({
      assets: [
        {
          name: 'update-win64.json',
          size: 32,
          browser_download_url:
            'https://github.com/duardor968/animehub-desktop/releases/download/v0.5.0/update-win64.json',
        },
      ],
    });
    const validEnvelope = { schemaVersion: 1, payload: { version: '0.5.0' } };
    let manifestCall = 0;
    let releaseCall = 0;
    const fetchMock = vi.fn<
      (input: string | URL, init?: RequestInit) => Promise<Response>
    >((input) => {
      const url = String(input);
      if (url.endsWith('/releases/latest')) {
        releaseCall += 1;
        if (releaseCall <= 2) {
          return Promise.resolve(
            new Response(JSON.stringify(release), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                etag: 'W/"release-v0.5.0"',
              },
            }),
          );
        }
        return Promise.resolve(
          new Response(null, {
            status: 304,
            headers: { etag: 'W/"release-v0.5.0"' },
          }),
        );
      }
      manifestCall += 1;
      return Promise.resolve(
        textResponse(
          manifestCall === 1 ? '{broken-json' : JSON.stringify(validEnvelope),
        ),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    const first = await h.service.syncLatestRelease('stable');
    expect(first.data.manifests.win64?.envelope).toBeNull();

    // Second sync must NOT send If-None-Match because first sync had a null envelope.
    const second = await h.service.syncLatestRelease('stable');
    expect(second.data.manifests.win64?.envelope).toEqual(validEnvelope);
    const releaseHeaders = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/releases/latest'))
      .map(([, init]) => init?.headers);
    expect(releaseHeaders[0]).not.toHaveProperty('If-None-Match');
    expect(releaseHeaders[1]).not.toHaveProperty('If-None-Match');

    // Third sync sends the stored ETag now that manifests are complete.
    const third = await h.service.syncLatestRelease('stable');
    expect(third.data.manifests.win64?.envelope).toEqual(validEnvelope);
    const thirdReleaseHeaders = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/releases/latest'))
      .at(-1)?.[1]?.headers;
    expect(thirdReleaseHeaders).toMatchObject({
      'If-None-Match': 'W/"release-v0.5.0"',
    });
  });
});
