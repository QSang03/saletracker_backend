import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Customer } from '../customer-kpi/customer.entity';
import { CustomerRevenueDaily } from '../customer-kpi/customer-revenue-daily.entity';
import { NkmSyncLog } from '../customer-kpi/nkm-sync-log.entity';
import { SaleRevenueTarget } from '../customer-kpi/sale-revenue-target.entity';
import { KpiPayrollRow } from '../kpi-payroll/entities/kpi-payroll-row.entity';
import { KpiPayrollSheet } from '../kpi-payroll/entities/kpi-payroll-sheet.entity';
import { SyncAlertService } from './sync-alert.service';
import {
  SyncAlertAdminController,
  SyncAlertInternalController,
} from './sync-alert.controller';
import { SyncErrorLog } from './sync-error-log.entity';
import { SyncHealthCronjob } from './sync-health.cronjob';

@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([
      SyncErrorLog,
      SaleRevenueTarget,
      NkmSyncLog,
      CustomerRevenueDaily,
      Customer,
      KpiPayrollSheet,
      KpiPayrollRow,
    ]),
  ],
  controllers: [SyncAlertInternalController, SyncAlertAdminController],
  providers: [SyncAlertService, SyncHealthCronjob],
  exports: [SyncAlertService],
})
export class SyncAlertsModule {}
