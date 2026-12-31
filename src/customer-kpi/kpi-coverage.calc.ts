import { KpiMonthlyStatus } from './kpi-monthly-result.entity';
import { KpiQuarterStatus } from './kpi-quarterly-settlement.entity';
import {
  normalizeGroupTier,
  pickGroupRepresentative,
  resolveGroupTier,
} from './kpi-group-count';

/**
 * Công thức thuần cho độ phủ khách KEY và quyết toán quý.
 *
 * Tách khỏi service để test được bằng dữ liệu giả (scripts/test-kpi-coverage.ts)
 * mà không cần DB. Service chỉ lo nạp dữ liệu, gọi hàm ở đây và ghi snapshot.
 */

export interface CoverageAssignment {
  saleId: number;
  customerCode: string;
  /** KEY | NON (so sánh không phân biệt hoa thường). */
  tier: string | null;
  /**
   * id nhóm khách gộp (MẸ id) — cả nhóm chỉ là MỘT số đếm trong N_key và
   * Covered_key. Bỏ trống (test cũ/dữ liệu cũ) → mỗi mã là một nhóm.
   */
  groupId?: number | string | null;
  /**
   * Dòng của MẸ trong nhóm (`customers.parent_customer_id == null`). Quy tắc
   * tier đại diện: tier của MẸ trước; không có MẸ trong sale thì lấy tier mạnh
   * nhất (KEY > NON). Bỏ trống → tính theo tier mạnh nhất.
   */
  isMother?: boolean;
}

export interface CoverageRevenueRow {
  slpCode: number;
  customerCode: string;
  quantity: number;
  lineTotal: number;
}

export interface SaleSlpMapping {
  saleId: number;
  /** Các slp_code của sale; rỗng = chưa map được mã NKM. */
  slpCodes: number[];
}

export interface MonthlyCoverageResult {
  saleId: number;
  nKey: number;
  coveredKey: number;
  coverageRate: number;
  status: KpiMonthlyStatus;
  /** Danh sách customer_code KEY — dùng cho snapshot/đối soát. */
  keyCodes: string[];
  coveredCodes: string[];
  /** Có map được slpCode không; false => PENDING. */
  hasMapping: boolean;
}

export interface QuarterTargetInput {
  saleId: number;
  targetValue: number;
  /** `sale_revenue_target.actual_value` — số S1 tự tính. */
  actualValue: number;
  hasTarget: boolean;
  /** `updated_at` của S1 quá cũ → fallback doanh thu ngày. */
  actualValueStale?: boolean;
}

export interface QuarterSettlementResult {
  saleId: number;
  nKey: number;
  coveredKey: number;
  keyCoverageRate: number;
  targetValue: number;
  actualRevenue: number;
  /** `s1_quarter_api` | `daily_fallback` | `missing_mapping` | `missing_target` */
  revenueSource: string;
  revenueAchieved: boolean;
  keyAchieved: boolean;
  status: KpiQuarterStatus;
  keyCodes: string[];
  coveredCodes: string[];
}

const normalizeCode = (value: string | null | undefined): string =>
  String(value ?? '').trim();

const round2 = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

/** Gom doanh thu theo slpCode -> customerCode; quantity > 0 mới tính là có phát sinh. */
function buildRevenueIndex(
  rows: CoverageRevenueRow[],
): Map<number, Map<string, { quantity: number; lineTotal: number }>> {
  const index = new Map<
    number,
    Map<string, { quantity: number; lineTotal: number }>
  >();
  for (const row of rows) {
    const code = normalizeCode(row.customerCode);
    if (!code) continue;
    const byCustomer =
      index.get(row.slpCode) ??
      new Map<string, { quantity: number; lineTotal: number }>();
    const current = byCustomer.get(code) ?? { quantity: 0, lineTotal: 0 };
    current.quantity += Number(row.quantity) || 0;
    current.lineTotal += Number(row.lineTotal) || 0;
    byCustomer.set(code, current);
    index.set(row.slpCode, byCustomer);
  }
  return index;
}

