import { describe, it, expect, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateRemoteRequestDto, PublishProfilesDto } from './remote.dto';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RemoteEvents } from './remote-events';
import { RemoteService, remoteToken } from './remote.service';

const waits = vi.hoisted(() => [] as number[]);
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  },
}));

describe('Remote writes refused by a concurrent one', () => {
  /** As the driver adapter reports what PostgreSQL answered to a COMMIT. */
  const atCommit = (kind: string) =>
    Object.assign(new Error(kind, { cause: { kind } }), {
      name: 'DriverAdapterError',
    });
  const known = (code: string) =>
    new Prisma.PrismaClientKnownRequestError(code, {
      code,
      clientVersion: 'test',
    });
  function revoking(failures: Error[]) {
    waits.length = 0;
    const transaction = vi.fn(() => {
      const failure = failures.shift();
      return failure
        ? Promise.reject(failure)
        : Promise.resolve({ revoked: true });
    });
    const service = new RemoteService(
      { $transaction: transaction } as unknown as PrismaService,
      new RemoteEvents(),
    );
    return { transaction, revoked: service.revoke('pc', undefined) };
  }

  it('tries again up to 10 times, with random waits that grow', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const conflicts = [
      atCommit('TransactionWriteConflict'),
      known('P2034'),
      known('P2002'),
      ...Array.from({ length: 6 }, () => atCommit('TransactionWriteConflict')),
    ];
    const { transaction, revoked } = revoking(conflicts);

    await expect(revoked).resolves.toEqual({ revoked: true });
    expect(transaction).toHaveBeenCalledTimes(10);
    expect(waits).toEqual([20, 40, 80, 160, 320, 500, 500, 500, 500]);
  });

  it('gives up after the tenth, and at once on any other error', async () => {
    const endless = revoking(
      Array.from({ length: 20 }, () => atCommit('TransactionWriteConflict')),
    );
    await expect(endless.revoked).rejects.toThrow('TransactionWriteConflict');
    expect(endless.transaction).toHaveBeenCalledTimes(10);

    for (const error of [
      atCommit('ConnectionClosed'),
      known('P2025'),
      new Error('TransactionWriteConflict'),
    ]) {
      const other = revoking([error]);
      await expect(other.revoked).rejects.toBe(error);
      expect(other.transaction).toHaveBeenCalledTimes(1);
    }
  });
});

describe('Remote boundary validation', () => {
  it('requires an opaque bearer and hashes it before lookup', () => {
    expect(() => remoteToken(undefined)).toThrow();
    expect(() => remoteToken('Bearer abc')).toThrow();
    expect(remoteToken(`Bearer ${'a'.repeat(43)}`)).toMatch(/^[a-f0-9]{64}$/);
  });
  it('rejects paths, signed URLs, unknown keys, duplicate episodes and source-supplied provider settings', async () => {
    const good = {
      deviceId: '7885d03f-f1cd-469d-bd65-591c53186cb3',
      animeSlug: 'anime-one',
      episodeNumbers: [1, 2.5],
      profileId: 'default',
      profileRevision: 1,
      engine: 'direct',
    };
    const check = (dto: object) =>
      validate(plainToInstance(CreateRemoteRequestDto, dto), {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
    expect(await check(good)).toEqual([]);
    expect(
      await check({
        ...good,
        episodeNumbers: Array.from({ length: 1100 }, (_, i) => i + 1),
      }),
    ).toEqual([]);
    for (const changed of [
      { path: 'C:\\Anime' },
      { signedUrl: 'https://example.invalid/?secret=private' },
      { providers: ['MEGA'] },
      { episodeNumbers: [1, 1] },
      { animeSlug: '../etc' },
      { engine: 'evil' },
    ])
      expect((await check({ ...good, ...changed })).length).toBeGreaterThan(0);
  });
  it('profile publication exposes labels and identifiers, never local paths', async () => {
    const dto = plainToInstance(PublishProfilesDto, {
      revision: 1,
      profiles: [
        {
          id: 'default',
          label: 'Anime',
          engine: 'direct',
          isDefault: true,
          path: 'C:\\Anime',
        },
      ],
    });
    expect(
      (await validate(dto, { whitelist: true, forbidNonWhitelisted: true }))
        .length,
    ).toBeGreaterThan(0);
  });
});
