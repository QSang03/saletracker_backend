import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CustomerKpiModule } from '../customer-kpi/customer-kpi.module';
import { DepartmentModule } from '../departments/department.module';
import { NucMonitor } from './nuc-monitor.entity';
import { NucMonitorController, NucMonitorService } from './nuc-monitor.service';

@Module({
  imports: [CustomerKpiModule, DepartmentModule, TypeOrmModule.forFeature([NucMonitor])],
  providers: [NucMonitorService],
  controllers: [NucMonitorController],
})
export class NucMonitorModule {}
