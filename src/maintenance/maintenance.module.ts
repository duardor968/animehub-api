import { Module } from '@nestjs/common';
import { PurgeScheduler } from './purge.scheduler';

@Module({ providers: [PurgeScheduler] })
export class MaintenanceModule {}
