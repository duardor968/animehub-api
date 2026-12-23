import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SitemapAnimeResponseDto } from '../common/contracts';
import { PUBLIC_CACHE_CONTROL } from '../common/http-cache';
import { ApiProblemResponses } from '../common/openapi-problem-responses';
import { SITEMAP_MAX_ANIME, SitemapService } from './sitemap.service';

// Public, slow-moving data: the web's sitemap route and the CDN reuse it for an
// hour (see PUBLIC_ROUTES).
const SITEMAP_CACHE_CONTROL = PUBLIC_CACHE_CONTROL.sitemap;

@ApiTags('sitemap')
@Controller('sitemap')
export class SitemapController {
  constructor(private readonly sitemapService: SitemapService) {}

  @Get('anime')
  @ApiOperation({
    summary: 'Lista los anime disponibles para el sitemap',
    description: `Todos los anime que conoce la API y siguen disponibles en la fuente, ordenados por slug (máximo ${SITEMAP_MAX_ANIME.toLocaleString('es')}). Respuesta cacheable: Cache-Control "${SITEMAP_CACHE_CONTROL}".`,
  })
  @ApiOkResponse({
    type: SitemapAnimeResponseDto,
    headers: {
      'Cache-Control': {
        description: SITEMAP_CACHE_CONTROL,
        schema: { type: 'string' },
      },
    },
  })
  @ApiProblemResponses(429, 500)
  getAnime() {
    return this.sitemapService.getAnime();
  }
}
