import { ApiProperty, ApiPropertyOptional, ApiSchema } from '@nestjs/swagger';
import {
  ANIMEAV1_CATALOG_MAX_PAGES,
  ANIMEAV1_CATALOG_MAX_RECORDS,
} from '../source/animeav1.constants';
import { RELATION_KINDS } from '../source/source.types';

const IMAGE_URL_DESCRIPTION =
  'Our WebP copy, cached for a year, once converted; until then, the source image. null while the source has no such image (checked again daily).';

export class CategoryDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() slug!: string;
}

export class AnimeSummaryDto {
  @ApiProperty() id!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() title!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) synopsis!:
    string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: IMAGE_URL_DESCRIPTION,
  })
  posterUrl!: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: `${IMAGE_URL_DESCRIPTION} The WebP copy is the widest in backdropSrcSet.`,
  })
  backdropUrl!: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'srcset of the WebP backdrop ("<url> 640w, <url> 1280w, <url> 1900w"; narrower sources stop at their own width). null until the backdrop is converted, or without backdropUrl.',
  })
  backdropSrcSet!: string | null;
  @ApiPropertyOptional({ type: CategoryDto, nullable: true })
  category!: CategoryDto | null;
  @ApiProperty({
    enum: ['UNKNOWN', 'AIRING', 'FINISHED', 'UPCOMING', 'PAUSED'],
    description:
      'PAUSED: a series that already started and is between seasons.',
  })
  status!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) startDate!:
    string | null;
  @ApiProperty() mature!: boolean;
}

export class FeaturedAnimeDto extends AnimeSummaryDto {
  @ApiProperty({
    type: [CategoryDto],
    description: 'Sorted by name (Spanish collation).',
  })
  genres!: CategoryDto[];
  @ApiPropertyOptional({ type: Number, nullable: true }) episodeCount!:
    number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) trailerUrl!:
    string | null;
}

export class EpisodeDto {
  @ApiProperty() id!: string;
  @ApiProperty() number!: number;
  @ApiPropertyOptional({ type: String, nullable: true }) title!: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: IMAGE_URL_DESCRIPTION,
  })
  imageUrl!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) publishedAt!:
    string | null;
}

export class RecentEpisodeDto {
  @ApiProperty({ type: AnimeSummaryDto }) anime!: AnimeSummaryDto;
  @ApiProperty({ type: EpisodeDto }) episode!: EpisodeDto;
}

export class FreshnessDto {
  @ApiProperty() fetchedAt!: string;
  @ApiProperty() nextRefreshAt!: string;
  @ApiProperty() stale!: boolean;
}

export class HomeDataDto {
  @ApiProperty({ type: [FeaturedAnimeDto] }) featured!: FeaturedAnimeDto[];
  @ApiProperty({ type: [RecentEpisodeDto] })
  recentEpisodes!: RecentEpisodeDto[];
  @ApiProperty({ type: [AnimeSummaryDto] }) recentAnime!: AnimeSummaryDto[];
}

export class HomeResponseDto {
  @ApiProperty({ type: HomeDataDto }) data!: HomeDataDto;
  @ApiProperty({ type: FreshnessDto }) meta!: FreshnessDto;
}

export class CatalogMetaDto extends FreshnessDto {
  @ApiProperty() page!: number;
  @ApiProperty() perPage!: number;
  @ApiProperty({
    description: `Pages of the result set. A search reports the source's, never more than ${ANIMEAV1_CATALOG_MAX_PAGES}.`,
  })
  totalPages!: number;
  @ApiProperty({
    description: `Anime matching the query. A search reports the source's count, clamped at ${ANIMEAV1_CATALOG_MAX_RECORDS} (see capped).`,
  })
  totalRecords!: number;
  @ApiProperty({
    description: `true when a search matched more than the source serves (${ANIMEAV1_CATALOG_MAX_RECORDS} records / ${ANIMEAV1_CATALOG_MAX_PAGES} pages): pages beyond ${ANIMEAV1_CATALOG_MAX_PAGES} are empty and totalRecords is a lower bound ("${ANIMEAV1_CATALOG_MAX_RECORDS}+"). Always false without search: the whole stored catalog answers.`,
  })
  capped!: boolean;
  @ApiProperty({ type: [CategoryDto] }) categories!: CategoryDto[];
  @ApiProperty({ type: [CategoryDto] }) genres!: CategoryDto[];
  @ApiProperty({ type: [Number], minItems: 2, maxItems: 2 })
  years!: [number, number];
}

export class CatalogResponseDto {
  @ApiProperty({ type: [AnimeSummaryDto] }) data!: AnimeSummaryDto[];
  @ApiProperty({ type: CatalogMetaDto }) meta!: CatalogMetaDto;
}

export class SuggestionResponseDto {
  @ApiProperty({ type: [AnimeSummaryDto] }) data!: AnimeSummaryDto[];
}

export class RelationDto {
  @ApiProperty({
    enum: RELATION_KINDS,
    description:
      'Source relation label: PREQUEL Precuela, SEQUEL Secuela, MAIN_STORY Historia principal, FULL_STORY Historia completa, SIDE_STORY Historia paralela, SPIN_OFF Spin-off, SUMMARY Resumen, ALTERNATIVE Versión alternativa, ALTERNATIVE_SETTING Ambientación alternativa, OTHER Otro (the source itself gives no specific relation).',
  })
  kind!: string;
  @ApiProperty({ type: AnimeSummaryDto }) anime!: AnimeSummaryDto;
  @ApiProperty() position!: number;
}