interface CoverageGroupMember {
  customerCode: string;
  tier: string | null;
  /** true = MẸ; false = CON; undefined = dữ liệu cũ chưa rõ vai trò. */
  isMother: boolean | undefined;
}

interface CoverageGroupInfo {
  key: string;
  /** Tier đại diện: MẸ trước, không có MẸ thì mạnh nhất (KEY > NON). */
  tier: 'KEY' | 'NON' | null;
  /** Mã của các thành viên CÙNG tier đại diện — nguồn xét phát sinh. */
  tierCodes: string[];
  /** Mã đại diện (MẸ nếu có) — dùng cho snapshot keyCodes/coveredCodes. */
  representativeCode: string;
}

/**
 * Gom assignment thành NHÓM khách (sale, groupId). Từ 27/11/2026 cả nhóm là
 * MỘT đơn vị đếm: MẸ + 3 CON KEY → N_key tăng 1, không phải 4.
 *
 * Tier đại diện theo quy tắc chung (`kpi-group-count`): tier của MẸ; không có
 * MẸ trong sale thì lấy tier mạnh nhất. Dữ liệu cũ/test không có groupId →
 * mỗi mã một nhóm, hành vi không đổi.
 */
function buildCoverageGroups(
  assignments: CoverageAssignment[],
): Map<number, Map<string, CoverageGroupInfo>> {
  const membersBySale = new Map<number, Map<string, CoverageGroupMember[]>>();
  for (const row of assignments) {
    const code = normalizeCode(row.customerCode);
    if (!code) continue;
    const key = row.groupId != null ? `g:${String(row.groupId)}` : `c:${code}`;
    const byGroup =
      membersBySale.get(row.saleId) ?? new Map<string, CoverageGroupMember[]>();
    const members = byGroup.get(key) ?? [];
    members.push({
      customerCode: code,
      tier: row.tier ?? null,
      isMother: row.isMother,
    });
    byGroup.set(key, members);
    membersBySale.set(row.saleId, byGroup);
  }

  const getters = {
    tier: (member: CoverageGroupMember) => member.tier,
    isMother: (member: CoverageGroupMember) => Boolean(member.isMother),
  };
  const bySale = new Map<number, Map<string, CoverageGroupInfo>>();
  for (const [saleId, byGroup] of membersBySale) {
    const groups = new Map<string, CoverageGroupInfo>();
    for (const [key, members] of byGroup) {
      // Nhóm vẫn là MỘT khách kể cả khi sale chỉ có CON (MẸ không được phân
      // công): `resolveGroupTier` khi đó lấy tier mạnh nhất (KEY > NON).
      const tier = resolveGroupTier(members, getters);
      const tierCodes = [
        ...new Set(
          members
            .filter((member) => normalizeGroupTier(member.tier) === tier)
            .map((member) => member.customerCode),
        ),
      ];
      groups.set(key, {
        key,
        tier,
        tierCodes,
        representativeCode: pickGroupRepresentative(members, getters)
          .customerCode,
      });
    }
    bySale.set(saleId, groups);
  }
  return bySale;
}

/**
 * Nhóm KEY đã phát sinh: có ít nhất một mã CÙNG tier đại diện bán
 * (quantity > 0). MẸ KEY bán → cả nhóm KEY được cover, nhưng nhóm chỉ tính
 * MỘT khách trong N_key/Covered_key.
 */
function coveredKeyGroups(
  groups: Map<string, CoverageGroupInfo>,
  revenue: Map<string, { quantity: number; lineTotal: number }>,
): Set<string> {
  const covered = new Set<string>();
  for (const group of groups.values()) {
    if (group.tier !== 'KEY') continue;
    if (
      group.tierCodes.some((code) => (revenue.get(code)?.quantity ?? 0) > 0)
    ) {
      covered.add(group.key);
    }
  }
  return covered;
}

