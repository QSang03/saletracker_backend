/**
 * Quy tắc ĐẾM KHÁCH GỘP (MẸ/CON) dùng chung cho mọi báo cáo KPI.
 *
 * Trước đây khách gộp chỉ gộp BẰNG CHỨNG (tin nhắn/lịch hẹn/doanh số "reached")
 * còn số đếm thì vẫn tính từng mã: MẸ + 3 CON = 4 khách trong mọi mẫu số
 * "x/y khách". Từ 27/11/2026, một nhóm khách gộp chỉ là MỘT số đếm.
 *
 * Quy ước:
 * - Khoá nhóm = (saleId, groupId). `groupId = parent_customer_id ?? customerId`.
 *   Cùng một nhóm ở hai sale khác nhau vẫn đếm riêng ở mỗi sale — KPI chấm theo
 *   sale, không gộp chéo sale.
 * - Tier đại diện của nhóm (dùng cho bucket KEY/NON):
 *     1. Tier của MẸ nếu MẸ có phân công trong sale đó.
 *     2. Không có MẸ trong sale → tier MẠNH NHẤT trong nhóm (KEY > NON).
 * - Khách đứng riêng (không parent) vẫn là một nhóm một khách — hành vi không
 *   đổi. Cùng một khách có 2 phòng ban trong cùng sale cũng về 1 nhóm
 *   (groupId = customerId) nên chỉ đếm 1 lần.
 *
 * File này KHÔNG import service để tránh vòng lặp: engine chấm điểm, calc độ
 * phủ, visit coverage, care funnel và reports đều dùng chung.
 */

export type GroupTier = 'KEY' | 'NON' | null;

/** Tier đã chuẩn hoá hoa/thường; giá trị lạ trả null. */
export const normalizeGroupTier = (
  tier: string | null | undefined,
): GroupTier => {
  const upper = String(tier ?? '').toUpperCase();
  return upper === 'KEY' ? 'KEY' : upper === 'NON' ? 'NON' : null;
};

export interface GroupRowGetters<T> {
  saleId: (row: T) => number;
  groupId: (row: T) => number | string | null | undefined;
  customerId: (row: T) => number | string;
  tier: (row: T) => string | null | undefined;
  /** true = dòng của MẸ (customers.parent_customer_id == null). */
  isMother: (row: T) => boolean;
}

export interface GroupBucket<T> {
  /** `${saleId}|${groupId}` — khoá đếm duy nhất trong phạm vi một báo cáo. */
  key: string;
  saleId: number;
  groupId: number | string;
  tier: GroupTier;
  members: T[];
  /** MẸ trước; không có MẸ thì dòng KEY đầu tiên; cuối cùng là dòng đầu. */
  representative: T;
}

/** Tier đại diện nhóm theo quy tắc MẸ-first (xem đầu file). */
export const resolveGroupTier = <T>(
  members: T[],
  getters: Pick<GroupRowGetters<T>, 'tier' | 'isMother'>,
): GroupTier => {
  const mother = members.find((row) => getters.isMother(row));
  if (mother) return normalizeGroupTier(getters.tier(mother));
  if (members.some((row) => normalizeGroupTier(getters.tier(row)) === 'KEY')) {
    return 'KEY';
  }
  if (members.some((row) => normalizeGroupTier(getters.tier(row)) === 'NON')) {
    return 'NON';
  }
  return null;
};

const representativeRank = <T>(
  row: T,
  getters: Pick<GroupRowGetters<T>, 'tier' | 'isMother'>,
): number => {
  if (getters.isMother(row)) return 3;
  const tier = normalizeGroupTier(getters.tier(row));
  return tier === 'KEY' ? 2 : tier === 'NON' ? 1 : 0;
};

/** Chọn dòng đại diện: MẸ > KEY > NON > dòng đầu tiên. */
export const pickGroupRepresentative = <T>(
  members: T[],
  getters: Pick<GroupRowGetters<T>, 'tier' | 'isMother'>,
): T => {
  let best = members[0];
  let bestRank = representativeRank(best, getters);
  for (const row of members.slice(1)) {
    const rank = representativeRank(row, getters);
    if (rank > bestRank) {
      best = row;
      bestRank = rank;
    }
  }
  return best;
};

/**
 * Gom dòng theo (sale, groupId). Giữ thứ tự xuất hiện của nhóm để kết quả ổn
 * định giữa các lần chạy (test và báo cáo so sánh được).
 */
export const groupBySaleGroup = <T>(
  rows: T[],
  getters: GroupRowGetters<T>,
): GroupBucket<T>[] => {
  const buckets = new Map<string, GroupBucket<T>>();
  for (const row of rows) {
    const saleId = Number(getters.saleId(row)) || 0;
    const groupId = getters.groupId(row) ?? getters.customerId(row);
    const key = `${saleId}|${String(groupId)}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.members.push(row);
      continue;
    }
    buckets.set(key, {
      key,
      saleId,
      groupId,
      tier: null,
      members: [row],
      representative: row,
    });
  }
  for (const bucket of buckets.values()) {
    bucket.tier = resolveGroupTier(bucket.members, getters);
    bucket.representative = pickGroupRepresentative(bucket.members, getters);
  }
  return [...buckets.values()];
};

/** Đếm số nhóm theo tier đại diện — dùng cho mẫu số KEY/NON. */
export const countGroupsByTier = (
  buckets: GroupBucket<unknown>[],
): { key: number; non: number } => {
  const result = { key: 0, non: 0 };
  for (const bucket of buckets) {
    if (bucket.tier === 'KEY') result.key += 1;
    else if (bucket.tier === 'NON') result.non += 1;
  }
  return result;
};