export class AnimeDetailDto extends AnimeSummaryDto {
  @ApiPropertyOptional({ type: String, nullable: true }) alternativeTitle!:
    string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) trailerUrl!:
    string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) endDate!:
    string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) nextEpisodeAt!:
    string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) episodeCount!:
    number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) score!: number | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) votes!: number | null;
  @ApiProperty() sourceUrl!: string;
  @ApiProperty({
    type: [CategoryDto],
    description: 'Sorted by name (Spanish collation).',
  })
  genres!: CategoryDto[];
  @ApiProperty({ type: [RelationDto] }) relations!: RelationDto[];
  @ApiProperty({
    type: [RelationDto],
    description:
      'Observed incoming edges. anime is the source of the edge; kind describes source anime to this anime and is not inverted. Absence is not proof of no relation.',
  })
  incomingRelations!: RelationDto[];
}

export class AnimeResponseDto {
  @ApiProperty({ type: AnimeDetailDto }) data!: AnimeDetailDto;
  @ApiProperty({ type: FreshnessDto }) meta!: FreshnessDto;
}

export class AnimeChangeDto {
  @ApiProperty() slug!: string;
  @ApiProperty({
    format: 'date-time',
    description:
      'Último cambio de lo que un cliente guarda o muestra de este anime: título, sinopsis, imagen de origen, estado, fechas, número de episodios, géneros, tráiler, disponibilidad, episodios nuevos o modificados y relaciones, tanto las suyas como las que otros anime tienen con él. No cuentan la nota ni los votos, ni los datos propios de los anime relacionados, que figuran aparte.',
  })
  changedAt!: string;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'Publicación del episodio más reciente visto en la portada o el horario; null si ninguno pasó por ellos.',
  })
  latestEpisodePublishedAt!: string | null;
  @ApiProperty({
    enum: ['UNKNOWN', 'AIRING', 'FINISHED', 'UPCOMING', 'PAUSED'],
  })
  status!: string;
}

export class AnimeChangesMetaDto {
  @ApiProperty({
    format: 'date-time',
    description: 'El since recibido, en UTC.',
  })
  since!: string;
  @ApiProperty({
    format: 'date-time',
    description:
      'since de la siguiente consulta: ningún cambio anterior a este momento queda por aparecer.',
  })
  until!: string;
  @ApiProperty({
    description:
      'false: no se puede saber qué cambió desde since. data llega vacía y hay que repasar todos los anime; después se sigue desde until.',
  })
  complete!: boolean;
}

export class AnimeChangesResponseDto {
  @ApiProperty({ type: [AnimeChangeDto] }) data!: AnimeChangeDto[];
  @ApiProperty({ type: AnimeChangesMetaDto }) meta!: AnimeChangesMetaDto;
}

export class EpisodePageMetaDto {
  @ApiProperty() page!: number;
  @ApiProperty() perPage!: number;
  @ApiProperty() totalPages!: number;
  @ApiProperty() totalRecords!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Lowest episode number across ALL episodes of the anime (not only this page); null when it has none. Movies are often a single episode 0.',
  })
  firstNumber!: number | null;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Highest episode number across ALL episodes of the anime (not only this page); null when it has none.',
  })
  lastNumber!: number | null;
}

export class EpisodePageResponseDto {
  @ApiProperty({ type: [EpisodeDto] }) data!: EpisodeDto[];
  @ApiProperty({ type: EpisodePageMetaDto }) meta!: EpisodePageMetaDto;
}

@ApiSchema({
  description:
    'One weekly slot. latestEpisode is the newest episode of the series already published at the source (never a future one); the next expected episode is latestEpisode.number + 1, due 7 days after basisPublishedAt, unless isFinalEpisode.',
})
export class ScheduleEntryDto {
  @ApiProperty({ type: AnimeSummaryDto }) anime!: AnimeSummaryDto;
  @ApiProperty({ type: EpisodeDto }) latestEpisode!: EpisodeDto;
  @ApiProperty({
    format: 'date-time',
    description:
      "Equals latestEpisode.publishedAt. Its weekday and time in the viewer's time zone define the weekly slot; the next episode is expected 7 days later. Entries whose basisPublishedAt is more than 21 days old (hiatus or irregular releases) are omitted.",
  })
  basisPublishedAt!: string;
  @ApiProperty({
    description:
      'latestEpisode completes a finished series: there is no next episode. Such entries are kept for 48 hours after basisPublishedAt.',
  })
  isFinalEpisode!: boolean;
}

export class ScheduleResponseDto {
  @ApiProperty({ type: [ScheduleEntryDto] }) data!: ScheduleEntryDto[];
  @ApiProperty({ type: FreshnessDto }) meta!: FreshnessDto;
}

export class SitemapAnimeDto {
  @ApiProperty() slug!: string;
  @ApiProperty({
    format: 'date-time',
    description:
      'Last known change of the anime page content: the newer of its last detected detail change (title, synopsis, episode list, relations) and its latest episode publication.',
  })
  updatedAt!: string;
}

export class SitemapAnimeResponseDto {
  @ApiProperty({ type: [SitemapAnimeDto] }) data!: SitemapAnimeDto[];
}

export class ProblemDetailsDto {
  @ApiProperty() type!: string;
  @ApiProperty() title!: string;
  @ApiProperty() status!: number;
  @ApiProperty() detail!: string;
  @ApiProperty() instance!: string;
  @ApiPropertyOptional() requestId?: string;
}