/** Doanh thu theo khách của một sale trong kỳ (cộng các slpCode của sale). */
function revenueByCustomerOfSale(
  revenueIndex: Map<
    number,
    Map<string, { quantity: number; lineTotal: number }>
  >,
  slpCodes: number[],
): Map<string, { quantity: number; lineTotal: number }> {
  const result = new Map<string, { quantity: number; lineTotal: number }>();
  for (const slpCode of slpCodes) {
    const byCustomer = revenueIndex.get(slpCode);
    if (!byCustomer) continue;
    for (const [customerCode, value] of byCustomer) {
      const current = result.get(customerCode) ?? {
        quantity: 0,
        lineTotal: 0,
      };
      current.quantity += value.quantity;
      current.lineTotal += value.lineTotal;
      result.set(customerCode, current);
    }
  }
  return result;
}

/**
 * Độ phủ tháng:
 *   N_key       = số NHÓM KEY được giao (khách gộp = 1; khách đứng riêng = 1)
 *   Covered_key = số NHÓM KEY có thành viên cùng tier phát sinh (quantity > 0)
 *   status      = PASSED nếu coverage_rate >= targetRate; N_key = 0 -> EXEMPT
 *   không map được slpCode -> PENDING (không kết luận trượt oan)
 */
export function computeMonthlyCoverage(
  assignments: CoverageAssignment[],
  revenueRows: CoverageRevenueRow[],
  mappings: SaleSlpMapping[],
  targetRate = 60,
): Map<number, MonthlyCoverageResult> {
  const groupsBySale = buildCoverageGroups(assignments);
  const revenueIndex = buildRevenueIndex(revenueRows);
  const result = new Map<number, MonthlyCoverageResult>();

  for (const mapping of mappings) {
    const groups =
      groupsBySale.get(mapping.saleId) ?? new Map<string, CoverageGroupInfo>();
    const keyGroups = [...groups.values()].filter(
      (group) => group.tier === 'KEY',
    );
    // Mỗi nhóm một mã đại diện (MẸ nếu có) — keyCodes.length = nKey.
    const keyCodes = keyGroups.map((group) => group.representativeCode).sort();
    const hasMapping = mapping.slpCodes.length > 0;
    const revenue = revenueByCustomerOfSale(revenueIndex, mapping.slpCodes);
    const coveredSet = coveredKeyGroups(groups, revenue);
    const coveredCodes = keyGroups
      .filter((group) => coveredSet.has(group.key))
      .map((group) => group.representativeCode)
      .sort();
    const nKey = keyGroups.length;
    const coveredKey = coveredCodes.length;
    const coverageRate = nKey > 0 ? round2((coveredKey / nKey) * 100) : 0;

    let status: KpiMonthlyStatus;
    if (nKey === 0) {
      status = KpiMonthlyStatus.EXEMPT_NO_KEY;
    } else if (!hasMapping) {
      status = KpiMonthlyStatus.PENDING;
    } else if (coverageRate >= targetRate) {
      status = KpiMonthlyStatus.PASSED;
    } else {
      status = KpiMonthlyStatus.FAILED;
    }

    result.set(mapping.saleId, {
      saleId: mapping.saleId,
      nKey,
      coveredKey,
      coverageRate,
      status,
      keyCodes,
      coveredCodes,
      hasMapping,
    });
  }

  return result;
}

/**
 * Quyết toán quý:
 *   - Doanh số: dùng actual_value của S1; nếu actual_value = 0 nhưng daily > 0
 *     thì fallback daily và ghi rõ revenue_source (không tự phân bổ lại).
 *   - Độ phủ: phải 100% N_key; N_key = 0 -> miễn trừ.
 *   - Thiếu target / thiếu mapping -> PENDING_DATA, không kết luận.
 */
