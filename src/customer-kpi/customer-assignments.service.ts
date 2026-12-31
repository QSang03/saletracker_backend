import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import * as fs from 'fs';
import { User } from '../users/user.entity';
import { Customer, CustomerRole, CustomerStatus } from './customer.entity';
import { CustomerAssignment, CustomerTier } from './customer-assignment.entity';
import {
  CustomerImportSession,
  ImportSessionStatus,
} from './customer-import-session.entity';
import { CustomerImportBackup } from './customer-import-backup.entity';
import {
  CustomerImportChange,
  ImportChangeAction,
  ImportChangeDecision,
} from './customer-import-change.entity';
import {
  ExportAssignmentsQueryDto,
  ImportSessionQueryDto,
  ChangeDecisionDto,
} from './dto/import-session-query.dto';
import { decodeUploadedFileName } from '../common/utils/upload-file-name';
import {
  parseImportWorkbook,
  ParsedCustomerRow,
} from './customer-import-parser';
import { KpiDefinition } from './kpi-definition.entity';
import { CustomerZalo } from './customer-zalo.entity';
import { CustomerZaloScanResult } from './customer-zalo-scan-result.entity';
import { CustomerActivityDaily } from './customer-activity-daily.entity';
import { CustomerResponseDaily } from './customer-response-daily.entity';

/**
 * Quy tắc kiến trúc: KHÔNG tra DB Zalo khi import — zalo_account_id để trống,
 * job Python (customer_zalo_matcher_service) tự gắn trong vòng quét ≤ 5 phút.
 */
/** 6 slug phòng ban cố định của file Excel (Phụ lục A.4). */
const DEPARTMENT_SLUGS = [
  'may-in',
  'pc',
  'linh-kien',
  'laptop',
  'ptkh1',
  'ptkh2',
];

/**
 * Cột nhân viên theo đúng thứ tự của file mẫu — giữ TRÙNG thứ tự với bản
 * `DSKH KDS_CHÍNH PHỤ_KEY NON` để người quen file cũ không bị rối.
 */
const EMP_DEPT_COLUMNS: Array<{ slug: string; header: string }> = [
  { slug: 'may-in', header: 'S1-MÁY IN, MỰC IN' },
  { slug: 'pc', header: 'S1-PC, LCD' },
  { slug: 'linh-kien', header: 'S1-PTTT' },
  { slug: 'laptop', header: 'S1-LAPTOP' },
  { slug: 'ptkh1', header: 'S1-PTKH1' },
  { slug: 'ptkh2', header: 'S1-PTKH2' },
];

/** Cột phân loại KEY/NON — thứ tự KHÁC cột nhân viên, đúng như file gốc. */
const TIER_DEPT_COLUMNS: Array<{ slug: string; header: string }> = [
  { slug: 'laptop', header: 'LAPTOP' },
  { slug: 'linh-kien', header: 'LINH KIỆN' },
  { slug: 'may-in', header: 'MÁY IN' },
  { slug: 'pc', header: 'PC - SERVER' },
  { slug: 'ptkh1', header: 'PTKH1' },
  { slug: 'ptkh2', header: 'PTKH2' },
];

/**
 * Dòng tiêu chí sheet "TIÊU CHÍ" — parser chỉ cần ≥5 dòng để đối chiếu mẫu,
 * nội dung giữ đúng bản gốc (khách KEY/NON tự hiểu theo phòng phân loại).
 */
const CRITERIA_SHEET_LINES = [
  'Tiêu  Chí',
  '1/ Doanh số theo Key',
  '2/ Doanh số theo NON',
  '3/ Support Khách / Thăm hỏi',
  '4/ Liên lạc / phản hồi',
  '5/ Gợi ý thực hiện',
  'GHI CHÚ KHÁCH GỘP: merge ô STT nhiều dòng = 1 nhóm; dòng CHÍNH (MẸ) + các dòng PHỤ (CON); ô KEY/NON trống của CON kế thừa MẸ cùng phòng.',
];

/**
 * Header sheet "File Chi Tiết" của file mẫu — cột T04..T09/ĐIỂM/tổng ds
 * không do backend sinh (sheet BCBH ẩn của file gốc) nhưng vẫn giữ đúng bản
 * để file xuất ra có hình dạng y hệt bản người dùng đang quen.
 */
const FILE_CHI_TIET_HEADERS = [
  'STT',
  'MÃ ĐỐI TÁC SAP',
  'MÃ KH',
  ...EMP_DEPT_COLUMNS.map((c) => c.header),
  'LOẠI MÃ',
  ...TIER_DEPT_COLUMNS.map((c) => c.header),
  'hạn mức',
  'T04',
  'T05',
  'T06',
  'T07',
  'T08',
  'T09',
  'ĐIỂM',
  'tổng ds',
];

const isAdmin = (user: any) =>
  user?.isCustomerKpiAdmin === true ||
  (Array.isArray(user?.roles) &&
    user.roles.some(
      (r: any) => (typeof r === 'string' ? r : r?.name) === 'admin',
    ));

/**
 * Đọc một id lưu trong JSON (old_data/new_data) — JSON có thể mang số, chuỗi
 * hoặc null; trả về null nếu không phải id hợp lệ.
 */
const toId = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * Chuẩn hoá mã nhân viên để so khớp file ↔ DB: bỏ MỌI khoảng trắng (kể cả
 * tab/newline thừa ở cuối) và không phân biệt hoa thường.
 *
 * Lý do: dữ liệu users cũ có mã kiểu 'NKDS33\t' (tab cuối) — truy vấn
 * `employee_code IN ('NKDS33')` KHÔNG khớp (collation không bỏ tab), khiến
 * dòng Excel gắn sale đó bị bỏ qua khi áp dụng mà không báo lỗi rõ ràng.
 */
const normalizeEmployeeCode = (value: unknown): string =>
  String(value ?? '')
    .replace(/\s+/g, '')
    .toUpperCase();

/**
 * Nhóm API nạp danh sách khách hàng từ Excel: upload -> so khớp (diff) ->
 * người dùng chọn Giữ/Bỏ từng thay đổi -> apply (có rollback).
 *
 * Đầy đủ: đọc Excel (parser riêng), sinh diff, preview, đặt quyết định,
 * apply 1 transaction (backup từng thay đổi), rollback từ backup, sinh file mẫu.
 * Import chỉ dành cho admin (@Permission 'import') — apply/rollback/decide/cancel
 * kiểm tra thêm phiên sở hữu qua assertSessionOwner.
 */
