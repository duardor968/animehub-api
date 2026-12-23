import { ConfigService } from '@nestjs/config';
import { HttpException, ValidationPipe } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import compress from '@fastify/compress';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { registerHttpCache } from './common/http-cache';
import { NoStoreInterceptor } from './common/no-store.interceptor';
import { ProblemDetailsFilter } from './common/problem-details.filter';
import { isLivenessCheck } from './fastify-adapter';

export async function configureApp(app: NestFastifyApplication) {
  const config = app.get(ConfigService);
  const origins = config
    .get<string>('CORS_ORIGINS', 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.setGlobalPrefix('api/v1');
  app.enableCors({
    origin: origins,
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    // Not CORS-safelisted: without this a browser cannot read when to retry
    // after a 429, or how much of the limit is left.
    exposedHeaders: [
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
  });
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalFilters(new ProblemDetailsFilter());
  // Capability-protected and mutable routes must never be retained by a
  // browser, reverse proxy or shared cache: no-store is the default, and only
  // the public GET routes listed in PUBLIC_ROUTES replace it (registerHttpCache).
  app.useGlobalInterceptors(new NoStoreInterceptor());
  registerHttpCache(app.getHttpAdapter().getInstance());
  // JSON above 1 KB leaves compressed. Server-sent events are written to the
  // raw response and text/event-stream is not compressible for the plugin, so
  // their heartbeats are never buffered.
  await app.register(compress, { encodings: ['br', 'gzip'], threshold: 1024 });
  await app.register(helmet as never, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-site' },
  });
  await app.register(rateLimit, {
    max: Number(config.get<string | number>('RATE_LIMIT_MAX', 120)),
    timeWindow: '1 minute',
    // The container health check must never spend, nor be refused by, a
    // client's quota.
    allowList: (request) => isLivenessCheck(request),
    // The plugin's default is a plain Error carrying statusCode 429, which the
    // Nest Fastify adapter does not map: it reached ProblemDetailsFilter as an
    // unknown error and went out as 500. Throw an HttpException instead; the
    // plugin has already set Retry-After and the X-RateLimit-* headers.
    errorResponseBuilder: (_request, context) =>
      new HttpException(
        {
          statusCode: context.statusCode,
          error: context.ban ? 'Forbidden' : 'Too Many Requests',
          message: `Rate limit exceeded, retry in ${context.after}.`,
        },
        context.statusCode,
      ),
  });

  const document = createOpenApiDocument(app);
  SwaggerModule.setup('docs', app, document, {
    jsonDocumentUrl: '/openapi.json',
  });
  return document;
}

export function createOpenApiDocument(
  app: NestFastifyApplication,
): OpenAPIObject {
  const openApiConfig = new DocumentBuilder()
    .setTitle('AnimeHub API')
    .setDescription(
      'Contrato público REST compartido por AnimeHub Web y Desktop. Los GET públicos (portada, horario, catálogo, sugerencias, fichas, episodios, sitemap y último lanzamiento de Desktop) llevan Cache-Control public y un ETag débil, y responden 304 sin cuerpo cuando If-None-Match coincide; el resto de rutas responde no-store.',
    )
    .setVersion('1.0.0')
    .addServer('https://animehub-api.duardo.dev', 'Producción')
    .addServer('http://localhost:8000', 'Desarrollo local')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'opaque capability',
        description:
          'Capacidad opaca y temporal devuelta al crear un trabajo de descarga; no es un JWT.',
      },
      'jobCapability',
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'opaque remote capability',
      },
      'remoteCapability',
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'shared webhook secret',
        description:
          'Secreto compartido configurado en DESKTOP_RELEASE_WEBHOOK_SECRET para sincronizar lanzamientos desde CI.',
      },
      'desktopReleaseWebhook',
    )
    .build();
  return SwaggerModule.createDocument(app, openApiConfig);
}
