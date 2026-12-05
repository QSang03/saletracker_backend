#!/usr/bin/env node
/**
 * Backfill liên kết khách cho lịch hẹn theo quy tắc MỚI: chỉ so MÃ KH, bỏ qua
 * mã SAP. Dùng cho dữ liệu quá khứ đã sync trước khi đổi quy tắc (ví dụ lịch
 * ghi erp_cc=C00254 nhưng khách cùng mã trong danh mục là C00253).
 *
 * Cách dùng (đứng tại thư mục saletracker_backend):
 *   node scripts/backfill-appointment-customers.mjs            # dry-run, chỉ in kế hoạch
 *   node scripts/backfill-appointment-customers.mjs --apply    # ghi vào DB trong transaction
 *
 * Tham số:
 *   --apply            thực thi UPDATE (mặc định chỉ đọc)
 *   --database=<tên>   ghi đè DB_NAME trong .env
 *
 * Nguyên tắc:
 *   - Chỉ xử lý dòng có mapping_status là kết quả khớp KHÁCH
 *     (matched / unmatched_customer / ambiguous_customer). Các trạng thái do
 *     sale hoặc nguồn (ignored, ambiguous_sale, unmatched_sale,
 *     mapping_conflict, source_missing) giữ nguyên mapping_status; chỉ cập
 *     nhật customer_id nếu mã khách hiện tại khớp duy nhất danh mục.
 *   - Danh mục xét customers.status <> 'deleted' (giống sync; inactive vẫn khớp).
 *   - Mã lấy từ customer_appointments.customer_code. Dòng
 *     customer_code_source='name_regex' được so bằng mã đã làm sạch dấu
 *     chấm/dấu tiếng Việt (đúng cách fallback đã trích mã).
 *   - Nhiều khách cùng mã (khác SAP): nếu customer_id cũ đang trỏ vào một
 *     trong số đó thì giữ nguyên (bằng chứng cũ vẫn hợp lệ); nếu không thì
 *     ambiguous_customer, không đoán bừa.
 *   - Idempotent: chạy lại chỉ còn 0 dòng lệch.
 *
 * Không đụng tới sap_code, customer_code, payload hay synced_at.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import dotenv from 'dotenv';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(scriptDir, '..');
const req = createRequire(path.join(backendRoot, 'package.json'));
dotenv.config({ path: path.join(backendRoot, '.env') });

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const dbOverride = argv
  .find((a) => a.startsWith('--database='))
  ?.slice('--database='.length);

const config = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  database: dbOverride || process.env.DB_NAME,
};
if (!config.host || !config.user || !config.database) {
  console.error('Thiếu DB_HOST/DB_USERNAME/DB_NAME trong .env');
  process.exit(1);
}

// Mirror normAppointmentCode / relaxCustomerCode trong appointment-policy.ts.
const norm = (v) =>
  String(v ?? '')
    .trim()
    .toUpperCase();
const relax = (v) =>
  String(v ?? '')
    .trim()
    .replace(/[Đđ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\./g, '')
    .toUpperCase();

const CUSTOMER_STATUSES = new Set([
  'matched',
  'unmatched_customer',
  'ambiguous_customer',
]);

const mysql = req('mysql2/promise');
const conn = await mysql.createConnection(config);
let failed = false;
try {
  console.log(
    `DB: ${config.user}@${config.host}:${config.port}/${config.database} — ${
      apply ? 'APPLY' : 'DRY-RUN (thêm --apply để ghi)'
    }`,
  );

  const [customers] = await conn.query(
    "SELECT id, customer_code FROM customers WHERE status <> 'deleted'",
  );
  const byExact = new Map();
  const byRelaxed = new Map();
  const push = (map, key, id) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(id);
    else map.set(key, [id]);
  };
  for (const c of customers) {
    push(byExact, norm(c.customer_code), Number(c.id));
    push(byRelaxed, relax(c.customer_code), Number(c.id));
  }

  const [rows] = await conn.query(
    `SELECT id, customer_code, customer_code_source, customer_id, mapping_status
       FROM customer_appointments
      ORDER BY id`,
  );

  const plans = [];
  const transitions = new Map();
  for (const row of rows) {
    const source = row.customer_code_source === 'name_regex' ? 'name' : 'exact';
    const key =
      source === 'name' ? relax(row.customer_code) : norm(row.customer_code);
    const ids =
      (source === 'name' ? byRelaxed.get(key) : byExact.get(key)) ?? [];
    const oldCustomerId =
      row.customer_id == null ? null : Number(row.customer_id);

    let customerId = null;
    let customerStatus;
    if (ids.length === 1) {
      customerId = ids[0];
      customerStatus = 'matched';
    } else if (ids.length > 1) {
      // Không dùng SAP để đoán; chỉ giữ liên kết cũ nếu nó vẫn thuộc nhóm mã.
      if (oldCustomerId != null && ids.includes(oldCustomerId)) {
        customerId = oldCustomerId;
        customerStatus = 'matched';
      } else {
        customerStatus = 'ambiguous_customer';
      }
    } else {
      customerStatus = 'unmatched_customer';
    }

    const newStatus = CUSTOMER_STATUSES.has(row.mapping_status)
      ? customerStatus
      : row.mapping_status;
    if (customerId === oldCustomerId && newStatus === row.mapping_status)
      continue;

    const transition = `${row.mapping_status} -> ${newStatus}`;
    transitions.set(transition, (transitions.get(transition) ?? 0) + 1);
    plans.push({ id: row.id, customerId, newStatus });
  }

  console.log(
    `Quét ${rows.length} lịch hẹn, ${customers.length} khách trong danh mục; cần cập nhật ${plans.length} dòng.`,
  );
  for (const [transition, count] of [...transitions].sort())
    console.log(`  ${transition}: ${count}`);
  const sample = plans.slice(0, 20);
  if (sample.length) {
    console.log('Mẫu (id | customer_id mới | mapping_status mới):');
    for (const p of sample)
      console.log(`  ${p.id} | ${p.customerId ?? 'NULL'} | ${p.newStatus}`);
    if (plans.length > sample.length)
      console.log(`  ... và ${plans.length - sample.length} dòng khác`);
  }

  if (apply && plans.length) {
    await conn.beginTransaction();
    try {
      for (const p of plans) {
        await conn.query(
          'UPDATE customer_appointments SET customer_id = ?, mapping_status = ? WHERE id = ?',
          [p.customerId, p.newStatus, p.id],
        );
      }
      await conn.commit();
      console.log(`Đã ghi ${plans.length} dòng.`);
    } catch (error) {
      await conn.rollback();
      throw error;
    }
  } else if (!apply && plans.length) {
    console.log('Chưa ghi gì. Chạy lại với --apply để áp dụng.');
  }
} catch (error) {
  failed = true;
  console.error('Backfill thất bại:', error.message);
} finally {
  await conn.end();
}
process.exit(failed ? 1 : 0);
