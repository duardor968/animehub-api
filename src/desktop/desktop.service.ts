import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { DesktopRelease, Prisma } from '../generated/prisma/client';
import { databaseUnavailableReason } from '../prisma/database-unavailable';
import { PrismaService } from '../prisma/prisma.service';
import {
  type DesktopReleaseAppImageAssetDto,
  type DesktopReleaseAssetDto,
  type DesktopReleaseAssetsDto,
  type DesktopReleaseDto,
  type DesktopReleaseManifestDto,
  type DesktopReleaseManifestSelection,
  type DesktopReleaseManifestsDto,
  type DesktopReleaseResponseDto,
} from './desktop.dto';

export const DEFAULT_DESKTOP_GITHUB_REPO = 'duardor968/animehub-desktop';
export const GITHUB_FETCH_TIMEOUT_MS = 15_000;
export const DESKTOP_RELEASE_CACHE_TTL_MS = 5 * 60_000;
const GITHUB_USER_AGENT = 'animehub-api';
const MAX_CHECKSUMS_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

const githubAssetSchema = z.object({
  name: z.string().trim().min(1),
  size: z.number().int().nonnegative(),
  browser_download_url: z.url(),
  digest: z.string().nullish(),
});

const githubReleaseSchema = z.object({
  tag_name: z.string().trim().min(1),
  name: z.string().nullish(),
  body: z.string().nullish(),
  html_url: z.url(),
  published_at: z.string().trim().min(1),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(githubAssetSchema),
});

type GithubAsset = z.infer<typeof githubAssetSchema>;

const storedAssetSchema = z.object({
  fileName: z.string(),
  size: z.number(),
  sha256: z.string(),
  urls: z.array(z.string()),
});

const storedAppImageAssetSchema = storedAssetSchema.extend({
  zsyncUrl: z.string().nullable(),
});

const storedAssetsSchema = z.object({
  windowsInstaller: storedAssetSchema.nullable(),
  windowsPortable: storedAssetSchema.nullable(),
  linuxAppImage: storedAppImageAssetSchema.nullable(),
  linuxDeb: storedAssetSchema.nullable(),
});

const storedManifestSchema = z.object({
  url: z.string(),
  sha256: z.string(),
  envelope: z.record(z.string(), z.unknown()).nullable(),
});

const storedManifestsSchema = z.object({
  win64: storedManifestSchema.nullable(),
  linuxX64: storedManifestSchema.nullable(),
});