@Injectable()
export class CustomerAssignmentsService {
  constructor(
    @InjectRepository(CustomerImportSession)
    private readonly sessionRepo: Repository<CustomerImportSession>,
    @InjectRepository(CustomerImportChange)
    private readonly changeRepo: Repository<CustomerImportChange>,
    @InjectRepository(Customer)
    private readonly customerRepo: Repository<Customer>,
    @InjectRepository(CustomerAssignment)
    private readonly assignmentRepo: Repository<CustomerAssignment>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(CustomerImportBackup)
    private readonly backupRepo: Repository<CustomerImportBackup>,
    @InjectRepository(KpiDefinition)
    private readonly definitionRepo: Repository<KpiDefinition>,
    @InjectRepository(CustomerActivityDaily)
    private readonly activityDailyRepo: Repository<CustomerActivityDaily>,
    @InjectRepository(CustomerResponseDaily)
    private readonly responseDailyRepo: Repository<CustomerResponseDaily>,
    @InjectRepository(CustomerZalo)
    private readonly customerZaloRepo: Repository<CustomerZalo>,
    @InjectRepository(CustomerZaloScanResult)
    private readonly zaloScanResultRepo: Repository<CustomerZaloScanResult>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  async getSessions(query: ImportSessionQueryDto, user: any) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;

    const qb = this.sessionRepo
      .createQueryBuilder('s')
      .leftJoin('s.uploaded_by', 'u')
      .addSelect(['u.id', 'u.fullName']);

    // Người không phải admin chỉ thấy session mình upload
    if (!isAdmin(user)) {
      qb.andWhere('s.uploaded_by = :userId', { userId: user.id });
    }
    if (query.status) {
      qb.andWhere('s.status = :status', { status: query.status });
    }
    if (query.saleId) {
      // Session không gắn sale trực tiếp — lọc qua các dòng thay đổi có đụng
      // tới sale đó (new_data cho create/update, old_data cho delete).
      qb.andWhere(
        `EXISTS (
           SELECT 1 FROM customer_import_changes ch
           WHERE ch.session_id = s.id
             AND (
               CAST(JSON_UNQUOTE(JSON_EXTRACT(ch.new_data, '$.sale_id')) AS UNSIGNED) = :saleId
               OR CAST(JSON_UNQUOTE(JSON_EXTRACT(ch.old_data, '$.sale_id')) AS UNSIGNED) = :saleId
             )
         )`,
        { saleId: query.saleId },
      );
    }

    qb.orderBy('s.created_at', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [sessions, total] = await qb.getManyAndCount();
    return { data: sessions, total, page, pageSize };
  }

  async getPreview(
    sessionId: number,
    query: { action?: string; page?: number; pageSize?: number },
  ) {
    const session = await this.sessionRepo
      .createQueryBuilder('s')
      .leftJoin('s.uploaded_by', 'u')
      // Chỉ lấy vài cột của người upload — không bê nguyên bản ghi users ra API
      .addSelect(['u.id', 'u.fullName'])
      .where('s.id = :id', { id: sessionId })
      .getOne();
    if (!session) throw new NotFoundException('Không tìm thấy session import');

    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? query.pageSize : 50;

    const qb = this.changeRepo
      .createQueryBuilder('ch')
      .where('ch.session_id = :sessionId', { sessionId })
      .orderBy('ch.row_num', 'ASC');

    if (query.action && this.isValidAction(query.action)) {
      qb.andWhere('ch.action = :action', { action: query.action });
    }

    qb.skip((page - 1) * pageSize).take(pageSize);
    const [changes, total] = await qb.getManyAndCount();

    return {
      session,
      summary: {
        create: session.create_count,
        update: session.update_count,
        delete: session.delete_count,
        unchanged: session.unchanged_count,
      },
      data: await this.decorateChanges(changes),
      total,
      page,
      pageSize,
    };
  }

  /**
   * Bổ sung "nhãn" cho các dòng thay đổi trước khi trả về cho FE.
   *
   * DB chỉ lưu sale_id (và decided_by) nên API trả về id trần — màn hình so
   * khớp không hiển thị được "ai" là nhân viên nào. Ở đây tra tên theo lô
   * (2 câu query cho cả trang, không N+1) rồi gắn vào:
   * - sale_name / sale_employee_code: sale của dòng (ưu tiên dữ liệu MỚI)
   * - old_sale_name / new_sale_name: tên sale TRƯỚC và SAU để vẽ mũi tên đổi
   * - decided_by_name: người đã quyết định dòng này
   * - customer_name: tên khách (tra theo cặp mã|SAP)
   *
   * Giá trị gốc trong DB KHÔNG bị đụng tới — chỉ mở rộng khi trả về.
   */
  private async decorateChanges(changes: CustomerImportChange[]) {
    if (!changes.length) return [];

    // Gom id cần tra: sale (cũ + mới) và người quyết định
    const userIds = new Set<number>();
    for (const ch of changes) {
      for (const id of [
        toId(ch.old_data?.sale_id),
        toId(ch.new_data?.sale_id),
        toId(ch.decided_by),
      ]) {
        if (id) userIds.add(id);
      }
    }

    const users = userIds.size
      ? await this.userRepo.find({
          where: { id: In([...userIds]) },
          select: ['id', 'fullName', 'employeeCode'],
        })
      : [];
    const userMap = new Map(users.map((u) => [u.id, u]));

    // Tên khách tra theo cặp (mã|SAP) — dòng "create" của khách mới chưa có
    // trong DB thì để trống (null), không phải lỗi.
    const customerKeys = [
      ...new Set(
        changes.map((ch) => `${ch.customer_code}|${ch.sap_code ?? ''}`),
      ),
    ];
    const customers = customerKeys.length
      ? await this.customerRepo.find({
          where: customerKeys.map((key) => {
            const [customer_code, sap_code] = key.split('|');
            return { customer_code, sap_code };
          }),
          select: ['id', 'customer_code', 'sap_code', 'customer_name'],
        })
      : [];
    const customerNameMap = new Map(
      customers.map((c) => [
        `${c.customer_code}|${c.sap_code}`,
        c.customer_name,
      ]),
    );

    return changes.map((ch) => {
      const oldSaleId = toId(ch.old_data?.sale_id);
      const newSaleId = toId(ch.new_data?.sale_id);
      const oldSale = oldSaleId ? userMap.get(oldSaleId) : undefined;
      const newSale = newSaleId ? userMap.get(newSaleId) : undefined;
      // Sale "hiện tại" của dòng: ưu tiên dữ liệu MỚI (sau khi áp dụng).
      // Tên PHẢI khớp đúng id — nhân viên đã bị xoá khỏi bảng users thì id còn
      // trong JSON nhưng không còn tên → trả null, KHÔNG lấy nhầm tên sale cũ.
      const currentSaleId = newSaleId ?? oldSaleId ?? null;
      const currentSale = currentSaleId
        ? userMap.get(currentSaleId)
        : undefined;
      const deciderId = toId(ch.decided_by);
      const decider = deciderId ? userMap.get(deciderId) : undefined;

      return {
        ...ch,
        // old_data/new_data giữ nguyên mọi trường cũ, chỉ thêm nhãn sale
        old_data: ch.old_data
          ? {
              ...ch.old_data,
              sale_name: oldSale?.fullName ?? null,
              sale_employee_code: oldSale?.employeeCode ?? null,
            }
          : null,
        new_data: ch.new_data
          ? {
              ...ch.new_data,
              sale_name: newSale?.fullName ?? null,
              sale_employee_code: newSale?.employeeCode ?? null,
            }
          : null,
        customer_name:
          customerNameMap.get(`${ch.customer_code}|${ch.sap_code ?? ''}`) ??
          null,
        sale_id: currentSaleId,
        sale_name: currentSale?.fullName ?? null,
        sale_employee_code: currentSale?.employeeCode ?? null,
        old_sale_id: oldSaleId,
        old_sale_name: oldSale?.fullName ?? null,
        new_sale_id: newSaleId,
        new_sale_name: newSale?.fullName ?? null,
        decided_by_name: decider?.fullName ?? null,
        // Nhóm khách gộp — expose ở top-level để FE không phải đọc sâu trong
        // new_data.customer (khách mới tạo) hoặc new_data (customer-level).
        tier_inherited: ch.new_data?.tier_inherited === true,
        group_key: ch.new_data?.group_key ?? null,
        parent_customer_code:
          ch.new_data?.parent_customer_code ??
          ch.new_data?.customer?.parent_customer_code ??
          null,
      };
    });
  }

  async setChangeDecision(
    sessionId: number,
    changeId: number,
    dto: ChangeDecisionDto,
    user: any,
  ) {
    const session = await this.sessionRepo.findOne({
      where: { id: sessionId },
      relations: { uploaded_by: true },
    });
    if (!session) throw new NotFoundException('Không tìm thấy session import');
    this.assertSessionOwner(session, user);
    if (session.status !== 'pending_review') {
      throw new BadRequestException(
        'Session đã xử lý xong, không đổi được quyết định',
      );
    }

    const change = await this.changeRepo.findOne({
      // dùng cột scalar — where qua relation trên entity có cột kép gây lỗi lạ
      where: { id: changeId, session_id: sessionId },
    });
    if (!change) {
      throw new NotFoundException('Không tìm thấy thay đổi trong session này');
    }

    change.decision = dto.decision as ImportChangeDecision;
    change.decided_by = user.id;
    change.decided_at = new Date();
    await this.changeRepo.save(change);
    // Trả kèm nhãn sale/tên người quyết định — FE cập nhật dòng ngay trong
    // bảng so khớp mà không cần gọi lại preview.
    return (await this.decorateChanges([change]))[0];
  }

  /**
   * Chỉ người tạo phiên (hoặc admin) được apply / rollback / đổi quyết định /
   * huỷ — list session đã lọc theo người dùng, nhưng thao tác theo id thì
   * không được phép lách qua phiên của người khác.
   */
  private assertSessionOwner(session: CustomerImportSession, user: any) {
    if (isAdmin(user)) return;
    const ownerId = (session.uploaded_by as any)?.id ?? null;
    if (ownerId !== user?.id) {
      throw new ForbiddenException(
        'Chỉ người tạo phiên import (hoặc admin) mới được thao tác trên phiên này',
      );
    }
  }

  private isValidAction(value: string): value is ImportChangeAction {
    return ['create', 'update', 'delete', 'unchanged'].includes(value);
  }

  /**
   * Nạp file Excel: đọc → chuẩn hoá → so khớp với dữ liệu hiện có → lưu session
   * + danh sách thay đổi ĐỀ XUẤT (chưa ghi gì vào dữ liệu thật).
   * Phiên bản này chỉ tạo session; apply/rollback là các API riêng (Mục 2, cv 4).
   */
  async createImport(file: any, user: any) {
    if (!file) throw new BadRequestException('Thiếu file Excel');
    // Multer đọc header filename dạng latin1 — tên tiếng Việt bị vỡ dấu
    // (mojibake) nếu không chuyển ngược về UTF-8 trước khi lưu session.
    const originalName = decodeUploadedFileName(
      String(file.originalname || 'import.xlsx'),
    );
    if (!originalName.toLowerCase().endsWith('.xlsx')) {
      throw new BadRequestException('Chỉ nhận file .xlsx');
    }

    const buffer: Buffer = file.buffer ?? fs.readFileSync(file.path);
    // Sheet "TIÊU CHÍ" trong file chỉ BẮT BUỘC khi hệ thống chưa có tiêu chí
    // nào trong DB — đã có tiêu chí thì file nạp chỉ cần sheet "File Chi Tiết".
    const criteriaCount = await this.definitionRepo.count({
      where: { team_group: 'kinh-doanh' },
    });
    // Lỗi đọc/định dạng file (thiếu sheet, thiếu cột, file hỏng...) là lỗi dữ
    // liệu người dùng nạp lên → phải trả 400 kèm thông báo đọc được. Trước đây
    // parseImportWorkbook throw Error thường nên Nest trả 500.
    const parsed = await parseImportWorkbook(buffer, {
      requireCriteria: criteriaCount === 0,
    }).catch((e: any) => {
      throw new BadRequestException(
        `File Excel không hợp lệ: ${e?.message || 'không đọc được file'}`,
      );
    });

    // 1) Mã nhân viên trong file -> users.id (không tự tạo user).
    // So khớp trên mã ĐÃ CHUẨN HOÁ (bỏ khoảng trắng thừa, không phân biệt
    // hoa thường) — dữ liệu cũ có mã kiểu 'NKDS33\t' sẽ không khớp
    // 'NKDS33' của file nếu so thẳng, khiến dòng bị bỏ qua khi áp dụng.
    const empCodes = [
      ...new Set(
        parsed.customers.flatMap((c) =>
          c.assignments.map((a) => normalizeEmployeeCode(a.employee_code)),
        ),
      ),
    ];
    const users = empCodes.length
      ? await this.userRepo
          .createQueryBuilder('u')
          .select(['u.id', 'u.employeeCode', 'u.status'])
          .where(
            "REPLACE(REPLACE(REPLACE(UPPER(TRIM(u.employee_code)), ' ', ''), '\\t', ''), '\\n', '') IN (:...codes)",
            { codes: empCodes },
          )
          .orderBy('u.id', 'ASC')
          .getMany()
      : [];
    // Gán id theo mã chuẩn hoá — ưu tiên user đang hoạt động, rồi id nhỏ trước
    const userIdByEmp = new Map<string, number>();
    const activeFirst = [...users].sort(
      (a, b) =>
        Number(b.status === 'active') - Number(a.status === 'active') ||
        a.id - b.id,
    );
    for (const u of activeFirst) {
      const key = normalizeEmployeeCode(u.employeeCode);
      if (!key || userIdByEmp.has(key)) continue;
      userIdByEmp.set(key, u.id);
    }

    // 2) (đã bỏ) tra tài khoản Zalo của sale — chuyển sang job Python

    // 3) Trạng thái hiện tại trong DB
    const dbCustomers = await this.customerRepo.find();
    const dbCustomerByKey = new Map(
      dbCustomers.map((c) => [`${c.customer_code}|${c.sap_code}`, c]),
    );
    const dbCustomerById = new Map(dbCustomers.map((c) => [c.id, c]));
    const dbAssignments = await this.assignmentRepo.find();
    const assignmentsByCustomer = new Map<number, CustomerAssignment[]>();
    for (const a of dbAssignments) {
      const list = assignmentsByCustomer.get(a.customer_id) || [];
      list.push(a);
      assignmentsByCustomer.set(a.customer_id, list);
    }

    // 4) Sinh danh sách thay đổi đề xuất
    interface ChangeDraft {
      row_num: number;
      customer_code: string;
      sap_code: string;
      department_slug: string | null;
      action: ImportChangeAction;
      old_data: any;
      new_data: any;
      error: string | null;
    }
    const drafts: ChangeDraft[] = [];
    const rowErrors: Array<{ row_num: number; errors: string[] }> = [];
    const warnings: string[] = [];
    const summary = {
      rowsParsed: parsed.rowCount,
      customersParsed: parsed.customers.length,
      duplicatePairs: parsed.duplicatePairs,
      // Nhóm khách gộp đọc từ ô STT merge + số ô KEY/NON CON được kế thừa MẸ.
      groupsParsed: parsed.groups.length,
      inheritedTierCells: parsed.inheritedTierCells,
      create: 0,
      update: 0,
      delete: 0,
      unchanged: 0,
      errorRows: 0,
    };

    const changeErrorFor = (
      p: ParsedCustomerRow,
      saleId?: number,
      rowExtraErrors: string[] = [],
    ): string | null => {
      const parts = [...p.errors, ...rowExtraErrors];
      if (!saleId && !rowExtraErrors.length)
        parts.push(
          'Không tìm thấy nhân viên trong hệ thống theo mã trong file',
        );
      if (!parts.length) return null;
      return parts.join('; ').slice(0, 255);
    };

    for (const p of parsed.customers) {
      const key = `${p.customer_code}|${p.sap_code}`;
      const dbCustomer = dbCustomerByKey.get(key);
      const parsedDeptSlugs = new Set(
        p.assignments.map((a) => a.department_slug),
      );
      // Lỗi "không tìm thấy nhân viên" chỉ lộ ra ở bước tra users — dò trước
      // để áp cho MỌI change của dòng này, và để cả bước 2 (danh sách lỗi)
      // lẫn bước 3 (dòng bị bỏ qua) đều hiện được dòng lỗi cụ thể.
      const rowExtraErrors: string[] = [];
      const saleIdByAssignment = new Map<string, number | null>();
      for (const a of p.assignments) {
        const saleId =
          userIdByEmp.get(normalizeEmployeeCode(a.employee_code)) ?? null;
        saleIdByAssignment.set(
          `${a.department_slug}|${a.employee_code}`,
          saleId,
        );
        if (!saleId) {
          rowExtraErrors.push(
            `Phòng ${a.department_slug}: không tìm thấy nhân viên "${a.employee_code}" trong hệ thống`,
          );
        }
      }
      for (const w of p.warnings) warnings.push(w);

      // 4a. Quan hệ nhóm khách gộp (MẸ/CON) — tính TRƯỚC khối thông tin khách
      // để gộp chung vào customer-level UPDATE.
      //
      // parentKey:
      //   string  -> CON trỏ về (mã, SAP) của MẸ
      //   null    -> MẸ hoặc khách đứng riêng: bỏ liên kết cũ nếu có
      //   undefined -> nhóm có STT nhưng thiếu dòng MẸ: KHÔNG đụng liên kết cũ
      let parentKey: string | null | undefined;
      if (p.group_role === 'CON' && p.group_main_code) {
        parentKey = `${p.group_main_code}|${p.group_main_sap ?? ''}`;
      } else if (p.group_role === 'ME') {
        parentKey = null;
      } else if (p.group_key != null) {
        parentKey = undefined;
      } else {
        parentKey = null;
      }
      // Nhóm trỏ về chính khách (dữ liệu bẩn) → bỏ qua, không tự trỏ.
      if (
        typeof parentKey === 'string' &&
        parentKey === `${p.customer_code}|${p.sap_code}`
      ) {
        warnings.push(
          `Dòng ${p.row_num}: nhóm STT trỏ về chính khách — bỏ qua liên kết MẸ`,
        );
        parentKey = undefined;
      }
      const dbParent =
        dbCustomer?.parent_customer_id != null
          ? (dbCustomerById.get(dbCustomer.parent_customer_id) ?? null)
          : null;
      const dbParentKey = dbParent
        ? `${dbParent.customer_code}|${dbParent.sap_code}`
        : null;
      const parentCustomer =
        typeof parentKey === 'string'
          ? dbCustomerByKey.get(parentKey) ?? null
          : null;

      // 4b. Thông tin khách đổi (hoặc khách đã xoá được kích hoạt lại).
      // File không có cột tên khách — không so sánh customer_name.
      if (dbCustomer) {
        const oldFields: any = {};
        const newFields: any = {};
        if (dbCustomer.status === CustomerStatus.DELETED) {
          oldFields.status = dbCustomer.status;
          newFields.status = CustomerStatus.ACTIVE;
        }
        if (p.customer_role && p.customer_role !== dbCustomer.customer_role) {
          oldFields.customer_role = dbCustomer.customer_role;
          newFields.customer_role = p.customer_role;
        } else if (
          p.customer_role == null &&
          dbCustomer.customer_role == null
        ) {
          // File không nói LOẠI MÃ (cột vắng/ô trống) và DB cũng chưa có role
          // → đề xuất gán mặc định CHÍNH. Có role cũ thì GIỮ NGUYÊN (không đụng).
          oldFields.customer_role = dbCustomer.customer_role;
          newFields.customer_role = CustomerRole.CHINH;
        }
        if (
          p.credit_days != null &&
          Number(dbCustomer.credit_days) !== p.credit_days
        ) {
          oldFields.credit_days = dbCustomer.credit_days;
          newFields.credit_days = p.credit_days;
        }
        // Liên kết nhóm: chỉ ghi khi có thay đổi thật. Với CON, new_data lưu
        // (mã, SAP) của MẸ thay vì id — apply resolve sau khi mọi khách (kể cả
        // MẸ mới tạo trong cùng session) đã tồn tại.
        if (parentKey !== undefined) {
          if (parentKey == null) {
            if (dbCustomer.parent_customer_id != null) {
              oldFields.parent_customer_id = dbCustomer.parent_customer_id;
              oldFields.parent_customer_code = dbParent?.customer_code ?? null;
              newFields.parent_customer_id = null;
              newFields.parent_customer_code = null;
              newFields.parent_sap_code = null;
              newFields.group_key = p.group_key;
            }
          } else if (dbParentKey !== parentKey) {
            oldFields.parent_customer_id = dbCustomer.parent_customer_id;
            oldFields.parent_customer_code = dbParent?.customer_code ?? null;
            newFields.parent_customer_id = parentCustomer?.id ?? null;
            newFields.parent_customer_code = p.group_main_code;
            newFields.parent_sap_code = p.group_main_sap ?? '';
            newFields.group_key = p.group_key;
          }
        }
        if (Object.keys(newFields).length) {
          drafts.push({
            row_num: p.row_num,
            customer_code: p.customer_code,
            sap_code: p.sap_code,
            department_slug: null,
            action: ImportChangeAction.UPDATE,
            old_data: oldFields,
            new_data: newFields,
            error:
              [...p.errors, ...rowExtraErrors].join('; ').slice(0, 255) || null,
          });
        }
      }

      // 4b. Phân công: tạo mới / cập nhật (đổi sale, đổi tier)
      for (const a of p.assignments) {
        const saleId =
          saleIdByAssignment.get(`${a.department_slug}|${a.employee_code}`) ??
          null;
        const existing = dbCustomer
          ? (assignmentsByCustomer.get(dbCustomer.id) || []).find(
              (x) => x.department_slug === a.department_slug,
            )
          : undefined;
        const newRow = {
          sale_id: saleId,
          customer_tier: a.tier,
          zalo_account_id: null, // job Python tự gắn ≤ 5 phút sau khi apply
          // Chỉ để preview hiển thị "Kế thừa từ MẸ"; apply chỉ đọc
          // customer_tier như cũ.
          tier_inherited: a.tier_inherited,
          group_key: p.group_key,
        };
        const error = changeErrorFor(p, saleId ?? undefined, rowExtraErrors);

        if (!existing) {
          drafts.push({
            row_num: p.row_num,
            customer_code: p.customer_code,
            sap_code: p.sap_code,
            department_slug: a.department_slug,
            action: ImportChangeAction.CREATE,
            old_data: null,
            new_data: {
              ...newRow,
              customer: dbCustomer
                ? { id: dbCustomer.id, status: CustomerStatus.ACTIVE }
                : {
                    customer_code: p.customer_code,
                    sap_code: p.sap_code,
                    // File thiếu LOẠI MÃ / để trống → khách mới mặc định là CHÍNH
                    customer_role: p.customer_role ?? CustomerRole.CHINH,
                    credit_days: p.credit_days,
                    // CON mới: apply resolve mã MẸ sau khi tạo xong mọi khách.
                    parent_customer_code:
                      typeof parentKey === 'string'
                        ? p.group_main_code
                        : null,
                    parent_sap_code:
                      typeof parentKey === 'string'
                        ? (p.group_main_sap ?? '')
                        : null,
                    group_key: p.group_key,
                  },
            },
            error,
          });
        } else if (
          existing.sale_id !== newRow.sale_id ||
          existing.customer_tier !== newRow.customer_tier
        ) {
          drafts.push({
            row_num: p.row_num,
            customer_code: p.customer_code,
            sap_code: p.sap_code,
            department_slug: a.department_slug,
            action: ImportChangeAction.UPDATE,
            old_data: {
              sale_id: existing.sale_id,
              customer_tier: existing.customer_tier,
              zalo_account_id: existing.zalo_account_id,
            },
            new_data: newRow,
            error,
          });
        } else {
          summary.unchanged++;
          // Dòng "không đổi" vẫn được lưu để màn hình so khớp đế đủ 4 trạng thái
          // (create/update/delete/unchanged) — apply bỏ qua, không phải thay đổi.
          drafts.push({
            row_num: p.row_num,
            customer_code: p.customer_code,
            sap_code: p.sap_code,
            department_slug: a.department_slug,
            action: ImportChangeAction.UNCHANGED,
            old_data: {
              sale_id: existing.sale_id,
              customer_tier: existing.customer_tier,
              zalo_account_id: existing.zalo_account_id,
            },
            new_data: null,
            error: null,
          });
        }
      }

      // Gom lỗi của dòng (lỗi parse + lỗi không tìm thấy nhân viên) — báo lên
      // API ngay khi upload để người dùng thấy ngay dòng nào bị bỏ qua.
      const allRowErrors = [...p.errors, ...rowExtraErrors];
      if (allRowErrors.length) {
        summary.errorRows++;
        rowErrors.push({ row_num: p.row_num, errors: allRowErrors });
      }

      // 4c. Phòng có phân công trong DB nhưng trống trong file → xoá dòng phân công
      if (dbCustomer) {
        const invalidDepts = new Set(p.invalid_depts ?? []);
        for (const existing of assignmentsByCustomer.get(dbCustomer.id) || []) {
          if (
            parsedDeptSlugs.has(existing.department_slug) ||
            !DEPARTMENT_SLUGS.includes(existing.department_slug)
          ) {
            continue;
          }
          // Phòng có ô phân loại sai trong file: KHÔNG kết luận là "bị bỏ" rồi
          // xoá — phân công đang có được giữ nguyên, chỉ cảnh báo để sửa file.
          if (invalidDepts.has(existing.department_slug)) {
            warnings.push(
              `Dòng ${p.row_num}: phòng ${existing.department_slug} có phân loại KEY/NON sai trong file nên giữ nguyên phân công hiện có (không xoá)`,
            );
            continue;
          }
          drafts.push({
            row_num: 0,
            customer_code: p.customer_code,
            sap_code: p.sap_code,
            department_slug: existing.department_slug,
            action: ImportChangeAction.DELETE,
            old_data: {
              sale_id: existing.sale_id,
              customer_tier: existing.customer_tier,
              zalo_account_id: existing.zalo_account_id,
            },
            new_data: null,
            error: null,
          });
        }
      }
    }

    // 4d. Khách đang hoạt động trong DB nhưng vắng mặt trong file → xoá toàn bộ
    const parsedKeys = new Set(
      parsed.customers.map((p) => `${p.customer_code}|${p.sap_code}`),
    );
    for (const dbCustomer of dbCustomers) {
      if (dbCustomer.status === CustomerStatus.DELETED) continue;
      if (parsedKeys.has(`${dbCustomer.customer_code}|${dbCustomer.sap_code}`))
        continue;
      for (const a of assignmentsByCustomer.get(dbCustomer.id) || []) {
        drafts.push({
          row_num: 0,
          customer_code: dbCustomer.customer_code,
          sap_code: dbCustomer.sap_code,
          department_slug: a.department_slug,
          action: ImportChangeAction.DELETE,
          old_data: {
            sale_id: a.sale_id,
            customer_tier: a.customer_tier,
            zalo_account_id: a.zalo_account_id,
          },
          new_data: null,
          // Khách chỉ vắng mặt trong file (không có dòng bẩn) — đây là thay đổi
          // hợp lệ, apply phải ghi được. Trước đây gắn cờ error nên bị bỏ qua âm thầm.
          error: null,
        });
      }
    }

    for (const d of drafts) {
      if (d.action === ImportChangeAction.CREATE) summary.create++;
      else if (d.action === ImportChangeAction.UPDATE) summary.update++;
      else if (d.action === ImportChangeAction.DELETE) summary.delete++;
    }

    // 5) Lưu session + changes (một transaction; change chèn theo lô 500)
    const session = await this.dataSource.transaction(async (em) => {
      const saved = await em.save(
        em.create(CustomerImportSession, {
          file_name: originalName,
          uploaded_by: { id: user.id } as any,
          status: 'pending_review' as any,
          create_count: summary.create,
          update_count: summary.update,
          delete_count: summary.delete,
          unchanged_count: summary.unchanged,
        }),
      );
      for (let i = 0; i < drafts.length; i += 500) {
        const chunk = drafts.slice(i, i + 500).map((d) =>
          em.create(CustomerImportChange, {
            ...d,
            session_id: saved.id,
            decision: ImportChangeDecision.PENDING,
          }),
        );
        await em.save(chunk);
      }
      return saved;
    });

    return {
      sessionId: session.id,
      status: session.status,
      summary,
      criteria: parsed.criteria,
      // Tóm tắt nhóm gộp để FE (bước preview) hiển thị MẸ/CON + cảnh báo.
      groups: parsed.groups,
      errors: rowErrors.slice(0, 50),
      warnings: warnings.slice(0, 50),
    };
  }

  /**
   * Gỡ các bảng con tham chiếu một dòng phân công.
   *
   * FK của chúng không có ON DELETE CASCADE nên Postgres chặn DELETE dòng phân
   * công khi còn dữ liệu tham chiếu:
   * - customer_activity_daily / customer_response_daily: rollup KPI theo quan hệ
   *   sale-khách. Quan hệ đã chết thì số liệu vô nghĩa, và rollup Python tự
   *   sinh lại cho phân công còn sống.
   * - customer_zalo: liên kết liên hệ Zalo. KHÔNG chuyển sang phân công mới —
   *   cron Python tự khớp lại và tạo bản ghi mới cho phân công còn tồn tại.
   * - customer_zalo_scan_results: cache trạng thái lần quét gần nhất.
   */
  private async detachAssignmentChildren(
    em: EntityManager,
    assignmentId: number,
  ) {
    await em.delete(CustomerActivityDaily, { assignment_id: assignmentId });
    await em.delete(CustomerResponseDaily, { assignment_id: assignmentId });
    await em.delete(CustomerZalo, { assignment_id: assignmentId });
    await em.delete(CustomerZaloScanResult, { assignment_id: assignmentId });
  }

  /**
   * Ghi các thay đổi đã chọn vào dữ liệu thật (Mục 2, cv 4).
   * - decision 'pending' = theo đề xuất hệ thống (áp dụng); 'skip' = bỏ qua.
   * - Change có `error` (dòng dữ liệu bẩn) bị bỏ qua cho đến khi sửa file nạp lại.
   * - CREATE/UPDATE/DELETE đều ghi backup trước khi đụng dữ liệu → rollback được.
   * - DELETE: xoá cứng dòng phân công (backup giữ nguyên trạng thái để khôi phục
   *   cả id); nếu khách không còn phân công nào → đặt customers.status='deleted'.
   *   Bảng con tham chiếu dòng phân công được gỡ trước (xem
   *   detachAssignmentChildren) vì FK không có ON DELETE CASCADE. Phân công bị
   *   bảng khác giữ lại thì KHÔNG xoá cứng được: giữ nguyên dòng, vẫn loại khỏi
   *   danh sách hiện hành, ẩn khách nếu hết phân công, và báo lại qua conflicts
   *   (không bỏ qua im lặng).
   */
  async applySession(sessionId: number, user: any) {
    const session = await this.sessionRepo.findOne({
      where: { id: sessionId },
      relations: { uploaded_by: true },
    });
    if (!session) throw new NotFoundException('Không tìm thấy session import');
    this.assertSessionOwner(session, user);
    if (session.status !== 'pending_review') {
      throw new BadRequestException(
        'Session đã xử lý xong, không apply lại được',
      );
    }

    const changes = await this.changeRepo.find({
      where: [
        { session_id: sessionId, decision: ImportChangeDecision.PENDING },
        { session_id: sessionId, decision: ImportChangeDecision.APPLY },
      ],
      order: { id: 'ASC' },
    });

    const conflicts: Array<{ changeId: number; reason: string }> = [];
    // Dòng bị BỎ QUA do lỗi — trả về chi tiết (mã KH, phòng, lý do) để màn
    // hình bước 3 liệt kê được, thay vì chỉ báo một con số.
    const skipped: Array<{ changeId: number; reason: string }> = [];
    let applied = 0;
    let skippedErrors = 0;

    await this.dataSource.transaction(async (em) => {
      // Đưa khách + phân công hiện có vào bộ nhớ đệm, cập nhật dần trong lượt apply
      const customers = new Map(
        (await em.find(Customer)).map((c) => [c.id, c]),
      );
      const customerByKey = new Map(
        [...customers.values()].map((c) => [
          `${c.customer_code}|${c.sap_code}`,
          c,
        ]),
      );
      const assignmentsByCustomer = new Map<number, CustomerAssignment[]>();
      for (const a of await em.find(CustomerAssignment)) {
        const list = assignmentsByCustomer.get(a.customer_id) || [];
        list.push(a);
        assignmentsByCustomer.set(a.customer_id, list);
      }

      // Liên kết MẸ/CON phải chờ tất cả khách trong session được tạo/sửa xong:
      // dòng CON có thể đứng trước dòng MẸ trong file. Map theo customerId —
      // một khách chỉ có một parent hiện hành, change sau thắng.
      const pendingParentLinks = new Map<
        number,
        { parentCode: string | null; parentSap: string; changeId: number }
      >();

      for (const change of changes) {
        if (change.action === ImportChangeAction.UNCHANGED) {
          continue; // dòng "không đổi" — hiển thị cho người duyệt, không ghi
        }
        if (change.error) {
          skippedErrors++;
          skipped.push({ changeId: change.id, reason: change.error });
          continue;
        }

        try {
          if (change.action === ImportChangeAction.CREATE) {
            const nd = change.new_data || {};
            // Tìm/tạo khách — có thể đã tồn tại nhờ change trước trong cùng lượt
            let customer = customerByKey.get(
              `${change.customer_code}|${change.sap_code}`,
            );
            let customerCreated = false;
            if (!customer) {
              customer = await em.save(
                em.create(Customer, {
                  customer_code: change.customer_code,
                  sap_code: change.sap_code,
                  // Tạo khách mới không nói role → mặc định CHÍNH (khớp bước
                  // so khớp đã đề xuất; chặn case nạp lại session cũ thiếu case)
                  customer_role:
                    nd.customer?.customer_role ?? CustomerRole.CHINH,
                  credit_days: nd.customer?.credit_days ?? null,
                  status: CustomerStatus.ACTIVE,
                }),
              );
              customers.set(customer.id, customer);
              customerByKey.set(
                `${customer.customer_code}|${customer.sap_code}`,
                customer,
              );
              customerCreated = true;
            } else if (customer.status === CustomerStatus.DELETED) {
              customer.status = CustomerStatus.ACTIVE;
              await em.save(customer);
            }

            // Khách mới tạo trong session có thể là CON — chờ sau vòng lặp mới
            // resolve MẸ (MẸ có thể nằm ở dòng sau). Khách đã tồn tại thì
            // customer-level UPDATE (4a) đã mang parent, không xử lý ở đây.
            if (customerCreated && nd.customer?.parent_customer_code) {
              pendingParentLinks.set(customer.id, {
                parentCode: nd.customer.parent_customer_code,
                parentSap: String(nd.customer.parent_sap_code ?? ''),
                changeId: change.id,
              });
            }

            const duplicated = (
              assignmentsByCustomer.get(customer.id) || []
            ).some((x) => x.department_slug === change.department_slug);
            if (duplicated || !nd.sale_id) {
              conflicts.push({
                changeId: change.id,
                reason: duplicated
                  ? 'phân công đã tồn tại'
                  : 'thiếu nhân viên hợp lệ trong file',
              });
              continue;
            }

            const assignment = await em.save(
              em.create(CustomerAssignment, {
                customer_id: customer.id,
                sale_id: nd.sale_id,
                zalo_account_id: nd.zalo_account_id ?? null,
                // create/update change luôn có department_slug (customer-level
                // change đã tách riêng với department_slug = null)
                department_slug: change.department_slug as string,
                customer_tier: nd.customer_tier,
              }),
            );
            const list = assignmentsByCustomer.get(customer.id) || [];
            list.push(assignment);
            assignmentsByCustomer.set(customer.id, list);
            await em.save(
              em.create(CustomerImportBackup, {
                session_id: sessionId,
                assignment_id: assignment.id,
                original_data: {
                  action: 'CREATE',
                  customer_created: customerCreated,
                  customer_id: customer.id,
                },
                action_type: 'CREATE',
                user_id: user?.id ?? null,
              }),
            );
            applied++;
          } else if (change.action === ImportChangeAction.UPDATE) {
            if (change.department_slug === null) {
              // Cập nhật thông tin khách (kích hoạt lại / đổi Chính-Phụ / hạn mức)
              const customer = customers.get(
                this.customerIdFromChange(change, customerByKey),
              );
              if (!customer) {
                conflicts.push({
                  changeId: change.id,
                  reason: 'không tìm thấy khách',
                });
                continue;
              }
              await em.save(
                em.create(CustomerImportBackup, {
                  session_id: sessionId,
                  assignment_id: 0,
                  original_data: {
                    action: 'UPDATE_CUSTOMER',
                    customer: {
                      id: customer.id,
                      status: customer.status,
                      customer_role: customer.customer_role,
                      credit_days: customer.credit_days,
                      // Backup để rollback trả đúng nhóm MẸ/CON cũ.
                      parent_customer_id: customer.parent_customer_id,
                    },
                  },
                  action_type: 'UPDATE',
                  user_id: user?.id ?? null,
                }),
              );
              const nd = change.new_data || {};
              if (nd.status) customer.status = nd.status;
              if (nd.customer_role) customer.customer_role = nd.customer_role;
              if (nd.credit_days != null) customer.credit_days = nd.credit_days;
              // Parent lưu (mã, SAP) — resolve sau vòng lặp. `null` = bỏ liên
              // kết (MẸ/khách đứng riêng).
              if (
                Object.prototype.hasOwnProperty.call(
                  nd,
                  'parent_customer_code',
                )
              ) {
                pendingParentLinks.set(customer.id, {
                  parentCode: nd.parent_customer_code ?? null,
                  parentSap: String(nd.parent_sap_code ?? ''),
                  changeId: change.id,
                });
              }
              await em.save(customer);
              applied++;
            } else {
              const assignment = (
                assignmentsByCustomer.get(
                  this.customerIdFromChange(change, customerByKey),
                ) || []
              ).find((x) => x.department_slug === change.department_slug);
              if (!assignment) {
                conflicts.push({
                  changeId: change.id,
                  reason: 'không tìm thấy phân công',
                });
                continue;
              }
              await em.save(
                em.create(CustomerImportBackup, {
                  session_id: sessionId,
                  assignment_id: assignment.id,
                  original_data: {
                    action: 'UPDATE_ASSIGNMENT',
                    assignment: {
                      id: assignment.id,
                      sale_id: assignment.sale_id,
                      customer_tier: assignment.customer_tier,
                      zalo_account_id: assignment.zalo_account_id,
                    },
                  },
                  action_type: 'UPDATE',
                  user_id: user?.id ?? null,
                }),
              );
              const nd = change.new_data || {};
              assignment.sale_id = nd.sale_id ?? assignment.sale_id;
              assignment.customer_tier = (nd.customer_tier ??
                assignment.customer_tier) as CustomerTier;
              assignment.zalo_account_id =
                nd.zalo_account_id ?? assignment.zalo_account_id;
              await em.save(assignment);
              applied++;
            }
          } else if (change.action === ImportChangeAction.DELETE) {
            const customerId = this.customerIdFromChange(change, customerByKey);
            const assignment = (
              assignmentsByCustomer.get(customerId) || []
            ).find((x) => x.department_slug === change.department_slug);
            if (!assignment) {
              conflicts.push({
                changeId: change.id,
                reason: 'không tìm thấy phân công',
              });
              continue;
            }
            const customer = customers.get(customerId);
            const backup = await em.save(
              em.create(CustomerImportBackup, {
                session_id: sessionId,
                assignment_id: assignment.id,
                original_data: {
                  action: 'DELETE_ASSIGNMENT',
                  assignment: {
                    id: assignment.id,
                    customer_id: assignment.customer_id,
                    sale_id: assignment.sale_id,
                    department_slug: assignment.department_slug,
                    customer_tier: assignment.customer_tier,
                    zalo_account_id: assignment.zalo_account_id,
                  },
                  customer_status_before: customer?.status ?? null,
                },
                action_type: 'DELETE',
                user_id: user?.id ?? null,
              }),
            );
            // Xoá cứng dòng phân công — phải gỡ hết bảng con TRƯỚC, vì FK của
            // chúng không có ON DELETE CASCADE nên Postgres sẽ chặn DELETE.
            await this.detachAssignmentChildren(em, assignment.id);
            let hardDeleted = true;
            try {
              await em.delete(CustomerAssignment, assignment.id);
            } catch {
              // Còn bảng khác chưa biết tham chiếu dòng phân công → giữ dòng,
              // đánh dấu vào backup để rollback biết mà khôi phục lại status
              // của khách (apply sẽ ẩn khách bên dưới).
              hardDeleted = false;
              backup.original_data = {
                ...backup.original_data,
                assignment_kept: true,
              };
              await em.save(backup);
            }
            // Dù xoá cứng được hay bị FK chặn, phân công này không còn là
            // phân công HIỆN HÀNH của khách — loại khỏi bộ đệm để các change
            // sau và phép tính "khách không còn phân công nào" bên dưới đúng.
            assignmentsByCustomer.set(
              customerId,
              (assignmentsByCustomer.get(customerId) || []).filter(
                (x) => x.id !== assignment.id,
              ),
            );
            const remaining = (
              assignmentsByCustomer.get(customerId) || []
            ).filter(
              (x) =>
                x.department_slug &&
                DEPARTMENT_SLUGS.includes(x.department_slug),
            );
            const customerHidden =
              !!customer &&
              remaining.length === 0 &&
              customer.status !== CustomerStatus.DELETED;
            if (customerHidden) {
              customer.status = CustomerStatus.DELETED;
              await em.save(customer);
            }
            if (!hardDeleted) {
              conflicts.push({
                changeId: change.id,
                reason:
                  `phân công #${assignment.id} (${change.customer_code}|${change.sap_code} – ${change.department_slug}) còn bảng khác tham chiếu nên không xoá cứng được — ` +
                  (customerHidden
                    ? 'giữ nguyên dòng phân công và ẩn khách hàng (status=deleted)'
                    : 'giữ nguyên dòng phân công') +
                  '; rollback sẽ khôi phục',
              });
              continue;
            }
            applied++;
          }
        } catch (e) {
          conflicts.push({
            changeId: change.id,
            reason: (e as Error).message?.slice(0, 200),
          });
        }
      }

      // Resolve liên kết nhóm SAU khi mọi khách đã được tạo/sửa — dòng CON có
      // thể đứng trước dòng MẸ trong file. Không resolve được thì ghi conflict
      // để admin thấy, không lặng lẽ bỏ qua.
      for (const [customerId, pending] of pendingParentLinks) {
        const customer = customers.get(customerId);
        if (!customer) {
          conflicts.push({
            changeId: pending.changeId,
            reason: 'không tìm thấy khách để gắn nhóm MẸ/CON',
          });
          continue;
        }
        if (pending.parentCode == null) {
          customer.parent_customer_id = null;
          await em.save(customer);
          continue;
        }
        const parent = customerByKey.get(
          `${pending.parentCode}|${pending.parentSap}`,
        );
        if (!parent) {
          conflicts.push({
            changeId: pending.changeId,
            reason: `không tìm thấy khách MẸ "${pending.parentCode}|${pending.parentSap}" để gắn nhóm`,
          });
          continue;
        }
        if (parent.id === customer.id) {
          conflicts.push({
            changeId: pending.changeId,
            reason: 'khách không thể là MẸ của chính nó',
          });
          continue;
        }
        if (parent.status === CustomerStatus.DELETED) {
          conflicts.push({
            changeId: pending.changeId,
            reason: `khách MẸ "${pending.parentCode}|${pending.parentSap}" đang bị ẩn/xoá`,
          });
          continue;
        }
        customer.parent_customer_id = parent.id;
        await em.save(customer);
      }

      // Trạng thái session ghi TRONG transaction — nếu lỗi giữa chừng thì
      // rollback luôn cả session, tránh session đã apply mà dữ liệu chưa ghi.
      session.status = ImportSessionStatus.APPLIED as any;
      session.applied_at = new Date();
      session.applied_by = user?.id ?? null;
      await em.save(session);
    });

    return {
      sessionId,
      applied,
      skippedErrors,
      skipped: await this.decorateRows(skipped, changes),
      conflicts: await this.decorateRows(conflicts, changes),
      status: session.status,
    };
  }

  /**
   * Bổ sung ngữ cảnh cho danh sách dòng xung đột / dòng bị bỏ qua của apply —
   * trước đây chỉ có `changeId` + `reason`, màn hình không biết dòng đó là
   * khách nào, sale nào. Chỉ tra những dòng thực sự cần (thường rất ít) nên
   * không tốn query.
   */
  private async decorateRows(
    conflicts: Array<{ changeId: number; reason: string }>,
    changes: CustomerImportChange[],
  ) {
    if (!conflicts.length) return conflicts;
    const conflictIds = new Set(conflicts.map((c) => c.changeId));
    const rows = await this.decorateChanges(
      changes.filter((c) => conflictIds.has(c.id)),
    );
    const byId = new Map(rows.map((r: any) => [r.id, r]));

    return conflicts.map((c) => {
      const row: any = byId.get(c.changeId);
      return {
        ...c,
        action: row?.action ?? null,
        rowNum: row?.row_num ?? null,
        customerCode: row?.customer_code ?? null,
        sapCode: row?.sap_code ?? null,
        customerName: row?.customer_name ?? null,
        departmentSlug: row?.department_slug ?? null,
        saleId: row?.sale_id ?? null,
        saleName: row?.sale_name ?? null,
      };
    });
  }

  /** Khách của một change: tra theo key (mã|SAP) trong bộ đệm của lượt apply.
   *  Không thấy → 0; các nhánh sử dụng đều có guard "không tìm thấy" phía sau. */
  private customerIdFromChange(
    change: CustomerImportChange,
    customerByKey: Map<string, Customer>,
  ): number {
    return (
      customerByKey.get(`${change.customer_code}|${change.sap_code}`)?.id ?? 0
    );
  }

  /**
   * Hoàn tác session đã apply — đi ngược qua backup theo thứ tự ngược lại:
   * CREATE → xoá phân công (khách tự tạo bị xoá mềm), UPDATE → trả trạng thái cũ,
   * DELETE → dựng lại phân công (giữ nguyên id để dữ liệu KPI nối lại được);
   * dòng bị FK giữ lại khi apply thì khôi phục lại status của khách (apply đã
   * ẩn khách khi đó).
   */
  async rollbackSession(sessionId: number, user: any) {
    const session = await this.sessionRepo.findOne({
      where: { id: sessionId },
      relations: { uploaded_by: true },
    });
    if (!session) throw new NotFoundException('Không tìm thấy session import');
    this.assertSessionOwner(session, user);
    if (session.status !== 'applied') {
      throw new BadRequestException('Chỉ hoàn tác được session đã apply');
    }

    const backups = await this.backupRepo.find({
      where: { session_id: sessionId },
      order: { id: 'DESC' },
    });

    const skipped: Array<{ assignmentId: number; reason: string }> = [];
    let restored = 0;

    await this.dataSource.transaction(async (em) => {
      for (const backup of backups) {
        const od = backup.original_data || {};
        try {
          if (backup.action_type === 'CREATE') {
            // Xoá phân công đã tạo; khách tự tạo trong lượt apply → xoá mềm
            const assignment = await em.findOne(CustomerAssignment, {
              where: { id: backup.assignment_id },
            });
            if (!assignment) {
              skipped.push({
                assignmentId: backup.assignment_id,
                reason: 'phân công không còn',
              });
              continue;
            }
            // Phân công tạo ra có thể đã được cron Python gắn liên kết Zalo
            // và đã có rollup KPI → gỡ bảng con trước, nếu không FK sẽ chặn.
            await this.detachAssignmentChildren(em, assignment.id);
            await em.delete(CustomerAssignment, assignment.id);
            if (od.customer_created && od.customer_id) {
              const customer = await em.findOne(Customer, {
                where: { id: od.customer_id },
              });
              if (customer && customer.status !== CustomerStatus.DELETED) {
                customer.status = CustomerStatus.DELETED;
                await em.save(customer);
              }
            }
            restored++;
          } else if (backup.action_type === 'UPDATE') {
            if (od.customer) {
              const customer = await em.findOne(Customer, {
                where: { id: od.customer.id },
              });
              if (!customer) {
                skipped.push({ assignmentId: 0, reason: 'khách không còn' });
                continue;
              }
              customer.status = od.customer.status;
              customer.customer_role = od.customer.customer_role;
              customer.credit_days = od.customer.credit_days;
              // Backup cũ (trước bản khách gộp) không có field này — chỉ trả
              // khi có để không xoá oan liên kết đang đúng.
              if (
                Object.prototype.hasOwnProperty.call(
                  od.customer,
                  'parent_customer_id',
                )
              ) {
                customer.parent_customer_id =
                  od.customer.parent_customer_id ?? null;
              }
              await em.save(customer);
              restored++;
            } else if (od.assignment) {
              const assignment = await em.findOne(CustomerAssignment, {
                where: { id: od.assignment.id },
              });
              if (!assignment) {
                skipped.push({
                  assignmentId: od.assignment.id,
                  reason: 'phân công không còn',
                });
                continue;
              }
              assignment.sale_id = od.assignment.sale_id;
              assignment.customer_tier = od.assignment.customer_tier;
              assignment.zalo_account_id = od.assignment.zalo_account_id;
              await em.save(assignment);
              restored++;
            }
          } else if (backup.action_type === 'DELETE') {
            const odA = od.assignment || {};
            const existed = await em.findOne(CustomerAssignment, {
              where: { id: backup.assignment_id },
            });
            if (existed && !od.assignment_kept) {
              // Dòng đã tồn tại lại sau apply — không cần dựng nữa
              skipped.push({
                assignmentId: backup.assignment_id,
                reason: 'phân công vẫn còn, không cần dựng lại',
              });
              continue;
            }
            let didRestore = false;
            if (!existed) {
              // Apply đã xoá cứng dòng phân công nên phải dựng lại. Nhưng
              // nếu sau đó có lượt nạp khác đã dựng lại đúng cặp
              // (khách, sale, phòng) thì UNIQUE (customer_id, sale_id,
              // department_slug) sẽ chặn lần chèn này — và một lệnh hỏng là
              // hỏng cả transaction rollback. Giữ dòng đang có thay vì chèn.
              const twin =
                odA.customer_id && odA.sale_id && odA.department_slug
                  ? await em.findOne(CustomerAssignment, {
                      where: {
                        customer_id: odA.customer_id,
                        sale_id: odA.sale_id,
                        department_slug: odA.department_slug,
                      },
                    })
                  : null;
              if (twin) {
                skipped.push({
                  assignmentId: backup.assignment_id,
                  reason:
                    'đã có phân công khác cho cùng khách/sale/phòng — giữ dòng đang có',
                });
              } else {
                await em.save(
                  em.create(CustomerAssignment, {
                    id: backup.assignment_id,
                    customer_id: odA.customer_id,
                    sale_id: odA.sale_id,
                    department_slug: odA.department_slug,
                    customer_tier: odA.customer_tier,
                    zalo_account_id: odA.zalo_account_id ?? null,
                  }),
                );
                didRestore = true;
              }
            }
            // Trạng thái khách phải trả lại CẢ KHI dòng phân công không xoá
            // được (apply đã ẩn khách bằng status='deleted') — nếu không,
            // rollback xong khách vẫn nằm ẩn dù phân công chưa từng mất.
            if (
              od.customer_status_before === CustomerStatus.ACTIVE &&
              odA.customer_id
            ) {
              const customer = await em.findOne(Customer, {
                where: { id: odA.customer_id },
              });
              if (customer && customer.status === CustomerStatus.DELETED) {
                customer.status = CustomerStatus.ACTIVE;
                await em.save(customer);
                didRestore = true;
              }
            }
            if (didRestore) restored++;
          }
        } catch (e) {
          skipped.push({
            assignmentId: backup.assignment_id,
            reason: (e as Error).message?.slice(0, 200),
          });
        }
      }
      // Backup đã hoàn thành sứ mệnh sau rollback — dọn để không phình dữ liệu
      await em.delete(CustomerImportBackup, { session_id: sessionId } as any);

      // Trạng thái session ghi TRONG transaction (xem applySession)
      session.status = ImportSessionStatus.ROLLED_BACK as any;
      session.rolled_back_at = new Date();
      session.rolled_back_by = user?.id ?? null;
      await em.save(session);
    });

    return { sessionId, restored, skipped, status: session.status };
  }
  /** Sinh file Excel mẫu đúng cấu trúc parser đọc được (2 sheet + 2 dòng ví dụ). */
  async getTemplate(): Promise<{ buffer: Buffer; fileName: string }> {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();

    const tc = wb.addWorksheet('TIÊU CHÍ');
    for (const line of CRITERIA_SHEET_LINES) {
      tc.addRow([line]);
    }

    const ws = wb.addWorksheet('File Chi Tiết');
    ws.addRow(FILE_CHI_TIET_HEADERS);
    // 2 dòng ví dụ MẸ + CON — người nhập xoá đi rồi điền theo.
    // Dòng CHÍNH = MẸ, dòng PHỤ = CON; ô STT được merge để định nghĩa nhóm.
    ws.addRow([
      1,
      'C29962',
      'MBA_HNO_TH_THAKRALONE',
      '',
      '',
      '',
      'NKDS36-ĐỖ MINH HÙNG', // S1-LAPTOP
      '',
      '',
      'CHÍNH',
      'Key', // LAPTOP → MẸ KEY ở phòng laptop
      '',
      '',
      '',
      '',
      '',
      50000000,
    ]);
    ws.addRow([
      1, // cùng STT, merge với dòng MẸ
      'C00375',
      'HQS_Q03_SR_PHUCHAI',
      '',
      'NKDS20-NGUYỄN THỊ THANH HẰNG', // S1-PC, LCD → phòng pc
      '',
      'NKDS36-ĐỖ MINH HÙNG', // cùng sale laptop với MẸ
      '',
      '',
      'PHỤ',
      '', // LAPTOP trống → kế thừa Key của MẸ
      '',
      '',
      'NON', // PC - SERVER ghi cụ thể → giữ NON, không kế thừa
      '',
      '',
      0,
    ]);
    // Merge ô STT của nhóm mẫu (A2:A3).
    ws.mergeCells(2, 1, 3, 1);
    ws.columns.forEach((c) => (c.width = 22));

    const buf = await wb.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(buf as ArrayBuffer),
      fileName: 'mau-nap-khach-hang.xlsx',
    };
  }

