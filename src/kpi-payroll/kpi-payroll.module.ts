import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/user.entity';
import { CustomerAssignment } from '../customer-kpi/customer-assignment.entity';
import { Customer } from '../customer-kpi/customer.entity';
import { CustomerRevenueDaily } from '../customer-kpi/customer-revenue-daily.entity';
import { SaleRevenueTarget } from '../customer-kpi/sale-revenue-target.entity';
import { CustomerAppointment } from '../customer-kpi/customer-appointment.entity';
import { KpiSlaViolation } from '../customer-kpi/kpi-sla-violation.entity';
import { KpiMonthlyResult } from '../customer-kpi/kpi-monthly-result.entity';
import { KpiDefinition } from '../customer-kpi/kpi-definition.entity';
import { KpiVisitTarget } from '../customer-kpi/kpi-visit-target.entity';
import { NkmSaleMap } from '../customer-kpi/nkm-sale-map.entity';
import { SalaryLevelsModule } from '../salary_levels/salary_levels.module';
import { KpiFormulaTemplate } from './entities/kpi-formula-template.entity';
import { SaleKpiProfile } from './entities/sale-kpi-profile.entity';
import { KpiPayrollSheet } from './entities/kpi-payroll-sheet.entity';
import { KpiPayrollRow } from './entities/kpi-payroll-row.entity';
import { KpiSimulationScenario } from './entities/kpi-simulation-scenario.entity';
import { KpiPayrollSyncService } from './kpi-payroll-sync.service';
import { KpiPayrollExportService } from './kpi-payroll-export.service';
import { KpiPayrollService } from './kpi-payroll.service';
import { KpiPayrollCronjob } from './kpi-payroll.cronjob';
import { KpiPayrollAdminController } from './kpi-payroll-admin.controller';
import { KpiPayrollSelfController } from './kpi-payroll-self.controller';
import { KpiPayrollTeamController } from './kpi-payroll-team.controller';

@Module({
  imports: [
    SalaryLevelsModule,
    TypeOrmModule.forFeature([
      KpiFormulaTemplate,
      SaleKpiProfile,
      KpiPayrollSheet,
      KpiPayrollRow,
      KpiSimulationScenario,
      // Read-only entities from existing modules for live payroll sync
      User,
      NkmSaleMap,
      CustomerAssignment,
      Customer,
      CustomerRevenueDaily,
      SaleRevenueTarget,
      CustomerAppointment,
      KpiSlaViolation,
      KpiMonthlyResult,
      KpiDefinition,
      KpiVisitTarget,
    ]),
  ],
  controllers: [
    KpiPayrollAdminController,
    KpiPayrollTeamController,
    KpiPayrollSelfController,
  ],
  providers: [
    KpiPayrollSyncService,
    KpiPayrollExportService,
    KpiPayrollService,
    KpiPayrollCronjob,
  ],
  exports: [KpiPayrollService],
})
export class KpiPayrollModule {}
