import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { User } from '../users/user.entity';
import { CustomerAssignment } from '../customer-kpi/customer-assignment.entity';
import { Customer } from '../customer-kpi/customer.entity';
import { CustomerRevenueDaily } from '../customer-kpi/customer-revenue-daily.entity';
import { SaleRevenueTarget } from '../customer-kpi/sale-revenue-target.entity';
import { CustomerAppointment } from '../customer-kpi/customer-appointment.entity';
import {
  KpiSlaScreeningStatus,
  KpiSlaViolation,
} from '../customer-kpi/kpi-sla-violation.entity';
import { KpiMonthlyResult } from '../customer-kpi/kpi-monthly-result.entity';
import {
  KpiDefinition,
  ScoringMode,
} from '../customer-kpi/kpi-definition.entity';
import {
  KpiVisitTarget,
  KpiVisitTargetPeriod,
  KpiVisitTargetTier,
  KpiVisitTargetType,
} from '../customer-kpi/kpi-visit-target.entity';
import { NkmSaleMap } from '../customer-kpi/nkm-sale-map.entity';
import { groupBySaleGroup } from '../customer-kpi/kpi-group-count';
import {
  fiscalQuarterMonths,
  fiscalQuarterOf,
  fiscalQuarterRange,
  fiscalYearOf,
} from '../customer-kpi/nkm-fiscal';
import { SalaryLevelsService } from '../salary_levels/salary_levels.service';
import { SalaryLevel } from '../salary_levels/salary_level.entity';
import { SalaryLevelEntry } from './kpi-payroll.types';
import { SaleKpiProfile } from './entities/sale-kpi-profile.entity';
import { KpiPayrollSheet } from './entities/kpi-payroll-sheet.entity';
import { KpiPayrollRow } from './entities/kpi-payroll-row.entity';
import { isSaleTargetStale } from '../customer-kpi/s1-freshness';

export interface SyncedSaleRowData {
  saleId: number;
  employeeCode: string;
  fullName: string;
  teamName: string | null;
  autoLevel: number | null;
  profile: SaleKpiProfile | null;
  syncedInputs: Record<string, string | number | null>;
}

const round2 = (v: number): number =>
  Math.round((v + Number.EPSILON) * 100) / 100;

function monthDateRange(periodMonth: string): { from: string; to: string } {
  const [y, m] = periodMonth.split('-').map(Number);
  const from = `${periodMonth}-01`;
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { from, to };
}

function previousMonthsList(periodMonth: string, count: number): string[] {
  const [y, m] = periodMonth.split('-').map(Number);
  const res: string[] = [];
  for (let i = 1; i <= count; i++) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    res.push(d.toISOString().slice(0, 7));
  }
  return res;
}