  /**
   * Phạm vi xem theo vai trò của MODULE KHÁCH HÀNG — CÙNG luật
   * `scopeUserIds` ở customers.service (bản chuẩn, xem chú thích bên đó):
   *   admin / view / pm-khach-hang       -> toàn công ty
   *   manager-<phòng>                    -> người trong các phòng ban CÓ
   *                                         server_ip của mình (phòng không có
   *                                         IP như "Chiến dịch" không tính)
   *   còn lại                            -> chỉ của chính mình
   * Role 'pm' đơn lẻ (hoặc pm-<phòng khác>) KHÔNG tự động thấy toàn công ty:
   * muốn xem full phải được cấp đúng role 'pm-khach-hang'.
   * Trả undefined = không giới hạn. Xuất file KHÔNG được mở rộng phạm vi.
   */
  private async scopeUserIds(user: any): Promise<number[] | undefined> {
    if (!user?.id)
      throw new ForbiddenException('Không xác định được người dùng');
    const roleNames: string[] = (user.roles || []).map((r: any) =>
      typeof r === 'string' ? r : r?.name || '',
    );
    const lower = roleNames.map((r) => r.toLowerCase());
    if (
      user?.isCustomerKpiAdmin === true ||
      lower.includes('admin') ||
      lower.includes('view') ||
      lower.includes('pm-khach-hang')
    ) {
      return undefined;
    }
    if (lower.some((r) => r.startsWith('manager-'))) {
      const departmentIds = (user.departments || [])
        .filter((d: any) => d?.server_ip && String(d.server_ip).trim() !== '')
        .map((d: any) => d?.id)
        .filter(Boolean);
      if (departmentIds.length === 0) return [];
      const users = await this.userRepo
        .createQueryBuilder('user')
        .leftJoin('user.departments', 'dept')
        .where('dept.id IN (:...departmentIds)', { departmentIds })
        .andWhere('user.deletedAt IS NULL')
        .getMany();
      return users.map((u) => u.id);
    }
    return [user.id];
  }