const SEMVER_PATTERN =
  /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(tag: string) {
  const match = SEMVER_PATTERN.exec(tag.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareSemverIdentifiers(a: string, b: string) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return Number(a) - Number(b);
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a.localeCompare(b);
}

/**
 * Returns true only when `incoming` represents a strictly newer version than
 * `existing`. Same tag or rollbacks return false so an emergency `paused`
 * kill-switch stays active until a newer release is published.
 */
export function isStrictlyNewerRelease(
  incoming: { tag: string; publishedAt: Date },
  existing: { tag: string; publishedAt: Date },
): boolean {
  if (incoming.tag.trim() === existing.tag.trim()) return false;

  const incomingSemver = parseSemver(incoming.tag);
  const existingSemver = parseSemver(existing.tag);
  if (incomingSemver && existingSemver) {
    if (incomingSemver.major !== existingSemver.major) {
      return incomingSemver.major > existingSemver.major;
    }
    if (incomingSemver.minor !== existingSemver.minor) {
      return incomingSemver.minor > existingSemver.minor;
    }
    if (incomingSemver.patch !== existingSemver.patch) {
      return incomingSemver.patch > existingSemver.patch;
    }
    const incomingPre = incomingSemver.prerelease;
    const existingPre = existingSemver.prerelease;
    if (incomingPre.length === 0 && existingPre.length === 0) return false;
    if (incomingPre.length === 0) return true;
    if (existingPre.length === 0) return false;
    const length = Math.max(incomingPre.length, existingPre.length);
    for (let index = 0; index < length; index++) {
      const left = incomingPre[index];
      const right = existingPre[index];
      if (left === undefined) return false;
      if (right === undefined) return true;
      const diff = compareSemverIdentifiers(left, right);
      if (diff !== 0) return diff > 0;
    }
    return false;
  }

  return incoming.publishedAt.getTime() > existing.publishedAt.getTime();
}

export function normalizeVersionFromTag(tag: string): string {
  return tag.trim().replace(/^[vV]/, '');
}

export function parseSha256Sums(content: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const rawPath = match[2].trim().replace(/^\.\//, '');
    if (!rawPath) continue;
    checksums.set(rawPath, hash);
    const basename = rawPath.split('/').pop();
    if (basename && basename !== rawPath) {
      checksums.set(basename, hash);
    }
  }
  return checksums;
}

export function buildAssetUrls(
  githubUrl: string,
  tag: string,
  fileName: string,
  mirrorBaseUrl?: string,
): string[] {
  const base = mirrorBaseUrl?.trim().replace(/\/+$/, '');
  if (!base) return [githubUrl];
  const mirrorUrl = `${base}/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
  return mirrorUrl === githubUrl ? [githubUrl] : [mirrorUrl, githubUrl];
}

export function verifyWebhookSecret(
  authorization: string | undefined,
  configuredSecret: string | undefined,
): void {
  const secret = configuredSecret?.trim();
  if (!secret) {
    throw new ServiceUnavailableException(
      'Desktop release sync webhook is not configured.',
    );
  }
  const parts = authorization?.trim().split(/\s+/) ?? [];
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    throw new UnauthorizedException('Invalid or missing bearer secret.');
  }
  const expectedDigest = createHash('sha256').update(secret).digest();
  const providedDigest = createHash('sha256').update(parts[1]).digest();
  if (!timingSafeEqual(expectedDigest, providedDigest)) {
    throw new UnauthorizedException('Invalid or missing bearer secret.');
  }
}

/**
 * Keeps only the selected update manifests; the others come back as null. The
 * signed envelopes are almost the whole response, and each client needs at
 * most its own. `all` returns the response untouched.
 */
export function selectManifests(
  response: DesktopReleaseResponseDto,
  selection: DesktopReleaseManifestSelection,
): DesktopReleaseResponseDto {
  if (selection === 'all') return response;
  const { manifests } = response.data;
  return {
    data: {
      ...response.data,
      manifests: {
        win64: selection === 'win64' ? manifests.win64 : null,
        linuxX64: selection === 'linuxX64' ? manifests.linuxX64 : null,
      },
    },
  };
}

function resolveAssetSha256(
  asset: GithubAsset,
  checksums: Map<string, string>,
): string {
  const fromSums = checksums.get(asset.name);
  if (fromSums) return fromSums;
  const digestMatch = /^sha256:([a-fA-F0-9]{64})$/i.exec(
    asset.digest?.trim() ?? '',
  );
  return digestMatch ? digestMatch[1].toLowerCase() : '';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createRequestSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

@Injectable()
export class DesktopService {
  private readonly logger = new Logger(DesktopService.name);
  private readonly inFlightSync = new Map<
    string,
    Promise<DesktopReleaseResponseDto>
  >();
  private readonly releaseCache = new Map<
    string,
    { dto: DesktopReleaseDto; cachedAt: number }
  >();
  private readonly githubReleaseEtags = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async getLatest(
    channel: string = 'stable',
  ): Promise<DesktopReleaseResponseDto> {
    const cached = this.releaseCache.get(channel);
    if (cached && Date.now() - cached.cachedAt < DESKTOP_RELEASE_CACHE_TTL_MS) {
      return { data: cached.dto };
    }

    const existing = await this.prisma.desktopRelease.findUnique({
      where: { channel },
    });
    if (existing) {
      const dto = this.toDto(existing);
      this.releaseCache.set(channel, { dto, cachedAt: Date.now() });
      return { data: dto };
    }

    if (channel === 'stable') {
      try {
        return await this.syncLatestRelease(channel);
      } catch (error) {
        if (error instanceof NotFoundException) throw error;
        if (databaseUnavailableReason(error)) throw error;
        this.logger.warn(
          `Cold-start desktop release sync failed for channel "${channel}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    throw new NotFoundException(
      `No desktop release is available for channel "${channel}".`,
    );
  }

  async syncFromWebhook(
    authorization?: string,
  ): Promise<DesktopReleaseResponseDto> {
    verifyWebhookSecret(
      authorization,
      this.config.get<string>('DESKTOP_RELEASE_WEBHOOK_SECRET'),
    );
    return this.syncLatestRelease('stable', { coalesce: false });
  }

  async syncLatestRelease(
    channel: string = 'stable',
    options: { signal?: AbortSignal; coalesce?: boolean } = {},
  ): Promise<DesktopReleaseResponseDto> {
    if (channel !== 'stable') {
      throw new NotFoundException(
        `Desktop release channel "${channel}" is not supported.`,
      );
    }

    const { signal, coalesce = true } = options;
    const running = this.inFlightSync.get(channel);
    if (running) {
      if (coalesce) return running;
      // Wait for an in-flight background sync before running an explicit
      // webhook sync so two DB upserts never interleave and the webhook always
      // fetches the just-published release.
      await running.catch(() => undefined);
    }

    const syncPromise = this.performSync(channel, signal).finally(() => {
      if (this.inFlightSync.get(channel) === syncPromise) {
        this.inFlightSync.delete(channel);
      }
    });
    this.inFlightSync.set(channel, syncPromise);
    return syncPromise;
  }

  private async performSync(
    channel: string,
    signal?: AbortSignal,
  ): Promise<DesktopReleaseResponseDto> {
    const repo =
      this.config.get<string>('DESKTOP_GITHUB_REPO')?.trim() ||
      DEFAULT_DESKTOP_GITHUB_REPO;
    const githubToken = this.config.get<string>('DESKTOP_GITHUB_TOKEN')?.trim();
    const mirrorBaseUrl = this.config
      .get<string>('DESKTOP_MIRROR_BASE_URL')
      ?.trim();

    const existing = await this.prisma.desktopRelease.findUnique({
      where: { channel },
    });
    const etagKey = `${channel}:${repo}`;
    const cachedEtag = existing
      ? this.githubReleaseEtags.get(etagKey)
      : undefined;

    const fetched = await this.fetchLatestGithubRelease(
      repo,
      githubToken,
      cachedEtag,
      signal,
    );
    if (fetched.notModified) {
      if (!existing) {
        throw new ServiceUnavailableException(
          'GitHub releases API returned 304 without a stored release.',
        );
      }
      if (fetched.etag) {
        this.githubReleaseEtags.set(etagKey, fetched.etag);
      }
      const dto = this.toDto(existing);
      this.releaseCache.set(channel, { dto, cachedAt: Date.now() });
      return { data: dto };
    }

    const { release, etag } = fetched;
    const publishedAt = new Date(release.published_at);
    if (Number.isNaN(publishedAt.getTime())) {
      throw new ServiceUnavailableException(
        'GitHub release has an invalid published_at timestamp.',
      );
    }

    const checksumsAsset =
      release.assets.find((asset) => asset.name === 'SHA256SUMS.txt') ??
      release.assets.find(
        (asset) => asset.name.toLowerCase() === 'sha256sums.txt',
      );
    const checksums = checksumsAsset
      ? await this.fetchChecksums(checksumsAsset.browser_download_url, signal)
      : new Map<string, string>();

    const tag = release.tag_name;
    const version = normalizeVersionFromTag(tag);
    const assets = this.mapAssets(
      release.assets,
      checksums,
      tag,
      mirrorBaseUrl,
    );
    const manifests = await this.fetchManifests(
      release.assets,
      checksums,
      signal,
    );

    const isNewer =
      existing !== null &&
      isStrictlyNewerRelease(
        { tag, publishedAt },
        { tag: existing.tag, publishedAt: existing.publishedAt },
      );
    const paused = existing ? (isNewer ? false : existing.paused) : false;
    const minSupportedVersion = existing?.minSupportedVersion ?? null;
    const now = new Date();

    const saved = await this.prisma.desktopRelease.upsert({
      where: { channel },
      create: {
        channel,
        version,
        tag,
        publishedAt,
        notes: release.body ?? '',
        releaseUrl: release.html_url,
        paused: false,
        minSupportedVersion: null,
        assets: assets as unknown as Prisma.InputJsonValue,
        manifests: manifests as unknown as Prisma.InputJsonValue,
        syncedAt: now,
      },
      update: {
        version,
        tag,
        publishedAt,
        notes: release.body ?? '',
        releaseUrl: release.html_url,
        paused,
        minSupportedVersion,
        assets: assets as unknown as Prisma.InputJsonValue,
        manifests: manifests as unknown as Prisma.InputJsonValue,
        syncedAt: now,
      },
    });

    const hasIncompleteManifest =
      (manifests.win64 !== null && manifests.win64.envelope === null) ||
      (manifests.linuxX64 !== null && manifests.linuxX64.envelope === null);
    if (etag && !hasIncompleteManifest) {
      this.githubReleaseEtags.set(etagKey, etag);
    } else {
      this.githubReleaseEtags.delete(etagKey);
    }
    const dto = this.toDto(saved);
    this.releaseCache.set(channel, { dto, cachedAt: Date.now() });
    return { data: dto };
  }

  private async fetchLatestGithubRelease(
    repo: string,
    token: string | undefined,
    etag: string | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { notModified: true; etag?: string }
    | {
        notModified: false;
        release: z.infer<typeof githubReleaseSchema>;
        etag?: string;
      }
  > {
    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': GITHUB_USER_AGENT,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (etag) {
      headers['If-None-Match'] = etag;
    }

    let response: Response;
    try {
      response = await fetch(url, {
        headers,
        signal: createRequestSignal(GITHUB_FETCH_TIMEOUT_MS, signal),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ServiceUnavailableException(
        'Unable to reach GitHub releases API.',
      );
    }

    const responseEtag = response.headers.get('etag')?.trim() || undefined;
    if (response.status === 304) {
      await response.body?.cancel();
      return { notModified: true, etag: responseEtag ?? etag };
    }
    if (response.status === 404) {
      throw new NotFoundException(
        'No published desktop release was found on GitHub.',
      );
    }
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `GitHub releases API responded with HTTP ${response.status}.`,
      );
    }

    let rawPayload: unknown;
    try {
      rawPayload = await response.json();
    } catch {
      throw new ServiceUnavailableException(
        'GitHub releases API returned invalid JSON.',
      );
    }

    const parsed = githubReleaseSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new ServiceUnavailableException(
        'GitHub releases API returned a malformed release payload.',
      );
    }
    if (parsed.data.draft || parsed.data.prerelease) {
      throw new NotFoundException(
        'Latest GitHub release is not a published stable release.',
      );
    }
    return { notModified: false, release: parsed.data, etag: responseEtag };
  }

  private async fetchChecksums(
    url: string,
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    const bytes = await this.fetchAssetBytes(
      url,
      MAX_CHECKSUMS_BYTES,
      'SHA256SUMS.txt',
      signal,
    );
    return parseSha256Sums(bytes.toString('utf8'));
  }

  private async fetchManifests(
    assets: GithubAsset[],
    checksums: Map<string, string>,
    signal?: AbortSignal,
  ): Promise<DesktopReleaseManifestsDto> {
    const win64Asset = assets.find(
      (asset) => asset.name === 'update-win64.json',
    );
    const linuxX64Asset = assets.find(
      (asset) => asset.name === 'update-linux-x64.json',
    );
    const [win64, linuxX64] = await Promise.all([
      win64Asset ? this.fetchManifest(win64Asset, checksums, signal) : null,
      linuxX64Asset
        ? this.fetchManifest(linuxX64Asset, checksums, signal)
        : null,
    ]);
    return { win64, linuxX64 };
  }

  private async fetchManifest(
    asset: GithubAsset,
    checksums: Map<string, string>,
    signal?: AbortSignal,
  ): Promise<DesktopReleaseManifestDto> {
    const listedSha256 = resolveAssetSha256(asset, checksums);
    try {
      const bytes = await this.fetchAssetBytes(
        asset.browser_download_url,
        MAX_MANIFEST_BYTES,
        asset.name,
        signal,
      );
      const computedSha256 = createHash('sha256').update(bytes).digest('hex');
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      const envelope = isPlainRecord(parsed) ? parsed : null;
      if (!envelope) {
        this.logger.warn(
          `Desktop manifest ${asset.name} is not a JSON object; omitting inline envelope.`,
        );
      }
      return {
        url: asset.browser_download_url,
        sha256: listedSha256 || computedSha256,
        envelope,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      this.logger.warn(
        `Unable to embed desktop manifest ${asset.name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        url: asset.browser_download_url,
        sha256: listedSha256,
        envelope: null,
      };
    }
  }

  private async fetchAssetBytes(
    url: string,
    maxBytes: number,
    label: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    let response: Response;
    try {
      // Never forward GITHUB_TOKEN to release asset download redirects.
      response = await fetch(url, {
        headers: { 'User-Agent': GITHUB_USER_AGENT },
        signal: createRequestSignal(GITHUB_FETCH_TIMEOUT_MS, signal),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ServiceUnavailableException(
        `Unable to download ${label} from GitHub release.`,
      );
    }

    if (!response.ok) {
      throw new ServiceUnavailableException(
        `Failed to download ${label} from GitHub release (HTTP ${response.status}).`,
      );
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new ServiceUnavailableException(
        `GitHub release asset ${label} exceeds the maximum allowed size.`,
      );
    }
    return bytes;
  }

  private mapAssets(
    githubAssets: GithubAsset[],
    checksums: Map<string, string>,
    tag: string,
    mirrorBaseUrl?: string,
  ): DesktopReleaseAssetsDto {
    const toAsset = (asset: GithubAsset): DesktopReleaseAssetDto => ({
      fileName: asset.name,
      size: asset.size,
      sha256: resolveAssetSha256(asset, checksums),
      urls: buildAssetUrls(
        asset.browser_download_url,
        tag,
        asset.name,
        mirrorBaseUrl,
      ),
    });

    const installer = githubAssets.find((asset) =>
      asset.name.endsWith('-setup.exe'),
    );
    const portable = githubAssets.find((asset) =>
      asset.name.endsWith('-win64.zip'),
    );
    const appImage = githubAssets.find((asset) =>
      asset.name.endsWith('.AppImage'),
    );
    const deb = githubAssets.find((asset) => asset.name.endsWith('_amd64.deb'));

    let linuxAppImage: DesktopReleaseAppImageAssetDto | null = null;
    if (appImage) {
      const zsync =
        githubAssets.find((asset) => asset.name === `${appImage.name}.zsync`) ??
        githubAssets.find((asset) => asset.name.endsWith('.AppImage.zsync'));
      linuxAppImage = {
        ...toAsset(appImage),
        zsyncUrl: zsync?.browser_download_url ?? null,
      };
    }

    return {
      windowsInstaller: installer ? toAsset(installer) : null,
      windowsPortable: portable ? toAsset(portable) : null,
      linuxAppImage,
      linuxDeb: deb ? toAsset(deb) : null,
    };
  }

  private toDto(row: DesktopRelease): DesktopReleaseDto {
    const parsedAssets = storedAssetsSchema.safeParse(row.assets);
    const parsedManifests = storedManifestsSchema.safeParse(row.manifests);

    return {
      version: row.version,
      tag: row.tag,
      channel: row.channel,
      publishedAt: row.publishedAt.toISOString(),
      notes: row.notes,
      releaseUrl: row.releaseUrl,
      paused: row.paused,
      minSupportedVersion: row.minSupportedVersion,
      assets: parsedAssets.success
        ? parsedAssets.data
        : {
            windowsInstaller: null,
            windowsPortable: null,
            linuxAppImage: null,
            linuxDeb: null,
          },
      manifests: parsedManifests.success
        ? parsedManifests.data
        : { win64: null, linuxX64: null },
    };
  }
}
