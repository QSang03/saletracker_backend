#!/usr/bin/env node
/**
 * SEED bảng LEVEL LƯƠNG từ file Excel (vd `Level_Luong.xlsx` ở repo root).
 *
 * Cách dùng (cần server backend đang chạy — giống seed-customer-kpi-dev.mjs):
 *   node scripts/seed-salary-levels.mjs [BASE_URL] [ADMIN_USER] [ADMIN_PASS]
 *
 * Flag:
 *   --file=<đường-dẫn>   file Excel (mặc định ../Level_Luong.xlsx so với backend)
 *   --name=<tên>         tên đợt (mặc định "Cơ chế lương 2026")
 *   --from=YYYY-MM-DD    hiệu lực từ (mặc định 2026-01-01)
 *   --to=YYYY-MM-DD      hiệu lực đến (mặc định 2026-12-31)
 *   --replace            nếu tên đợt đã tồn tại → thay bảng mức của đợt đó
 *                        (không có flag này thì bỏ qua — chạy lại an toàn)
 *
 * Luồng: login admin → parse Excel (3 cột "Mức" / "Doanh số Tháng…" /
 * "Lương theo Doanh Số Tháng") → POST /salary-levels/sets kèm levels
 * (hoặc PUT /salary-levels/sets/:id/levels khi --replace).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import { guardOrExit, inspectTarget } from './dev-guard.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(scriptDir, '..');

// ---------- tham số ----------
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flags = {};
for (const a of process.argv.slice(2)) {
  if (!a.startsWith('--')) continue;
  const [k, ...rest] = a.slice(2).split('=');
  flags[k] = rest.length ? rest.join('=') : true;
}

const BASE = (positional[0] || process.env.BASE_URL || 'http://localhost:4000').replace(/\/$/, '');
const ADMIN_USER = positional[1] || process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = positional[2] || process.env.ADMIN_PASS || 'admin';

const FILE_PATH = flags.file
  ? path.resolve(flags.file)
  : path.resolve(backendRoot, '..', 'Level_Luong.xlsx');
const SET_NAME = flags.name || 'Cơ chế lương 2026';
const EFFECTIVE_FROM = flags.from || '2026-01-01';
const EFFECTIVE_TO = flags.to || '2026-12-31';
const REPLACE = !!flags.replace;

guardOrExit(
  inspectTarget({
    baseUrl: BASE,
    envFiles: [
      { label: 'backend .env', file: path.join(backendRoot, '.env'), keys: ['DB_NAME'] },
    ],
  }),
  { scriptName: 'seed-salary-levels.mjs' },
);

let adminToken = null;

function ok(msg) { console.log(`  ✓ ${msg}`); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function call(method, urlPath, { body } = {}) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

/** Chuẩn hoá header: bỏ dấu tiếng Việt (Đ→d, NFD + bỏ combining marks). */
function normHeader(v) {
  return String(v ?? '')
    .replace(/[Đđ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function cellText(value) {
  if (value == null) return '';
  if (value instanceof Date) return '';
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) {
      return value.richText.map((part) => part?.text ?? '').join('');
    }
    if ('result' in value) return cellText(value.result);
    if ('text' in value) return cellText(value.text);
    return '';
  }
  return String(value);
}

/** Ô số: number, "7.020.000.000", "1.234.567,89", "1,234,567.89"… */
function parseAmount(value) {
  if (value == null || value instanceof Date) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let text = null;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'object') {
    if (Array.isArray(value.richText)) text = value.richText.map((p) => p?.text ?? '').join('');
    else if ('result' in value) return parseAmount(value.result);
    else if ('text' in value) return parseAmount(value.text);
  }
  if (text == null) return null;
  const compact = text.replace(/\s|₫|đ/g, '');
  if (!compact) return null;
  if (/^-?\d+(\.\d+)?$/.test(compact)) return Number(compact);
  if (/^-?[\d.]+(,\d+)?$/.test(compact)) return Number(compact.replace(/\./g, '').replace(',', '.'));
  if (/^-?[\d,]+(\.\d+)?$/.test(compact)) return Number(compact.replace(/,/g, ''));
  return null;
}