  /**
   * Slug phòng ban CÓ server_ip của manager; `undefined` = không phải manager.
   * Dùng để chặn lộ phân công của phòng khác khi một sale thuộc nhiều phòng.
   */
  private managerDepartmentSlugs(user: any): string[] | undefined {
    // Quyền KPI khách hàng được Admin cấp riêng → toàn công ty, không giới hạn phòng ban.
    if (isAdmin(user)) return undefined;
    const roles = (user?.roles || []).map((r: any) =>
      String(typeof r === 'string' ? r : r?.name || '').toLowerCase(),
    );
    if (!roles.some((r) => r.startsWith('manager-'))) return undefined;
    return (user?.departments || [])
      .filter((d: any) => d?.server_ip && String(d.server_ip).trim() !== '')
      .map((d: any) => String(d?.slug || '').trim())
      .filter(Boolean);
  }

  /**
   * Xuất danh sách phân công hiện tại ra file ĐÚNG bản mẫu import (2 sheet,
   * cùng header) — mở trong Excel, sửa, rồi nạp ngược lại qua POST .../import.
   *
   * Mỗi KHÁCH một dòng (danh tính = cặp mã–SAP, giống cách import gộp trùng):
   * các phòng ban của khách nằm trên cùng dòng đó (cột nhân viên + cột phân
   * loại). Không có phân công nào của khách bị bỏ sót trong phạm vi lọc nên
   * nạp lại file KHÔNG LỌC sau khi sửa giữ nguyên toàn bộ dữ liệu. Các phân
   * công KHỀN XUẤT ĐƯỢC mới bị coi là "bỏ phòng" khi nạp lại — xem ghi chú
   * trong API-KHACH-HANG.md mục 3.
   *
   * Phân công mà sale không có mã nhân viên (employee_code) thì KHÔNG xuất:
   * nạp lại cũng không tra được nhân viên nào, mà xuất ra sẽ tạo dòng lỗi.
   */
  async exportAssignments(
    query: ExportAssignmentsQueryDto,
    user: any,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const ExcelJS = require('exceljs');

    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const fileName = `phan-bo-khach-hang_${stamp}.xlsx`;

    const userIds = await this.scopeUserIds(user);

    const qb = this.assignmentRepo
      .createQueryBuilder('a')
      .innerJoinAndSelect('a.customer', 'c')
      .leftJoinAndSelect('c.parent', 'parent')
      .innerJoinAndSelect('a.sale', 'u')
      .where('c.status != :deleted', { deleted: CustomerStatus.DELETED });

    if (userIds !== undefined) {
      // Phạm vi rỗng (trưởng phòng không có nhân viên) — xuất file chỉ có header
      if (userIds.length === 0) {
        return {
          buffer: await this.writeAssignmentsWorkbook(ExcelJS, new Map()),
          fileName,
        };
      }
      qb.andWhere('a.sale_id IN (:...userIds)', { userIds });
    }
    const managedSlugs = this.managerDepartmentSlugs(user);
    if (managedSlugs !== undefined) {
      if (managedSlugs.length === 0) {
        return {
          buffer: await this.writeAssignmentsWorkbook(ExcelJS, new Map()),
          fileName,
        };
      }
      qb.andWhere('a.department_slug IN (:...managedSlugs)', { managedSlugs });
    }
    if (query.saleId) {
      qb.andWhere('a.sale_id = :saleId', { saleId: query.saleId });
    }
    if (query.department) {
      qb.andWhere('a.department_slug = :department', {
        department: query.department,
      });
    }
    if (query.tier) {
      qb.andWhere('a.customer_tier = :tier', { tier: query.tier });
    }
    if (query.role) {
      qb.andWhere('c.customer_role = :role', { role: query.role });
    }
    if (query.search) {
      qb.andWhere(
        '(c.customer_code LIKE :s OR c.customer_name LIKE :s OR c.sap_code LIKE :s OR parent.customer_code LIKE :s)',
        { s: `%${query.search}%` },
      );
    }

    qb.orderBy('c.customer_code', 'ASC')
      .addOrderBy('c.sap_code', 'ASC')
      .addOrderBy('a.department_slug', 'ASC');
    const assignments = await qb.getMany();

    // Gộp theo khách — một dòng Excel cho một khách, giống cách import gộp trùng
    const byCustomer = new Map<
      number,
      { customer: Customer; assignments: CustomerAssignment[] }
    >();
    for (const a of assignments) {
      const group = byCustomer.get(a.customer_id);
      if (group) group.assignments.push(a);
      else
        byCustomer.set(a.customer_id, {
          customer: a.customer,
          assignments: [a],
        });
    }

    const buffer = await this.writeAssignmentsWorkbook(ExcelJS, byCustomer);
    return { buffer, fileName };
  }

