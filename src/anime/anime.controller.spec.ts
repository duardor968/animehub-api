import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { configureApp } from '../configure-app';
import { createFastifyAdapter } from '../fastify-adapter';
import { AnimeController } from './anime.controller';
import { AnimeService } from './anime.service';

function summary(slug: string) {
  return {
    id: slug,
    slug,
    title: slug,
    synopsis: null,
    posterUrl: null,
    backdropUrl: null,
    backdropSrcSet: null,
    category: null,
    status: 'FINISHED',
    startDate: null,
    mature: false,
  };
}

const detail = {
  data: {
    ...summary('one-piece'),
    relations: [
      { kind: 'SIDE_STORY', position: 0, anime: summary('film-gold') },
      { kind: 'SEQUEL', position: 1, anime: summary('one-piece-2') },
    ],
    incomingRelations: [
      // Reciprocal halves: their anime is already in relations.
      { kind: 'MAIN_STORY', position: 0, anime: summary('film-gold') },
      { kind: 'PREQUEL', position: 0, anime: summary('one-piece-2') },
      // Only known from the other side.
      { kind: 'SPIN_OFF', position: 0, anime: summary('chopper-special') },
    ],
  },
  meta: {
    fetchedAt: '2026-12-01T00:00:00.000Z',
    nextRefreshAt: '2026-12-01T00:15:00.000Z',
    stale: false,
  },
};

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
  controllers: [AnimeController],
  providers: [
    {
      provide: AnimeService,
      useValue: { getAnime: () => Promise.resolve(structuredClone(detail)) },
    },
  ],
})
class AnimeTestModule {}

describe('GET /anime/:slug incoming relations', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await NestFactory.create<NestFastifyApplication>(
      AnimeTestModule,
      createFastifyAdapter(),
      { logger: false },
    );
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(() => app.close());

  it('returns every incoming edge by default, as shipped clients read them', async () => {
    for (const query of ['', '?incomingRelations=all', '?unrelated=1']) {
      const response = await app.inject({
        url: `/api/v1/anime/one-piece${query}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(detail);
    }
  });

  it('drops the reciprocal halves when asked for the compact form', async () => {
    const response = await app.inject({
      url: '/api/v1/anime/one-piece?incomingRelations=unreciprocated',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ...detail,
      data: {
        ...detail.data,
        incomingRelations: [detail.data.incomingRelations[2]],
      },
    });
  });

  it('rejects an unknown form with 400', async () => {
    const response = await app.inject({
      url: '/api/v1/anime/one-piece?incomingRelations=compact',
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain(
      'application/problem+json',
    );
  });
});