/** Tìm header + đọc các mức — cùng luật với SalaryLevelsService.importWorkbook. */
function parseLevelsFromWorkbook(workbook) {
  const worksheet = workbook.worksheets[0];
  assert(worksheet, 'File Excel không có worksheet nào');

  let header = null;
  for (let rowNumber = 1; rowNumber <= Math.min(15, worksheet.rowCount); rowNumber++) {
    const texts = (worksheet.getRow(rowNumber).values || []).slice(1).map((v) => normHeader(cellText(v)));
    const indexOf = (predicate) => texts.findIndex((t) => t.length > 0 && predicate(t)) + 1;
    const levelCol = indexOf((t) => (t.includes('muc') || t.includes('mức')) && !t.includes('doanh') && !t.includes('luong'));
    const thresholdCol = indexOf((t) => t.includes('doanh so thang') && !t.includes('luong'));
    const salaryCol = indexOf((t) => t.includes('luong theo doanh so'));
    if (levelCol > 0 && thresholdCol > 0 && salaryCol > 0) {
      header = { rowNumber, levelCol, thresholdCol, salaryCol };
      break;
    }
  }
  assert(header, 'Không tìm thấy dòng header với 3 cột "Mức" / "Doanh số Tháng…" / "Lương theo Doanh Số…"');

  const levels = [];
  let blankStreak = 0;
  for (let rowNumber = header.rowNumber + 1; rowNumber <= worksheet.rowCount; rowNumber++) {
    const row = worksheet.getRow(rowNumber);
    const level = parseAmount(row.getCell(header.levelCol).value);
    if (level === null) {
      blankStreak += 1;
      if (blankStreak >= 3) break;
      continue;
    }
    blankStreak = 0;
    const threshold = parseAmount(row.getCell(header.thresholdCol).value);
    const salary = parseAmount(row.getCell(header.salaryCol).value);
    if (threshold === null || salary === null) continue;
    levels.push({
      level: Math.round(level),
      revenue_threshold: threshold,
      monthly_salary: salary,
    });
  }
  assert(levels.length > 0, 'File không có dòng level hợp lệ nào');
  return levels;
}

console.log(`\n== SEED BẢNG LEVEL LƯƠNG ==\n   Server: ${BASE}\n   File:   ${FILE_PATH}\n   Đợt:    ${SET_NAME} (${EFFECTIVE_FROM} → ${EFFECTIVE_TO})\n`);

// ============ 1. Đăng nhập admin ============
{
  const r = await call('POST', '/auth/login', { body: { username: ADMIN_USER, password: ADMIN_PASS } });
  adminToken = r.json?.access_token || r.json?.token || r.json?.accessToken;
  assert(adminToken, `Đăng nhập admin HTTP ${r.status} — kiểm tra user/pass hoặc truyền: node scripts/seed-salary-levels.mjs <BASE> <user> <pass>`);
  ok('Đăng nhập admin');
}

// ============ 2. Đọc file Excel ============
assert(existsSync(FILE_PATH), `Không tìm thấy file: ${FILE_PATH}`);
const requireBackend = createRequire(path.join(backendRoot, 'package.json'));
const ExcelJS = requireBackend('exceljs');
const workbook = new ExcelJS.Workbook();
await workbook.xlsx.load(readFileSync(FILE_PATH));
const levels = parseLevelsFromWorkbook(workbook);
ok(`Đọc được ${levels.length} mức từ file Excel`);
console.log(`   Mức đầu/cuối: ${levels[0].level} (${levels[0].revenue_threshold} → ${levels[0].monthly_salary}) / ${levels[levels.length - 1].level} (${levels[levels.length - 1].revenue_threshold} → ${levels[levels.length - 1].monthly_salary})`);

// ============ 3. Tạo đợt / thay bảng mức ============
const existing = await call('GET', '/salary-levels/sets');
const found = existing.json?.find?.((s) => s.name === SET_NAME) ?? (Array.isArray(existing.json?.data) ? existing.json.data.find((s) => s.name === SET_NAME) : null);

if (found && !REPLACE) {
  console.log(`\n⏭  Đợt "${SET_NAME}" đã tồn tại (id ${found.id}, ${found.levels?.length ?? '?'} mức) — bỏ qua. Dùng --replace để thay bảng mức.`);
} else if (found && REPLACE) {
  const r = await call('PUT', `/salary-levels/sets/${found.id}/levels`, { body: { levels } });
  assert(r.status === 200 || r.status === 201, `Thay bảng mức HTTP ${r.status}: ${r.text?.slice(0, 300)}`);
  ok(`Đã THAY ${levels.length} mức của đợt "${SET_NAME}" (id ${found.id})`);
} else {
  const r = await call('POST', '/salary-levels/sets', {
    body: {
      name: SET_NAME,
      effective_from: EFFECTIVE_FROM,
      effective_to: EFFECTIVE_TO,
      levels,
    },
  });
  assert(r.status === 200 || r.status === 201, `Tạo đợt HTTP ${r.status}: ${r.text?.slice(0, 300)}`);
  ok(`Đã tạo đợt "${SET_NAME}" (id ${r.json?.id}) với ${levels.length} mức`);
}

console.log('\n== XONG ==\n');