  /** Dựng workbook 2 sheet giống file mẫu từ danh sách phân công đã gộp theo khách. */
  private async writeAssignmentsWorkbook(
    ExcelJS: any,
    byCustomer: Map<
      number,
      { customer: Customer; assignments: CustomerAssignment[] }
    >,
  ): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const tc = wb.addWorksheet('TIÊU CHÍ');
    for (const line of CRITERIA_SHEET_LINES) tc.addRow([line]);

    const ws = wb.addWorksheet('File Chi Tiết');
    ws.addRow(FILE_CHI_TIET_HEADERS);

    // Xuất nhóm MẸ/CON giống file gốc: gom theo groupId, MẸ trước CON, merge
    // ô STT của cả nhóm để lần nạp lại vẫn nhận ra khách gộp.
    const rows = [...byCustomer.values()];
    const groupIdOf = (customer: Customer) =>
      customer.parent_customer_id ?? customer.id;
    const roleRank = (customer: Customer) =>
      customer.parent_customer_id == null ? 0 : 1;
    rows.sort(
      (a, b) =>
        groupIdOf(a.customer) - groupIdOf(b.customer) ||
        roleRank(a.customer) - roleRank(b.customer) ||
        a.customer.customer_code.localeCompare(b.customer.customer_code, 'vi') ||
        a.customer.sap_code.localeCompare(b.customer.sap_code, 'vi'),
    );
    const groupedIds = new Set<number>();
    for (const row of rows) {
      if (row.customer.parent_customer_id != null) {
        groupedIds.add(groupIdOf(row.customer));
      }
    }