@Injectable()
export class KpiPayrollSyncService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(NkmSaleMap)
    private readonly saleMapRepo: Repository<NkmSaleMap>,
    @InjectRepository(CustomerAssignment)
    private readonly assignmentRepo: Repository<CustomerAssignment>,
    @InjectRepository(Customer)
    private readonly customerRepo: Repository<Customer>,
    @InjectRepository(CustomerRevenueDaily)
    private readonly revenueRepo: Repository<CustomerRevenueDaily>,
    @InjectRepository(SaleRevenueTarget)
    private readonly quarterTargetRepo: Repository<SaleRevenueTarget>,
    @InjectRepository(CustomerAppointment)
    private readonly appointmentRepo: Repository<CustomerAppointment>,
    @InjectRepository(KpiSlaViolation)
    private readonly slaViolationRepo: Repository<KpiSlaViolation>,
    @InjectRepository(KpiMonthlyResult)
    private readonly monthlyResultRepo: Repository<KpiMonthlyResult>,
    @InjectRepository(KpiDefinition)
    private readonly kpiDefinitionRepo: Repository<KpiDefinition>,
    @InjectRepository(KpiVisitTarget)
    private readonly visitTargetRepo: Repository<KpiVisitTarget>,
    @InjectRepository(SaleKpiProfile)
    private readonly profileRepo: Repository<SaleKpiProfile>,
    @InjectRepository(KpiPayrollSheet)
    private readonly sheetRepo: Repository<KpiPayrollSheet>,
    @InjectRepository(KpiPayrollRow)
    private readonly rowRepo: Repository<KpiPayrollRow>,
    private readonly salaryLevelsService: SalaryLevelsService,
  ) {}

  async collectSystemInputsForMonth(
    periodMonth: string,
    salaryLevels: SalaryLevelEntry[],
  ): Promise<SyncedSaleRowData[]> {
    const { from: monthFrom, to: monthTo } = monthDateRange(periodMonth);
    const fiscalYear = fiscalYearOf(monthFrom);
    const quarter = fiscalQuarterOf(monthFrom);
    const quarterRange = fiscalQuarterRange(fiscalYear, quarter)!;
    const quarterMonths = fiscalQuarterMonths(fiscalYear, quarter);
    const priorQuarterMonths = quarterMonths.filter((m) => m < periodMonth);

    // 1. Discover active sales: users with CustomerAssignment, NkmSaleMap, or SaleKpiProfile
    const assignmentSaleRows = await this.assignmentRepo
      .createQueryBuilder('a')
      .innerJoin('a.customer', 'c')
      .select('DISTINCT a.sale_id', 'saleId')
      .where('c.status <> :deleted', { deleted: 'deleted' })
      .getRawMany<{ saleId: number | string }>();

    const activeMaps = await this.saleMapRepo.find({
      where: { is_active: true },
    });
    const mapByEmpCode = new Map<string, NkmSaleMap[]>();
    for (const m of activeMaps) {
      const code = String(m.employee_code ?? '').trim();
      if (!code) continue;
      const list = mapByEmpCode.get(code) ?? [];
      list.push(m);
      mapByEmpCode.set(code, list);
    }

    const profiles = await this.profileRepo.find();
    const profileBySale = new Map<number, SaleKpiProfile>();
    for (const p of profiles) profileBySale.set(Number(p.sale_id), p);

    const mappedEmpCodes = [...mapByEmpCode.keys()];
    const candidateUsersByMap = mappedEmpCodes.length
      ? await this.userRepo
          .createQueryBuilder('u')
          .leftJoinAndSelect('u.departments', 'd')
          .where('u.employeeCode IN (:...codes)', { codes: mappedEmpCodes })
          .andWhere('u.deletedAt IS NULL')
          .getMany()
      : [];

    const saleIdSet = new Set<number>();
    for (const r of assignmentSaleRows) {
      if (Number(r.saleId)) saleIdSet.add(Number(r.saleId));
    }
    for (const u of candidateUsersByMap) saleIdSet.add(u.id);
    for (const p of profiles) saleIdSet.add(Number(p.sale_id));

    if (saleIdSet.size === 0) return [];
    const saleIds = [...saleIdSet].sort((a, b) => a - b);

    const users = await this.userRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.departments', 'd')
      .where('u.id IN (:...saleIds)', { saleIds })
      .andWhere('u.deletedAt IS NULL')
      .getMany();

    const userMap = new Map<number, User>();
    for (const u of users) userMap.set(u.id, u);

    const validSaleIds = saleIds.filter((id) => userMap.has(id));
    if (validSaleIds.length === 0) return [];

    // 2. Build slpCodes per sale
    const slpCodesBySale = new Map<number, number[]>();
    const allSlpCodesSet = new Set<number>();
    for (const saleId of validSaleIds) {
      const empCode = String(userMap.get(saleId)?.employeeCode ?? '').trim();
      const maps = empCode ? (mapByEmpCode.get(empCode) ?? []) : [];
      const slps = [...new Set(maps.map((m) => m.slp_code).filter(Boolean))];
      slpCodesBySale.set(saleId, slps);
      for (const s of slps) allSlpCodesSet.add(s);
    }
    const allSlpCodes = [...allSlpCodesSet];

    // 3. Load customer assignments (grouped MẸ/CON)
    const rawAssignments = await this.assignmentRepo
      .createQueryBuilder('a')
      .innerJoin('a.customer', 'c')
      .select('a.sale_id', 'saleId')
      .addSelect('a.customer_id', 'customerId')
      .addSelect('c.customer_code', 'customerCode')
      .addSelect('c.parent_customer_id', 'parentCustomerId')
      .addSelect('a.customer_tier', 'tier')
      .where('a.sale_id IN (:...saleIds)', { saleIds: validSaleIds })
      .andWhere('c.status <> :deleted', { deleted: 'deleted' })
      .getRawMany<{
        saleId: number | string;
        customerId: number | string;
        customerCode: string;
        parentCustomerId: number | string | null;
        tier: string | null;
      }>();

    const assignmentItems = rawAssignments.map((r) => ({
      saleId: Number(r.saleId),
      customerId: Number(r.customerId),
      customerCode: String(r.customerCode ?? '').trim(),
      groupId:
        r.parentCustomerId != null
          ? Number(r.parentCustomerId)
          : Number(r.customerId),
      isMother: r.parentCustomerId == null,
      tier: r.tier,
    }));

    const groupBuckets = groupBySaleGroup(assignmentItems, {
      saleId: (r) => r.saleId,
      groupId: (r) => r.groupId,
      customerId: (r) => r.customerId,
      tier: (r) => r.tier,
      isMother: (r) => r.isMother,
    });

    const bucketsBySale = new Map<number, typeof groupBuckets>();
    for (const b of groupBuckets) {
      const list = bucketsBySale.get(b.saleId) ?? [];
      list.push(b);
      bucketsBySale.set(b.saleId, list);
    }

    // 4. Load monthly revenue + quarter revenue from customer_revenue_daily
    const monthRevIndex = await this.loadRevenueBySlpAndCustomer(
      allSlpCodes,
      monthFrom,
      monthTo,
    );
    const quarterRevIndex = await this.loadRevenueBySlpAndCustomer(
      allSlpCodes,
      quarterRange.from,
      quarterRange.to,
    );

    // 5. Load Quarter Targets (SaleRevenueTarget)
    const quarterTargetBySlp = new Map<number, SaleRevenueTarget>();
    if (allSlpCodes.length > 0) {
      const targets = await this.quarterTargetRepo.find({
        where: {
          slp_code: In(allSlpCodes),
          fiscal_year: fiscalYear,
          quarter,
        },
      });
      for (const t of targets) quarterTargetBySlp.set(t.slp_code, t);
    }

    // 6. Load completed matched visits in month (grouped MẸ/CON) & per-sale visit targets
    const visitedGroupsBySale = await this.loadVisitedGroupCounts(
      validSaleIds,
      monthFrom,
      monthTo,
    );
    const visitTargets = await this.visitTargetRepo.find({
      where: {
        sale_id: In(validSaleIds),
        period_type: KpiVisitTargetPeriod.MONTH,
        period_key: periodMonth,
        customer_tier: KpiVisitTargetTier.ALL,
      },
    });
    const visitTargetBySale = new Map<number, KpiVisitTarget>();
    for (const vt of visitTargets) {
      visitTargetBySale.set(Number(vt.sale_id), vt);
    }

    // 7. Load SLA 2h violations in month
    const slaViolationsBySale = await this.loadSlaViolationCounts(
      validSaleIds,
      periodMonth,
    );

    // 8. Load previous 2 months Key bonus in the same fiscal quarter
    const prevKeyBonusBySale = await this.loadPrevMonthsKeyBonus(
      validSaleIds,
      priorQuarterMonths,
    );

    // 9. Load consecutive under-70% months before periodMonth
    const prevUnder70BySale = await this.loadPrevUnder70Streak(
      validSaleIds,
      periodMonth,
    );

    // Normalize salaryLevels to SalaryLevel shape for pickLevel
    const levelEntities: SalaryLevel[] = salaryLevels.map(
      (l) =>
        ({
          level: Number(l.level),
          revenue_threshold: Number(l.revenue_threshold),
          monthly_salary: Number(l.monthly_salary),
        }) as SalaryLevel,
    );

    // 10. Assemble per-sale synced row data
    const results: SyncedSaleRowData[] = [];

    for (const saleId of validSaleIds) {
      const user = userMap.get(saleId)!;
      const empCode = String(user.employeeCode ?? `USER_${saleId}`).trim();
      const mapDept =
        empCode && mapByEmpCode.get(empCode)?.[0]?.dept_code
          ? mapByEmpCode.get(empCode)![0].dept_code
          : null;
      const teamName = this.resolveTeamName(user, mapDept);
      const slps = slpCodesBySale.get(saleId) ?? [];
      const saleBuckets = bucketsBySale.get(saleId) ?? [];

      // Merge monthly and quarterly revenue across all slpCodes of this sale
      const monthByCustomer = new Map<
        string,
        { quantity: number; lineTotal: number }
      >();
      for (const slp of slps) {
        const mMap = monthRevIndex.get(slp);
        if (!mMap) continue;
        for (const [code, agg] of mMap.entries()) {
          const prev = monthByCustomer.get(code) ?? {
            quantity: 0,
            lineTotal: 0,
          };
          prev.quantity += agg.quantity;
          prev.lineTotal += agg.lineTotal;
          monthByCustomer.set(code, prev);
        }
      }

      // Doanh số thực đạt tháng CHỈ tính trên các khách được PHÂN CÔNG cho
      // sale — cùng phạm vi với báo cáo tổng quan customer-kpi. Không cộng
      // doanh số phát sinh dưới slp_code ở mã khách chưa phân công.
      const assignedCodes = new Set<string>();
      for (const bucket of saleBuckets) {
        for (const member of bucket.members) {
          if (member.customerCode) assignedCodes.add(member.customerCode);
        }
      }
      let actualDsMonth = 0;
      for (const code of assignedCodes) {
        actualDsMonth += monthByCustomer.get(code)?.lineTotal ?? 0;
      }

      const quarterByCustomer = new Map<
        string,
        { quantity: number; lineTotal: number }
      >();
      for (const slp of slps) {
        const qMap = quarterRevIndex.get(slp);
        if (!qMap) continue;
        for (const [code, agg] of qMap.entries()) {
          const prev = quarterByCustomer.get(code) ?? {
            quantity: 0,
            lineTotal: 0,
          };
          prev.quantity += agg.quantity;
          prev.lineTotal += agg.lineTotal;
          quarterByCustomer.set(code, prev);
        }
      }
      let assignedQuarterRevenue = 0;
      for (const code of assignedCodes) {
        assignedQuarterRevenue += quarterByCustomer.get(code)?.lineTotal ?? 0;
      }

      // Partition customer_codes strictly (KEY takes precedence if a code appears twice)
      const keyCodesSet = new Set<string>();
      const nonKeyCodesSet = new Set<string>();
      let targetKeyQuarter = 0;
      let keyCustomersMonth = 0;
      let nonKeyCustomersMonth = 0;
      let uniqueKeyQuarter = 0;

      for (const bucket of saleBuckets) {
        if (bucket.tier === 'KEY') {
          targetKeyQuarter += 1;
          const tierCodes = bucket.members
            .filter(
              (m) => String(m.tier ?? '').toUpperCase() === 'KEY' || m.isMother,
            )
            .map((m) => m.customerCode)
            .filter(Boolean);
          for (const c of tierCodes) keyCodesSet.add(c);
          const coveredMonth = tierCodes.some(
            (c) => (monthByCustomer.get(c)?.quantity ?? 0) > 0,
          );
          if (coveredMonth) keyCustomersMonth += 1;

          const coveredQuarter = tierCodes.some(
            (c) => (quarterByCustomer.get(c)?.quantity ?? 0) > 0,
          );
          if (coveredQuarter) uniqueKeyQuarter += 1;
        } else if (bucket.tier === 'NON') {
          const tierCodes = bucket.members
            .filter(
              (m) => String(m.tier ?? '').toUpperCase() === 'NON' || m.isMother,
            )
            .map((m) => m.customerCode)
            .filter(Boolean);
          for (const c of tierCodes) nonKeyCodesSet.add(c);
          const coveredMonth = tierCodes.some(
            (c) => (monthByCustomer.get(c)?.quantity ?? 0) > 0,
          );
          if (coveredMonth) nonKeyCustomersMonth += 1;
        }
      }

      let keyDsMonth = 0;
      for (const code of keyCodesSet) {
        keyDsMonth += monthByCustomer.get(code)?.lineTotal ?? 0;
      }
      let nonKeyDsMonth = 0;
      for (const code of nonKeyCodesSet) {
        if (keyCodesSet.has(code)) continue; // Avoid double-counting KEY & NON
        nonKeyDsMonth += monthByCustomer.get(code)?.lineTotal ?? 0;
      }

      // Quarter Target & Actual
      let targetDsQuarter = 0;
      let actualDsQuarter = 0;
      let hasQuarterTarget = false;
      let hasStaleS1 = false;
      for (const slp of slps) {
        const row = quarterTargetBySlp.get(slp);
        if (row) {
          hasQuarterTarget = true;
          targetDsQuarter += Number(row.target_value) || 0;
          if (isSaleTargetStale(row.updated_at)) {
            hasStaleS1 = true;
          } else {
            actualDsQuarter += Number(row.actual_value) || 0;
          }
        }
      }
      // S1 quá cũ (API quý không cập nhật) → fallback sang doanh thu ngày của
      // khách được phân công, tránh chốt quý bằng số S1 đứng yên.
      if (hasQuarterTarget && hasStaleS1) {
        actualDsQuarter = assignedQuarterRevenue;
      }

      const autoLevel =
        hasQuarterTarget && targetDsQuarter > 0
          ? (this.salaryLevelsService.pickLevel(
              levelEntities,
              targetDsQuarter / 3,
            )?.level ?? null)
          : null;

      const isTelesale = user.isTelesale === true;
      const isSaleAdmin = user.isSaleAdmin === true;
      let saleVisitTarget: number | null = null;
      if (!isTelesale) {
        const vt = visitTargetBySale.get(saleId);
        if (vt) {
          const rawVal = Number(vt.target_value);
          if (Number.isFinite(rawVal)) {
            if (vt.target_type === KpiVisitTargetType.COUNT) {
              saleVisitTarget = Math.max(0, Math.round(rawVal));
            } else if (vt.target_type === KpiVisitTargetType.PERCENT) {
              saleVisitTarget = Math.max(
                0,
                Math.ceil((saleBuckets.length * rawVal) / 100),
              );
            }
          }
        }
      }

      const visitedCustomers = visitedGroupsBySale.get(saleId) ?? 0;
      const slaViolations = slaViolationsBySale.get(saleId) ?? 0;
      const slaConnected = slaViolations === 0 ? 1 : 0;
      const prev2mKeyBonus = prevKeyBonusBySale.get(saleId) ?? 0;
      const prevUnder70 = prevUnder70BySale.get(saleId) ?? 0;

      const profile = profileBySale.get(saleId) ?? null;

      results.push({
        saleId,
        employeeCode: empCode,
        fullName: user.fullName ?? user.username ?? `User #${saleId}`,
        teamName,
        autoLevel,
        profile,
        syncedInputs: {
          employee_code: empCode,
          full_name: user.fullName ?? user.username ?? `User #${saleId}`,
          team_name: teamName,
          level: autoLevel,
          actual_ds_month: round2(actualDsMonth),
          target_key_quarter: targetKeyQuarter,
          key_customers_month: keyCustomersMonth,
          key_ds_month: round2(keyDsMonth),
          non_key_customers_month: nonKeyCustomersMonth,
          non_key_ds_month: round2(nonKeyDsMonth),
          visited_customers: isTelesale ? 'Bỏ qua' : visitedCustomers,
          sla_connected: slaConnected,
          target_ds_quarter: round2(targetDsQuarter),
          actual_ds_quarter: round2(actualDsQuarter),
          unique_key_quarter: uniqueKeyQuarter,
          prev_2m_key_bonus: round2(prev2mKeyBonus),
          prev_under_70_months: prevUnder70,
          __is_telesale: isTelesale ? 1 : 0,
          __is_sale_admin: isSaleAdmin ? 1 : 0,
          __sale_visit_target: saleVisitTarget,
        },
      });
    }

    // Sort neatly by employee_code
    results.sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
    return results;
  }

  private async loadRevenueBySlpAndCustomer(
    slpCodes: number[],
    from: string,
    to: string,
  ): Promise<
    Map<number, Map<string, { quantity: number; lineTotal: number }>>
  > {
    const index = new Map<
      number,
      Map<string, { quantity: number; lineTotal: number }>
    >();
    if (slpCodes.length === 0) return index;

    for (let i = 0; i < slpCodes.length; i += 200) {
      const chunk = slpCodes.slice(i, i + 200);
      const rows = await this.revenueRepo
        .createQueryBuilder('r')
        .select('r.slp_code', 'slpCode')
        .addSelect('r.customer_code', 'customerCode')
        .addSelect('SUM(r.quantity)', 'quantity')
        .addSelect('SUM(r.line_total)', 'lineTotal')
        .where('r.slp_code IN (:...slps)', { slps: chunk })
        .andWhere('r.stat_date >= :from', { from })
        .andWhere('r.stat_date <= :to', { to })
        .groupBy('r.slp_code')
        .addGroupBy('r.customer_code')
        .getRawMany<{
          slpCode: number | string;
          customerCode: string;
          quantity: string;
          lineTotal: string;
        }>();

      for (const r of rows) {
        const slp = Number(r.slpCode);
        const code = String(r.customerCode ?? '').trim();
        if (!code) continue;
        const map =
          index.get(slp) ??
          new Map<string, { quantity: number; lineTotal: number }>();
        map.set(code, {
          quantity: Number(r.quantity) || 0,
          lineTotal: Number(r.lineTotal) || 0,
        });
        index.set(slp, map);
      }
    }
    return index;
  }

  /**
   * Ngày doanh thu thực tế mới nhất đã có trong kỳ (YYYY-MM-DD), dùng để
   * cảnh báo bảng lương đang lưu snapshot cũ hơn dữ liệu thực tế.
   */
  async loadLatestRevenueDate(periodMonth: string): Promise<string | null> {
    const { from, to } = monthDateRange(periodMonth);
    const row = await this.revenueRepo
      .createQueryBuilder('r')
      .select("DATE_FORMAT(MAX(r.stat_date), '%Y-%m-%d')", 'latestDate')
      .where('r.stat_date >= :from', { from })
      .andWhere('r.stat_date <= :to', { to })
      .getRawOne<{ latestDate: string | null }>();
    return row?.latestDate ? String(row.latestDate).slice(0, 10) : null;
  }

  private async loadVisitedGroupCounts(
    saleIds: number[],
    monthFrom: string,
    monthTo: string,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (saleIds.length === 0) return result;

    const rows = await this.appointmentRepo
      .createQueryBuilder('ap')
      .leftJoin(Customer, 'c', 'c.id = ap.customer_id')
      .select('ap.user_id', 'saleId')
      .addSelect('ap.customer_id', 'customerId')
      .addSelect('c.parent_customer_id', 'parentCustomerId')
      .addSelect('ap.customer_code', 'customerCode')
      .where('ap.user_id IN (:...saleIds)', { saleIds })
      .andWhere('ap.status = :status', { status: 'completed' })
      .andWhere('ap.mapping_status = :mapped', { mapped: 'matched' })
      .andWhere('ap.checkin_at >= :fromTs', { fromTs: `${monthFrom} 00:00:00` })
      .andWhere('ap.checkin_at <= :toTs', { toTs: `${monthTo} 23:59:59` })
      .getRawMany<{
        saleId: number | string;
        customerId: number | string | null;
        parentCustomerId: number | string | null;
        customerCode: string | null;
      }>();

    const groupsBySale = new Map<number, Set<string>>();
    for (const r of rows) {
      const saleId = Number(r.saleId);
      if (!saleId) continue;
      const groupKey =
        r.parentCustomerId != null
          ? `g:${r.parentCustomerId}`
          : r.customerId != null
            ? `g:${r.customerId}`
            : `code:${String(r.customerCode ?? '').trim()}`;
      const set = groupsBySale.get(saleId) ?? new Set<string>();
      set.add(groupKey);
      groupsBySale.set(saleId, set);
    }

    for (const [saleId, set] of groupsBySale.entries()) {
      result.set(saleId, set.size);
    }
    return result;
  }

  private async loadSlaViolationCounts(
    saleIds: number[],
    periodMonth: string,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (saleIds.length === 0) return result;

    const rows = await this.slaViolationRepo
      .createQueryBuilder('v')
      .select('v.sale_id', 'saleId')
      .addSelect('COUNT(v.id)', 'cnt')
      .where('v.sale_id IN (:...saleIds)', { saleIds })
      .andWhere('v.period = :period', { period: periodMonth })
      .andWhere('v.is_waived = :waived', { waived: false })
      .andWhere(
        '(v.screening_status IS NULL OR v.screening_status NOT IN (:...hidden))',
        {
          hidden: [
            KpiSlaScreeningStatus.PENDING,
            KpiSlaScreeningStatus.DISMISSED,
          ],
        },
      )
      .groupBy('v.sale_id')
      .getRawMany<{ saleId: number | string; cnt: string }>();

    for (const r of rows) {
      result.set(Number(r.saleId), Number(r.cnt) || 0);
    }
    return result;
  }

  private async loadPrevMonthsKeyBonus(
    saleIds: number[],
    priorQuarterMonths: string[],
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (saleIds.length === 0 || priorQuarterMonths.length === 0) return result;

    const sheets = await this.sheetRepo.find({
      where: { period_month: In(priorQuarterMonths) },
    });
    const sheetMonthsCovered = new Set<string>();
    if (sheets.length > 0) {
      const sheetIds = sheets.map((s) => s.id);
      for (const s of sheets) sheetMonthsCovered.add(s.period_month);
      const rows = await this.rowRepo.find({
        where: {
          sheet_id: In(sheetIds),
          sale_id: In(saleIds),
        },
      });
      for (const r of rows) {
        const val = Number(r.computed_values_json?.key_total_bonus) || 0;
        result.set(r.sale_id, (result.get(r.sale_id) ?? 0) + val);
      }
    }

    // Fallback to kpi_monthly_results for prior months in quarter without a payroll sheet
    const missingMonths = priorQuarterMonths.filter(
      (m) => !sheetMonthsCovered.has(m),
    );
    if (missingMonths.length > 0) {
      const monthlyRows = await this.monthlyResultRepo.find({
        where: {
          sale_id: In(saleIds),
          period_month: In(missingMonths),
        },
      });
      for (const mr of monthlyRows) {
        const val = Number(mr.bonus_amount) || 0;
        result.set(mr.sale_id, (result.get(mr.sale_id) ?? 0) + val);
      }
    }

    return result;
  }

  private async loadPrevUnder70Streak(
    saleIds: number[],
    periodMonth: string,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (saleIds.length === 0) return result;

    const prevMonths = previousMonthsList(periodMonth, 6);
    const sheets = await this.sheetRepo.find({
      where: { period_month: In(prevMonths) },
    });
    if (sheets.length === 0) return result;

    const sheetByMonth = new Map<string, KpiPayrollSheet>();
    for (const s of sheets) sheetByMonth.set(s.period_month, s);

    const rows = await this.rowRepo.find({
      where: {
        sheet_id: In(sheets.map((s) => s.id)),
        sale_id: In(saleIds),
      },
    });
    const rowBySheetSale = new Map<string, KpiPayrollRow>();
    for (const r of rows) {
      rowBySheetSale.set(`${r.sheet_id}|${r.sale_id}`, r);
    }

    for (const saleId of saleIds) {
      let streak = 0;
      for (const month of prevMonths) {
        const sheet = sheetByMonth.get(month);
        if (!sheet) break;
        const row = rowBySheetSale.get(`${sheet.id}|${saleId}`);
        if (!row) break;
        const levelVal = row.computed_values_json?.level;
        if (levelVal === null || levelVal === undefined || levelVal === '') {
          break;
        }
        const threshold =
          sheet.template_snapshot_json?.params?.find(
            (p) => p.key === 'P_DS_NGUONG_PHAT',
          )?.value ?? 0.7;
        const dsPct = Number(row.computed_values_json?.ds_pct);
        if (Number.isFinite(dsPct) && dsPct < Number(threshold)) {
          streak += 1;
        } else {
          break;
        }
      }
      if (streak > 0) result.set(saleId, streak);
    }

    return result;
  }

  private resolveTeamName(
    user: User | undefined,
    mapDept: string | null,
  ): string | null {
    const ipDeptNames = (user?.departments ?? [])
      .filter(
        (d) =>
          d?.server_ip && String(d.server_ip).trim() !== '' && !d.deletedAt,
      )
      .map((d) => String(d.name ?? '').trim())
      .filter(Boolean);
    return ipDeptNames.length > 0 ? ipDeptNames.join(', ') : (mapDept ?? null);
  }

  async loadLiveTeamNames(saleIds: number[]): Promise<Map<number, string | null>> {
    const result = new Map<number, string | null>();
    if (saleIds.length === 0) return result;

    const users = await this.userRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.departments', 'd')
      .where('u.id IN (:...saleIds)', { saleIds })
      .andWhere('u.deletedAt IS NULL')
      .getMany();

    const empCodes = [
      ...new Set(
        users
          .map((u) => String(u.employeeCode ?? '').trim())
          .filter(Boolean),
      ),
    ];
    const deptCodeByEmpCode = new Map<string, string>();
    if (empCodes.length > 0) {
      const maps = await this.saleMapRepo.find({
        where: { employee_code: In(empCodes), is_active: true },
      });
      for (const m of maps) {
        const code = String(m.employee_code ?? '').trim();
        if (code && m.dept_code && !deptCodeByEmpCode.has(code)) {
          deptCodeByEmpCode.set(code, m.dept_code);
        }
      }
    }

    for (const user of users) {
      const empCode = String(user.employeeCode ?? '').trim();
      const mapDept = empCode ? (deptCodeByEmpCode.get(empCode) ?? null) : null;
      result.set(user.id, this.resolveTeamName(user, mapDept));
    }
    return result;
  }

  async loadGlobalSupportKhachTarget(): Promise<number | null> {
    const def = await this.kpiDefinitionRepo.findOne({
      where: {
        team_group: 'kinh-doanh',
        key: 'support_khach',
      },
    });
    if (!def || def.scoring_mode !== ScoringMode.BINARY) return null;
    const val = Number(def.target_value);
    return Number.isFinite(val) && val >= 1 ? val : null;
  }
}
