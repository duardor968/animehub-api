import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AnimeModule } from './anime/anime.module';
import { CatalogModule } from './catalog/catalog.module';
import { validateEnvironment } from './config/environment';
import { DesktopModule } from './desktop/desktop.module';
import { DownloadsModule } from './downloads/downloads.module';
import { HealthModule } from './health/health.module';
import { HomeModule } from './home/home.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { MediaModule } from './media/media.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProjectionModule } from './projection/projection.module';
import { RemoteModule } from './remote/remote.module';
import { ScheduleModule } from './schedule/schedule.module';
import { SitemapModule } from './sitemap/sitemap.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnvironment,
    }),
    PrismaModule,
    DesktopModule,
    RemoteModule,
    HealthModule,
    ProjectionModule,
    HomeModule,
    CatalogModule,
    AnimeModule,
    ScheduleModule,
    DownloadsModule,
    SitemapModule,
    MediaModule,
    MaintenanceModule,
  ],
})
export class AppModule {}
