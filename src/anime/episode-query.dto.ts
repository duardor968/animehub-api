import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { IsInstant } from './changes-query.dto';

export const episodeOrderValues = ['asc', 'desc'] as const;

export class EpisodeQueryDto {
  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(1000)
  page = 1;

  @IsOptional()
  @IsIn(episodeOrderValues)
  order: (typeof episodeOrderValues)[number] = 'asc';

  // Only names a copy in shared caches (see AS_OF in the controller).
  @IsOptional()
  @IsInstant()
  asOf?: string;
}
