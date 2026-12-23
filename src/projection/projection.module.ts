import { Module } from '@nestjs/common';
import { AnimeDetailFlight } from '../source/anime-detail-flight';
import { SourceModule } from '../source/source.module';
import { DetailRefreshScheduler } from './detail-refresh.scheduler';
import { ProjectionService } from './projection.service';

// AnimeDetailFlight stores what it fetches, so it lives next to the
// projection: one instance for every module that imports this one.
@Module({
  imports: [SourceModule],
  providers: [ProjectionService, AnimeDetailFlight, DetailRefreshScheduler],
  exports: [ProjectionService, AnimeDetailFlight],
})
export class ProjectionModule {}