    let stt = 0;
    let currentGroupId: number | null = null;
    let groupStartRow = 0;
    let groupRowCount = 0;
    let groupHasMain = false;
    let groupMainTierBySlug = new Map<string, string>();

    const flushGroup = () => {
      if (
        currentGroupId != null &&
        groupHasMain &&
        groupRowCount > 1 &&
        groupStartRow > 0
      ) {
        // Merge ô STT (cột 1) — master giữ giá trị STT đã ghi ở dòng MẸ.
        ws.mergeCells(groupStartRow, 1, groupStartRow + groupRowCount - 1, 1);
      }
    };

    for (const { customer, assignments } of rows) {
      const groupId = groupIdOf(customer);
      if (groupId !== currentGroupId) {
        flushGroup();
        currentGroupId = groupId;
        groupStartRow = 0;
        groupRowCount = 0;
        groupHasMain = false;
        groupMainTierBySlug = new Map();
      }

      const empBySlug = new Map<string, string>();
      const tierBySlug = new Map<string, string>();
      for (const a of assignments) {
        const empCode = (a.sale?.employeeCode || '').trim();
        if (!empCode) continue; // không có mã nhân viên — xuất ra cũng không nạp được
        const name = (a.sale?.fullName || '').trim();
        empBySlug.set(a.department_slug, name ? `${empCode}-${name}` : empCode);
        tierBySlug.set(
          a.department_slug,
          a.customer_tier === CustomerTier.KEY ? 'Key' : 'NON',
        );
      }
      // Khách không còn phân công xuất được → bỏ hẳn dòng: dòng trống sẽ bị
      // import hiểu là "khách vắng mặt trong file" → xoá hết phân công đang có.
      if (!empBySlug.size) continue;

      const isGrouped = groupedIds.has(groupId);
      const isChild = customer.parent_customer_id != null;
      const isMain =
        isGrouped &&
        !isChild &&
        customer.customer_role !== CustomerRole.PHU;
      if (isMain && !groupHasMain) {
        groupHasMain = true;
        // Tier của MẸ theo phòng — CON trùng tier sẽ xuất ô trống để giữ
        // quan hệ kế thừa khi nạp lại.
        groupMainTierBySlug = tierBySlug;
      }
      const sttValue =
        groupHasMain && groupRowCount > 0 ? '' : ++stt;

      const row: Array<string | number> = [
        sttValue,
        customer.sap_code || '',
        customer.customer_code,
      ];
      for (const { slug } of EMP_DEPT_COLUMNS) {
        row.push(empBySlug.get(slug) ?? '');
      }
      // Vai trò: ưu tiên dữ liệu DB; nhóm có MẸ/CON mà role null thì suy ra
      // từ vị trí để round-trip không mất nhóm.
      row.push(
        customer.customer_role === CustomerRole.PHU
          ? 'PHỤ'
          : customer.customer_role === CustomerRole.CHINH
            ? 'CHÍNH'
            : isChild
              ? 'PHỤ'
              : isMain
                ? 'CHÍNH'
                : '',
      );
      for (const { slug } of TIER_DEPT_COLUMNS) {
        const own = tierBySlug.get(slug) ?? '';
        const mainTier = groupHasMain
          ? groupMainTierBySlug.get(slug)
          : undefined;
        // CON + tier trùng MẸ cùng phòng → để trống để lần nạp lại kế thừa.
        row.push(isChild && own && mainTier === own ? '' : own);
      }
      row.push(customer.credit_days ?? '');
      // Cột T04..T09 / ĐIỂM / tổng ds của bản gốc lấy từ sheet BCBH ẩn —
      // backend không sinh, để trống (import cũng không đọc các cột này).
      for (let i = 0; i < 8; i++) row.push('');

      const added = ws.addRow(row);
      if (groupRowCount === 0) groupStartRow = added.number;
      groupRowCount++;
    }
    flushGroup();

    ws.columns.forEach((c) => (c.width = 22));

    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf as ArrayBuffer);
  }

  /** Huỷ session: chờ duyệt (xoá changes) hoặc đã hoàn tác (xoá changes + backup). */
  async cancelSession(sessionId: number, user: any) {
    const session = await this.sessionRepo.findOne({
      where: { id: sessionId },
      relations: { uploaded_by: true },
    });
    if (!session) throw new NotFoundException('Không tìm thấy session import');
    this.assertSessionOwner(session, user);
    if (
      session.status !== 'pending_review' &&
      session.status !== 'rolled_back'
    ) {
      throw new BadRequestException(
        'Chỉ huỷ được session đang chờ duyệt hoặc đã hoàn tác (session đã apply cần rollback trước)',
      );
    }
    session.status = 'cancelled' as any;
    await this.dataSource.transaction(async (em) => {
      await em.save(session);
      await em.delete(CustomerImportChange, { session_id: sessionId } as any);
      await em.delete(CustomerImportBackup, { session_id: sessionId } as any);
    });
    return { cancelled: true };
  }
}
