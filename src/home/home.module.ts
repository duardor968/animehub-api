import { Module } from '@nestjs/common';
import { ProjectionModule } from '../projection/projection.module';
import { SourceModule } from '../source/source.module';
import { HomeController } from './home.controller';
import { HomeRefreshScheduler } from './home-refresh.scheduler';
import { HomeService } from './home.service';
import { HomeStore } from './home-store';

@Module({
  imports: [SourceModule, ProjectionModule],
  controllers: [HomeController],
  providers: [HomeStore, HomeService, HomeRefreshScheduler],
  exports: [HomeStore],
})
export class HomeModule {}
