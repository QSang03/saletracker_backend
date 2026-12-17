import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DepartmentModule } from '../departments/department.module';
import { NucMonitor } from './nuc-monitor.entity';
import { NucMonitorController, NucMonitorService } from './nuc-monitor.service';

@Module({
  imports: [DepartmentModule, TypeOrmModule.forFeature([NucMonitor])],
  providers: [NucMonitorService],
  controllers: [NucMonitorController],
})
export class NucMonitorModule {}
