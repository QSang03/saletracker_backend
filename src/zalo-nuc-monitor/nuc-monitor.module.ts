import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { NucMonitor } from './nuc-monitor.entity';
import { NucMonitorController, NucMonitorService } from './nuc-monitor.service';

@Module({
  imports: [TypeOrmModule.forFeature([NucMonitor])],
  providers: [NucMonitorService],
  controllers: [NucMonitorController],
})
export class NucMonitorModule {}
