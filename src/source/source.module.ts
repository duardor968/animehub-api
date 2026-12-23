import { Module } from '@nestjs/common';
import { AnimeDetailFlight } from './anime-detail-flight';
import { AnimeAv1Service } from './animeav1.service';

@Module({
  providers: [AnimeAv1Service, AnimeDetailFlight],
  exports: [AnimeAv1Service, AnimeDetailFlight],
})
export class SourceModule {}
