/**
 * Kiểm tra độ tươi của `sale_revenue_target` (số S1 do API NKM trả về).
 *
 * Khi S1 cũ hơn ngưỡng, các nơi dùng `actual_value` (payroll quý, quyết toán
 * quý) sẽ fallback sang doanh thu ngày để tránh chốt sai số liệu.
 */
export function s1StaleHours(): number {
  const raw = process.env.KPI_S1_STALE_HOURS;
  if (raw === undefined || raw === '') return 24;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24;
}

export function isSaleTargetStale(
  updatedAt: Date | string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!updatedAt) return true;
  const time = new Date(updatedAt).getTime();
  if (!Number.isFinite(time)) return true;
  return now - time > s1StaleHours() * 3600 * 1000;
}
