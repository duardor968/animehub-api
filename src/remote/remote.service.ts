import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import pLimit from 'p-limit';
import {
  EMPTY,
  catchError,
  from,
  ignoreElements,
  interval,
  mergeMap,
} from 'rxjs';
import { Prisma, RemoteRequest } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { browserName } from './browser-name';
import { RemoteEvents, SessionEvent } from './remote-events';
import {
  AckRemoteRequestDto,
  CreateRemoteRequestDto,
  DestinationProfileDto,
  PublishProfilesDto,
} from './remote.dto';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const profileFingerprint = (profiles: DestinationProfileDto[]) =>
  JSON.stringify(
    profiles
      .map((p) => [p.id, p.label, p.engine, p.isDefault])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
type Tx = Prisma.TransactionClient;
/** Times a write is tried while others keep winning the same rows. */
const WRITE_ATTEMPTS = 10;
/** The longest wait before a retry; all of them together stay under 3 s. */
const WRITE_WAIT_MAX_MS = 500;
/**
 * Whether PostgreSQL refused the transaction because of a concurrent one, so
 * that trying it again is right. Prisma gives its error code to a statement
 * refused; a COMMIT refused arrives as the driver adapter's own error.
 */
function isWriteConflict(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError)
    return ['P2034', 'P2002'].includes(error.code);
  return (
    error instanceof Error &&
    error.name === 'DriverAdapterError' &&
    (error.cause as { kind?: unknown } | undefined)?.kind ===
      'TransactionWriteConflict'
  );
}
export function remoteToken(header: string | undefined) {
  if (!header || !/^Bearer [A-Za-z0-9_-]{43}$/.test(header))
    throw new UnauthorizedException();
  return hash(header.slice(7));
}
function publicRequest(row: RemoteRequest) {
  return {
    id: row.id,
    deviceId: row.deviceId,
    animeSlug: row.animeSlug,
    episodeNumbers: row.episodeNumbers,
    profileId: row.profileId,
    profileRevision: row.profileRevision,
    engine: row.engine,
    status: row.status,
    reason: row.reason,
  };
}
@Injectable()
export class RemoteService {
  /**
   * One write at a time. On tables this small PostgreSQL refuses concurrent
   * serializable transactions even when they touch different devices; only
   * another replica's can still collide.
   */
  private readonly writes = pLimit(1);
  constructor(
    private readonly db: PrismaService,
    private readonly events: RemoteEvents,
  ) {}
  async withTitles<T extends { animeSlug: string }>(
    value: T,
  ): Promise<T & { animeTitle: string | null }>;
  async withTitles<T extends { animeSlug: string }>(value: {
    requests: T[];
  }): Promise<{ requests: (T & { animeTitle: string | null })[] }>;
  async withTitles<T extends { animeSlug: string }>(
    value: T | { requests: T[] },
  ) {
    const rows = 'requests' in value ? value.requests : [value];
    const titles = new Map(
      (
        await this.db.anime.findMany({
          where: {
            slug: { in: [...new Set(rows.map((row) => row.animeSlug))] },
          },
          select: { slug: true, title: true },
        })
      ).map((anime) => [anime.slug, anime.title]),
    );
    const present = (row: T) => ({
      ...row,
      animeTitle: titles.get(row.animeSlug) ?? null,
    });
    return 'requests' in value
      ? { requests: rows.map(present) }
      : present(value);
  }
  /** Runs `work` in a serializable transaction, after the ones asked before. */
  private write<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.writes(() => this.tryWrite(work));
  }
  /**
   * Tries `work` again after each conflict. The waits are random and grow so
   * that the writers that collided spread out.
   */
  private async tryWrite<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.db.$transaction(work, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        if (attempt === WRITE_ATTEMPTS || !isWriteConflict(error)) throw error;
      }
      await sleep(
        Math.random() * Math.min(WRITE_WAIT_MAX_MS, 10 * 2 ** attempt),
      );
    }
  }
  private async device(tx: Tx, authorization?: string) {
    const row = await tx.remoteDevice.findUnique({
      where: { tokenHash: remoteToken(authorization) },
    });
    if (!row) throw new UnauthorizedException();
    return row;
  }
  private async session(tx: Tx, authorization?: string) {
    const row = await tx.remoteSession.findUnique({
      where: { tokenHash: remoteToken(authorization) },
    });
    if (!row) throw new UnauthorizedException();
    return row;
  }
  async register(name: string) {
    const token = secret();
    const row = await this.db.remoteDevice.create({
      data: { name, tokenHash: hash(token) },
    });
    return { id: row.id, token };
  }
  async createSession() {
    const token = secret();
    const row = await this.db.remoteSession.create({
      data: { tokenHash: hash(token) },
    });
    return { id: row.id, token };
  }
  pairing(authorization?: string) {
    return this.write(async (tx) => {
      const device = await this.device(tx, authorization);
      const code = randomInt(0, 1000000).toString().padStart(6, '0');
      const expiresAt = new Date(Date.now() + 600000);
      await tx.remotePairing.upsert({
        where: { deviceId: device.id },
        create: { deviceId: device.id, codeHash: hash(code), expiresAt },
        update: { codeHash: hash(code), expiresAt },
      });
      return { code, expiresAt };
    });
  }
  async pair(code: string, authorization?: string, userAgent?: string) {
    const name = browserName(userAgent);
    let sessionId = '';
    const linked = await this.write(async (tx) => {
      const session = await this.session(tx, authorization);
      sessionId = session.id;
      const pairing = await tx.remotePairing.findUnique({
        where: { codeHash: hash(code) },
      });
      if (!pairing || pairing.expiresAt <= new Date())
        throw new NotFoundException('Pairing code unavailable');
      await tx.remotePairing.delete({ where: { deviceId: pairing.deviceId } });
      await tx.remoteLink.upsert({
        where: {
          sessionId_deviceId: {
            sessionId: session.id,
            deviceId: pairing.deviceId,
          },
        },
        create: {
          sessionId: session.id,
          deviceId: pairing.deviceId,
          browserName: name,
        },
        update: { revokedAt: null, browserName: name },
      });
      return { deviceId: pairing.deviceId };
    });
    this.events.device(linked.deviceId, 'links');
    this.events.session(sessionId, 'devices');
    return linked;
  }
  async devices(authorization?: string) {
    const session = await this.session(this.db, authorization);
    const links = await this.db.remoteLink.findMany({
      where: { sessionId: session.id, revokedAt: null },
      include: { device: true },
      orderBy: { createdAt: 'asc' },
    });
    return {
      devices: links.map(({ device: d }) => ({
        id: d.id,
        name: d.name,
        profileRevision: d.profileRevision,
        profiles: d.profiles,
        lastSeenAt: d.lastSeenAt,
        // A PC with its channel is online exactly while it is open; one that only
        // polls (older versions), while it was seen in the last 90 s.
        online:
          this.events.presence(d.id) ??
          Date.now() - d.lastSeenAt.getTime() < 90000,
      })),
    };
  }
  async publish(dto: PublishProfilesDto, authorization?: string) {
    if (
      new Set(dto.profiles.map((p) => p.id)).size !== dto.profiles.length ||
      dto.profiles.filter((p) => p.isDefault).length > 1
    )
      throw new BadRequestException('Duplicate profile or default');
    let deviceId = '';
    let revised = false;
    const published = await this.write(async (tx) => {
      const device = await this.device(tx, authorization);
      deviceId = device.id;
      revised = dto.revision !== device.profileRevision;
      if (
        dto.revision < device.profileRevision ||
        (dto.revision === device.profileRevision &&
          profileFingerprint(dto.profiles) !==
            profileFingerprint(
              device.profiles as unknown as DestinationProfileDto[],
            ))
      )
        throw new ConflictException('Profile revision must increase');
      await tx.remoteDevice.update({
        where: { id: device.id },
        data: {
          profiles: JSON.parse(
            JSON.stringify(dto.profiles),
          ) as Prisma.InputJsonValue,
          profileRevision: dto.revision,
          lastSeenAt: new Date(),
        },
      });
      if (revised)
        await tx.remoteRequest.updateMany({
          where: {
            deviceId: device.id,
            status: 'pending',
            profileRevision: { not: dto.revision },
          },
          data: {
            status: 'requires_attention',
            reason: 'Destination profile changed',
          },
        });
      return { revision: dto.revision };
    });
    // A new revision also set the pending requests aside.
    await this.notifyLinkedSessions(
      deviceId,
      ...(revised
        ? (['devices', 'requests'] as const)
        : (['devices'] as const)),
    );
    return published;
  }
  async create(
    dto: CreateRemoteRequestDto,
    key: string | undefined,
    authorization?: string,
  ) {
    if (
      !key ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        key,
      )
    )
      throw new BadRequestException('Idempotency-Key must be a UUID');
    const normalized = {
      ...dto,
      episodeNumbers: [...dto.episodeNumbers].sort((a, b) => a - b),
    };
    const fingerprint = hash(
      JSON.stringify([
        dto.deviceId,
        dto.animeSlug,
        normalized.episodeNumbers,
        dto.profileId,
        dto.profileRevision,
        dto.engine,
      ]),
    );
    let sessionId = '';
    const created = await this.write(async (tx) => {
      const session = await this.session(tx, authorization);
      sessionId = session.id;
      const link = await tx.remoteLink.findUnique({
        where: {
          sessionId_deviceId: { sessionId: session.id, deviceId: dto.deviceId },
        },
        include: { device: true },
      });
      if (!link || link.revokedAt) throw new NotFoundException();
      const previous = await tx.remoteRequest.findUnique({
        where: {
          sessionId_idempotencyKey: {
            sessionId: session.id,
            idempotencyKey: key,
          },
        },
      });
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new ConflictException(
            'Idempotency key reused with another request',
          );
        return publicRequest(previous);
      }
      const profiles = link.device
        .profiles as unknown as DestinationProfileDto[];
      if (
        link.device.profileRevision !== dto.profileRevision ||
        !profiles.some((p) => p.id === dto.profileId && p.engine === dto.engine)
      )
        throw new ConflictException('Destination profile changed');
      const row = await tx.remoteRequest.create({
        data: {
          ...normalized,
          sessionId: session.id,
          idempotencyKey: key,
          fingerprint,
        },
      });
      return publicRequest(row);
    });
    this.events.device(created.deviceId, 'inbox');
    this.events.session(sessionId, 'requests');
    return created;
  }
  async requests(authorization?: string) {
    const session = await this.session(this.db, authorization);
    return {
      requests: (
        await this.db.remoteRequest.findMany({
          where: { sessionId: session.id },
          orderBy: { createdAt: 'desc' },
          take: 200,
        })
      ).map(publicRequest),
    };
  }
  inbox(authorization?: string) {
    return this.write(async (tx) => {
      const device = await this.device(tx, authorization);
      await tx.remoteDevice.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });
      await this.reconcile(tx, device.id);
      return {
        requests: (
          await tx.remoteRequest.findMany({
            where: { deviceId: device.id, status: 'pending' },
            orderBy: { createdAt: 'asc' },
            take: 100,
          })
        ).map(publicRequest),
      };
    });
  }
  private async reconcile(tx: Tx, deviceId: string) {
    const revoked = await tx.remoteLink.findMany({
      where: { deviceId, revokedAt: { not: null } },
      select: { sessionId: true },
    });
    await tx.remoteRequest.updateMany({
      where: {
        deviceId,
        status: 'pending',
        sessionId: { in: revoked.map((l) => l.sessionId) },
      },
      data: { status: 'cancelled' },
    });
  }
  async deviceRequest(id: string, authorization?: string) {
    const device = await this.device(this.db, authorization);
    const row = await this.db.remoteRequest.findFirst({
      where: { id, deviceId: device.id },
    });
    if (!row) throw new NotFoundException();
    return publicRequest(row);
  }
  async ack(id: string, dto: AckRemoteRequestDto, authorization?: string) {
    let sessionId = '';
    const acknowledged = await this.write(async (tx) => {
      const device = await this.device(tx, authorization);
      const row = await tx.remoteRequest.findFirst({
        where: { id, deviceId: device.id },
      });
      if (!row) throw new NotFoundException();
      sessionId = row.sessionId;
      if (row.status === dto.status) return publicRequest(row);
      const link = await tx.remoteLink.findUnique({
        where: {
          sessionId_deviceId: { sessionId: row.sessionId, deviceId: device.id },
        },
      });
      if (row.status !== 'pending' || !link || link.revokedAt)
        throw new ConflictException('Request cancelled or link revoked');
      if (
        dto.status === 'accepted' &&
        row.profileRevision !== device.profileRevision
      )
        throw new ConflictException('Destination profile changed');
      return publicRequest(
        await tx.remoteRequest.update({
          where: { id },
          data: {
            status: dto.status,
            reason:
              dto.status === 'requires_attention'
                ? (dto.reason ?? 'Desktop requires attention')
                : null,
          },
        }),
      );
    });
    this.events.session(sessionId, 'requests');
    return acknowledged;
  }
  async cancel(id: string, authorization?: string) {
    let sessionId = '';
    const cancelled = await this.write(async (tx) => {
      const session = await this.session(tx, authorization);
      sessionId = session.id;
      const row = await tx.remoteRequest.findFirst({
        where: { id, sessionId: session.id },
      });
      if (!row) throw new NotFoundException();
      if (row.status === 'cancelled') return publicRequest(row);
      if (row.status !== 'pending')
        throw new ConflictException(
          'Request already delivered or being delivered',
        );
      return publicRequest(
        await tx.remoteRequest.update({
          where: { id },
          data: { status: 'cancelled' },
        }),
      );
    });
    this.events.device(cancelled.deviceId, 'inbox');
    this.events.session(sessionId, 'requests');
    return cancelled;
  }
  async deviceLinks(authorization?: string) {
    const device = await this.device(this.db, authorization);
    const links = await this.db.remoteLink.findMany({
      where: { deviceId: device.id, revokedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    return {
      links: links.map((link) => ({
        id: link.sessionId,
        name: link.browserName ?? 'Navegador vinculado',
        createdAt: link.createdAt,
      })),
    };
  }
  async revokeBrowser(sessionId: string, authorization?: string) {
    let deviceId = '';
    const revoked = await this.write(async (tx) => {
      const device = await this.device(tx, authorization);
      deviceId = device.id;
      const link = await tx.remoteLink.findUnique({
        where: { sessionId_deviceId: { sessionId, deviceId: device.id } },
      });
      if (!link) throw new NotFoundException();
      await tx.remoteLink.update({
        where: { sessionId_deviceId: { sessionId, deviceId: device.id } },
        data: { revokedAt: new Date() },
      });
      await this.reconcile(tx, device.id);
      return { id: sessionId, revoked: true };
    });
    this.events.device(deviceId, 'links', 'inbox');
    this.events.session(sessionId, 'devices', 'requests');
    return revoked;
  }
  async revoke(deviceId: string, authorization?: string) {
    let sessionId = '';
    const revoked = await this.write(async (tx) => {
      const session = await this.session(tx, authorization);
      sessionId = session.id;
      const link = await tx.remoteLink.findUnique({
        where: { sessionId_deviceId: { sessionId: session.id, deviceId } },
      });
      if (!link) throw new NotFoundException();
      await tx.remoteLink.update({
        where: { sessionId_deviceId: { sessionId: session.id, deviceId } },
        data: { revokedAt: new Date() },
      });
      await this.reconcile(tx, deviceId);
      return { deviceId, revoked: true };
    });
    this.events.device(deviceId, 'links', 'inbox');
    this.events.session(sessionId, 'devices', 'requests');
    return revoked;
  }
  /** The PC's live channel; while it is open, the PC counts as seen. */
  async deviceEvents(authorization?: string) {
    const device = await this.device(this.db, authorization);
    const seen = () =>
      this.db.remoteDevice.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });
    await seen();
    return this.events.deviceStream(
      device.id,
      interval(60000).pipe(
        mergeMap(() => from(seen()).pipe(catchError(() => EMPTY))),
        ignoreElements(),
      ),
      // Its browsers show it online or offline at once.
      () =>
        void this.notifyLinkedSessions(device.id, 'devices').catch(
          () => undefined,
        ),
    );
  }
  async sessionEvents(authorization?: string) {
    const session = await this.session(this.db, authorization);
    return this.events.stream('session', session.id);
  }
  private async notifyLinkedSessions(
    deviceId: string,
    ...types: SessionEvent[]
  ) {
    const links = await this.db.remoteLink.findMany({
      where: { deviceId, revokedAt: null },
      select: { sessionId: true },
    });
    for (const { sessionId } of links) this.events.session(sessionId, ...types);
  }
}
