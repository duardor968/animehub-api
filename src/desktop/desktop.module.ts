import { Module } from '@nestjs/common';
import { DesktopReleaseScheduler } from './desktop-release.scheduler';
import { DesktopController } from './desktop.controller';
import { DesktopService } from './desktop.service';

@Module({
  controllers: [DesktopController],
  providers: [DesktopService, DesktopReleaseScheduler],
  exports: [DesktopService],
})
export class DesktopModule {}
