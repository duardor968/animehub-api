import { Controller, Get, Param, ParseEnumPipe, Query } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { AnimeResponseDto, EpisodePageResponseDto } from '../common/contracts';
import { ApiProblemResponses } from '../common/openapi-problem-responses';
import { withoutReciprocatedIncoming } from '../common/serializers';
import { AnimeService } from './anime.service';
import { EpisodeQueryDto } from './episode-query.dto';

/** `all` is what shipped clients read: the Desktop library keeps the kind of
 *  every received edge. */
export const IncomingRelations = {
  all: 'all',
  unreciprocated: 'unreciprocated',
} as const;
type IncomingRelations =
  (typeof IncomingRelations)[keyof typeof IncomingRelations];

@ApiTags('anime')
@Controller('anime')
export class AnimeController {
  constructor(private readonly animeService: AnimeService) {}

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
  @ApiOkResponse({ type: EpisodePageResponseDto })
  @ApiProblemResponses(400, 404, 429, 500, 503)
  getEpisodes(@Param('slug') slug: string, @Query() query: EpisodeQueryDto) {
    return this.animeService.getEpisodes(slug, query.page ?? 1);
  }
}