export function computeQuarterSettlement(
  assignments: CoverageAssignment[],
  revenueRows: CoverageRevenueRow[],
  mappings: SaleSlpMapping[],
  targets: QuarterTargetInput[],
): Map<number, QuarterSettlementResult> {
  const groupsBySale = buildCoverageGroups(assignments);
  const revenueIndex = buildRevenueIndex(revenueRows);
  const targetBySale = new Map(targets.map((row) => [row.saleId, row]));
  const result = new Map<number, QuarterSettlementResult>();

  for (const mapping of mappings) {
    const target = targetBySale.get(mapping.saleId) ?? {
      saleId: mapping.saleId,
      targetValue: 0,
      actualValue: 0,
      hasTarget: false,
    };
    const groups =
      groupsBySale.get(mapping.saleId) ?? new Map<string, CoverageGroupInfo>();
    const keyGroups = [...groups.values()].filter(
      (group) => group.tier === 'KEY',
    );
    const keyCodes = keyGroups.map((group) => group.representativeCode).sort();
    const revenue = revenueByCustomerOfSale(revenueIndex, mapping.slpCodes);
    const coveredSet = coveredKeyGroups(groups, revenue);
    const coveredCodes = keyGroups
      .filter((group) => coveredSet.has(group.key))
      .map((group) => group.representativeCode)
      .sort();
    const nKey = keyGroups.length;
    const coveredKey = coveredCodes.length;
    const keyCoverageRate = nKey > 0 ? round2((coveredKey / nKey) * 100) : 0;

    const dailyTotal = [
      ...assignments,
    ]
      .filter((row) => Number(row.saleId) === Number(mapping.saleId))
      .reduce((codes, row) => {
        const code = normalizeCode(row.customerCode);
        if (code) codes.add(code);
        return codes;
      }, new Set<string>());
    let assignedDailyTotal = 0;
    for (const [code, item] of revenue) {
      if (dailyTotal.has(code)) assignedDailyTotal += item.lineTotal;
    }
    const s1Stale = Boolean(target.actualValueStale);
    let actualRevenue = Number(target.actualValue) || 0;
    let revenueSource = 's1_quarter_api';
    if (
      target.hasTarget &&
      (s1Stale || actualRevenue === 0) &&
      assignedDailyTotal > 0
    ) {
      actualRevenue = round2(assignedDailyTotal);
      revenueSource = s1Stale ? 'daily_fallback_stale_s1' : 'daily_fallback';
    }

    let status: KpiQuarterStatus;
    if (mapping.slpCodes.length === 0) {
      status = KpiQuarterStatus.PENDING_DATA;
      revenueSource = 'missing_mapping';
    } else if (!target.hasTarget) {
      status = KpiQuarterStatus.PENDING_DATA;
      revenueSource = 'missing_target';
    } else if ((Number(target.targetValue) || 0) <= 0) {
      status = KpiQuarterStatus.PENDING_DATA;
      revenueSource = 'missing_target';
    } else {
      const revenueAchieved = actualRevenue >= Number(target.targetValue);
      const keyAchieved = nKey === 0 ? true : coveredKey === nKey;
      if (nKey === 0) {
        status = revenueAchieved
          ? KpiQuarterStatus.EXEMPT_NO_KEY
          : KpiQuarterStatus.FAILED_REVENUE;
      } else if (revenueAchieved && keyAchieved) {
        status = KpiQuarterStatus.PASSED;
      } else if (!revenueAchieved && keyAchieved) {
        status = KpiQuarterStatus.FAILED_REVENUE;
      } else if (revenueAchieved && !keyAchieved) {
        status = KpiQuarterStatus.FAILED_KEY_COVERAGE;
      } else {
        status = KpiQuarterStatus.FAILED_BOTH;
      }
    }

    const revenueAchieved =
      Number(target.targetValue) > 0 &&
      actualRevenue >= Number(target.targetValue);
    const keyAchieved = nKey === 0 ? true : coveredKey === nKey;

    result.set(mapping.saleId, {
      saleId: mapping.saleId,
      nKey,
      coveredKey,
      keyCoverageRate,
      targetValue: Number(target.targetValue) || 0,
      actualRevenue,
      revenueSource,
      revenueAchieved,
      keyAchieved,
      status,
      keyCodes,
      coveredCodes,
    });
  }

  return result;
}
