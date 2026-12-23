import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import type { FastifyRequest } from 'fastify';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { ApiProblemResponses } from '../common/openapi-problem-responses';
import {
  DESKTOP_RELEASE_CHANNELS,
  DESKTOP_RELEASE_MANIFESTS,
  DesktopReleaseQueryDto,
  DesktopReleaseResponseDto,
} from './desktop.dto';
import { DesktopService, selectManifests } from './desktop.service';

@ApiTags('desktop')
@Controller('desktop/releases')
export class DesktopController {
  constructor(private readonly desktopService: DesktopService) {}

  @Get('latest')
  @ApiOperation({
    summary:
      'Devuelve los metadatos del último lanzamiento de AnimeHub Desktop',
    description:
      'Sirve el lanzamiento en caché para el canal indicado (por defecto stable), incluyendo kill-switch paused, versión mínima soportada, artefactos con espejos y manifiestos firmados.',
  })
  @ApiQuery({
    name: 'manifests',
    required: false,
    description:
      'Manifiestos de actualización que incluye la respuesta; los demás llegan a null. win64 o linuxX64 para el cliente de esa plataforma y none cuando no se actualiza nada (la Web): el manifiesto firmado es casi todo el peso de la respuesta.',
    schema: {
      type: 'string',
      enum: [...DESKTOP_RELEASE_MANIFESTS],
      default: 'all',
    },
  })
  @ApiQuery({
    name: 'channel',
    required: false,
    schema: {
      type: 'string',
      enum: [...DESKTOP_RELEASE_CHANNELS],
      default: 'stable',
    },
  })
  @ApiOkResponse({ type: DesktopReleaseResponseDto })
  @ApiProblemResponses(400, 404, 429, 500, 503)
  async getLatest(@Query() query: DesktopReleaseQueryDto) {
    return selectManifests(
      await this.desktopService.getLatest(query.channel),
      query.manifests,
    );
  }

  @Post('sync')
  @HttpCode(HttpStatus.OK)
  @RouteConfig({ rateLimit: { max: 10, timeWindow: '1 minute' } })
  @ApiBearerAuth('desktopReleaseWebhook')
  @ApiOperation({
    summary: 'Sincroniza el último lanzamiento de Desktop desde GitHub',
    description:
      'Invocado por CI tras publicar un lanzamiento. Requiere Authorization: Bearer <DESKTOP_RELEASE_WEBHOOK_SECRET>; responde 503 si el secreto no está configurado.',
  })
  @ApiOkResponse({ type: DesktopReleaseResponseDto })
  @ApiProblemResponses(401, 404, 429, 500, 503)
  sync(@Req() request: FastifyRequest) {
    const authorization =
      typeof request.headers.authorization === 'string'
        ? request.headers.authorization
        : undefined;
    return this.desktopService.syncFromWebhook(authorization);
  }
}
