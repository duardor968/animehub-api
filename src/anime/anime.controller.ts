import { Controller, Get, Param, ParseEnumPipe, Query } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  AnimeChangesResponseDto,
  AnimeResponseDto,
  EpisodePageResponseDto,
} from '../common/contracts';
import { PUBLIC_CACHE_CONTROL } from '../common/http-cache';
import { ApiProblemResponses } from '../common/openapi-problem-responses';
import { withoutReciprocatedIncoming } from '../common/serializers';
import {
  AnimeService,
  CHANGES_MAX_ANIME,
  CHANGES_WINDOW_DAYS,
} from './anime.service';
import { ChangesQueryDto } from './changes-query.dto';
import { EpisodeQueryDto, episodeOrderValues } from './episode-query.dto';

/** `all` is what shipped clients read: the Desktop library keeps the kind of
 *  every received edge. */
export const IncomingRelations = {
  all: 'all',
  unreciprocated: 'unreciprocated',
} as const;
type IncomingRelations =
  (typeof IncomingRelations)[keyof typeof IncomingRelations];

/**
 * A shared cache may keep an answer for hours after a change. A client that
 * learned of the change names it here, which is another cache key: it gets a
 * copy made after the change, and so does everybody else who follows that
 * anime. The answer itself does not depend on it.
 */
const AS_OF = {
  name: 'asOf',
  required: false,
  description:
    'Cambio que la respuesta debe incluir: el changedAt del anime en /anime/changes o, en un repaso completo, su meta.until. No altera la respuesta; evita recibir una copia de caché anterior a ese momento.',
  schema: { type: 'string', format: 'date-time' },
};

@ApiTags('anime')
@Controller('anime')
export class AnimeController {
  constructor(private readonly animeService: AnimeService) {}

  @Get('changes')
  @ApiOperation({
    summary: 'Lista los anime cuya información cambió desde un momento',
    description: `Todos los anime con changedAt igual o posterior a since, del cambio más antiguo al más reciente. La respuesta es la misma para todos: con since en punto o a y media lleva Cache-Control "${PUBLIC_CACHE_CONTROL.changes}"; con cualquier otro, no-store. La siguiente consulta usa como since el meta.until recibido, que ya viene redondeado; por eso un anime puede repetirse con el mismo changedAt, y entonces no hay nada nuevo. Con meta.complete en false la lista llega vacía (since tiene más de ${CHANGES_WINDOW_DAYS} días o hay más de ${CHANGES_MAX_ANIME.toLocaleString('es', { useGrouping: 'always' })} anime) y hay que repasarlos todos.`,
  })
  @ApiQuery({
    name: 'since',
    required: true,
    description:
      'Fecha y hora ISO 8601 con zona horaria; una futura se rechaza.',
    schema: { type: 'string', format: 'date-time' },
  })
  @ApiOkResponse({ type: AnimeChangesResponseDto })
  @ApiProblemResponses(400, 429, 500, 503)
  getChanges(@Query() query: ChangesQueryDto) {
    return this.animeService.getChanges(new Date(query.since));
  }

  @Get(':slug')
  @ApiOperation({ summary: 'Devuelve la ficha normalizada de un anime' })
  @ApiQuery({
    name: 'incomingRelations',
    required: false,
    description:
      'unreciprocated omite de incomingRelations las aristas cuyo anime ya figura en relations (la otra mitad de una relación recíproca) y su kind; all las devuelve todas.',
    schema: {
      type: 'string',
      enum: Object.values(IncomingRelations),
      default: IncomingRelations.all,
    },
  })
  @ApiQuery(AS_OF)
  @ApiOkResponse({ type: AnimeResponseDto })
  @ApiProblemResponses(400, 404, 429, 500, 503)
  async getAnime(
    @Param('slug') slug: string,
    // A single named parameter: other query keys stay ignored, as before.
    @Query(
      'incomingRelations',
      new ParseEnumPipe(IncomingRelations, { optional: true }),
    )
    incomingRelations?: IncomingRelations,
  ) {
    const response = await this.animeService.getAnime(slug);
    return incomingRelations === IncomingRelations.unreciprocated
      ? { ...response, data: withoutReciprocatedIncoming(response.data) }
      : response;
  }

  @Get(':slug/episodes')
  @ApiOperation({ summary: 'Devuelve episodios en páginas de cincuenta' })
  @ApiQuery({
    name: 'page',
    required: false,
    schema: { type: 'integer', default: 1, minimum: 1, maximum: 1000 },
  })
  @ApiQuery({
    name: 'order',
    required: false,
    description:
      'Orden por número. Con desc, la primera página trae los más recientes.',
    schema: { type: 'string', enum: [...episodeOrderValues], default: 'asc' },
  })
  @ApiQuery(AS_OF)
  @ApiOkResponse({ type: EpisodePageResponseDto })
  @ApiProblemResponses(400, 404, 429, 500, 503)
  getEpisodes(@Param('slug') slug: string, @Query() query: EpisodeQueryDto) {
    return this.animeService.getEpisodes(slug, query.page ?? 1, query.order);
  }
}
