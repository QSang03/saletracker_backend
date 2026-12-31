import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import * as ExcelJS from 'exceljs';
import { User } from '../users/user.entity';
import { Debt, DebtStatus } from '../debts/debt.entity';
import { Customer } from './customer.entity';
import { CustomerAssignment } from './customer-assignment.entity';
import { CustomerZalo } from './customer-zalo.entity';
import { CustomerActivityDaily } from './customer-activity-daily.entity';
import {
  OrderDetail,
  OrderDetailStatus,
} from '../order-details/order-detail.entity';
import { Order } from '../orders/order.entity';
import { CustomerAppointment } from './customer-appointment.entity';
import { CustomerAppointmentsService } from './customer-appointments.service';
import { CustomerRevenueDaily } from './customer-revenue-daily.entity';
import { DeptRevenueTarget } from './dept-revenue-target.entity';
import { NkmSaleMap } from './nkm-sale-map.entity';
import { SaleRevenueTarget } from './sale-revenue-target.entity';
import { KpiCriterionOverride } from './kpi-criterion-overrides.entity';
import { KpiDefinition, ScoringMode } from './kpi-definition.entity';
import { KpiTarget } from './kpi-target.entity';
import {
  KpiVisitTarget,
  KpiVisitTargetPeriod,
  KpiVisitTargetTier,
  KpiVisitTargetType,
} from './kpi-visit-target.entity';
import { CustomersService } from './customers.service';
import { KpiScopeService, KpiUser } from './kpi-scope.service';
import type { KpiExportQueryDto } from './dto/kpi-report-query.dto';
import { KpiSlaService } from './kpi-sla.service';
import {
  CustomerInteractionInfo,
  CustomerInteractionInput,
  KpiCustomerInteractionService,
} from './kpi-customer-interaction.service';
import {
  ABSOLUTE_MONEY_SORT_KEYS,
  maskCustomerPercent,
  maskRevenueObjectPercent,
  maskSaleCriteriaPercent,
  maskSaleDataPercent,
  maskSuggestions,
} from './kpi-mask.helper';
import { KpiRevenueViewService } from './kpi-revenue-view.service';
import { SalaryLevelsService } from '../salary_levels/salary_levels.service';
import { SalaryLevelSet } from '../salary_levels/salary_level_set.entity';
import { diffDateStr, shiftDateStr, vnToday } from './vn-date';
import {
  ActivityDayRow,
  CustomerCriterion,
  CustomerKpiScoringService,
  CustomerOrderSuggestion,
  CustomerSuggestion,
  CustomerTierSummary,
  ORDER_SUGGESTION_METRIC,
  ORDER_SUGGESTION_WINDOW_DAYS,
  OrderSuggestionTierSlice,
  SUGGESTION_ACK_METRIC,
  REVENUE_METRICS,
  RevenueCustomerInput,
  SaleCriterion,
  SaleOrderSuggestion,
  SUGGESTION_KEY_GAP_DAYS,
  SUGGESTION_LOOKBACK_DAYS,
  SUGGESTION_NON_GAP_DAYS,
  isCareSuggestionReason,
  normalizedTier,
  roundTo,
} from './customer-kpi-scoring.service';
import {
  currentFiscalQuarter,
  FiscalQuarter,
  fiscalQuarterCovering,
  fiscalQuarterRange,
} from './nkm-fiscal';
import {
  KpiCustomerFilters,
  KpiCriterionStatus,
  KpiSaleFilters,
  KPI_SORT_KEYS,
  filterKpiCustomers,
  filterKpiSales,
  sortKpiCustomers,
  summarizeKpiSales,
} from './kpi-report-filter';
import {
  GroupEvidence,
  GroupMemberEvidenceInput,
  buildGroupEvidence,
  groupRoleOf,
} from './customer-group.helper';
import { groupBySaleGroup } from './kpi-group-count';

/** Nhóm gợi ý thực hiện (mục 5.4) — thứ tự = mức độ khẩn cấp. */
const SUGGESTION_REASONS: Record<string, string> = {
  chua_phan_hoi: 'Khách nhắn tin chưa được phản hồi',
  key_chua_lien_lac: 'Khách KEY đã lâu không được liên lạc',
  non_don_moi_chua_cham: 'Khách NON có đơn mới nhưng chưa được chăm sóc',
  key_rut_doanh_so: 'Khách KEY rơi doanh số so với kỳ trước',
  key_chua_co_doanh_so: 'Khách KEY chưa có doanh số',
};

/**
 * Mức khẩn cấp tường minh của từng nhóm gợi ý (số nhỏ = khẩn hơn). Sắp xếp
 * theo bảng này thay vì alphabetical reason code — đổi tên mã không làm vỡ
 * thứ tự ưu tiên hiển thị.
 */
const SUGGESTION_REASON_PRIORITY: Record<string, number> = {
  chua_phan_hoi: 1,
  key_chua_lien_lac: 2,
  non_don_moi_chua_cham: 3,
  key_rut_doanh_so: 4,
  key_chua_co_doanh_so: 5,
};

/**
 * Doanh số của khách dùng cho gợi ý: kỳ hiện tại + kỳ trước.
 *
 * `current`/`previous` = doanh thu (chưa VAT) của khách trong kỳ. `null` =
 * KHÔNG có dữ liệu doanh số (ví dụ sale chưa nạp được mã nhân viên NKM) →
 * tuyệt đối không sinh gợi ý "chưa có doanh số" trong trường hợp này.
 */
interface SuggestionRevenueContext {
  current: number | null;
  previous: number | null;
}

/** Completed appointment evidence within the requested reporting period. */
interface MovementEventRow {
  user_id: number;
  customer_code: string;
  sent_at: Date | string;
  customer_id: number;
}

/** Số liệu gợi ý đơn hàng đã gộp — theo từng khách (phân công) và từng sale. */
interface OrderSuggestionBundle {
  byAssignment: Map<number, CustomerOrderSuggestion>;
  bySale: Map<number, SaleOrderSuggestion>;
}

/**
 * Bucket cộng dồn trong lúc quét đơn chưa chốt (dùng cho cả sale và từng loại
 * khách). `groupKeys` là tập (sale, groupId) CÓ đơn — từ 27/11/2026 "x/y khách
 * có đơn" đếm theo nhóm gộp, không theo dòng phân công.
 */
interface SuggestionBucket {
  count: number;
  totalValue: number;
  orderIds: Set<number>;
  groupKeys: Set<string>;
  latest: string | null;
}

/** Bucket của một sale: tổng + tách riêng KEY / NON. */
interface SaleSuggestionBucket extends SuggestionBucket {
  key: SuggestionBucket;
  non: SuggestionBucket;
}

const emptySuggestionBucket = (): SuggestionBucket => ({
  count: 0,
  totalValue: 0,
  orderIds: new Set<number>(),
  groupKeys: new Set<string>(),
  latest: null,
});

/** Nhóm khách của một sale tách theo loại — mẫu số của "x/y khách" từng nhóm. */
interface SaleTierTotals {
  key: number;
  non: number;
}

/**
 * Khoảng xem của báo cáo. `quarter != null` nghĩa là khoảng xem phủ trọn một
 * QUÝ TÀI CHÍNH — chỉ khi đó mới so chỉ tiêu quý và kết luận đạt/không đạt.
 */
export interface KpiWindow {
  from: string;
  to: string;
  quarter: FiscalQuarter | null;
  /** Sale có chỉ tiêu quý cần lấy theo quý này. */
  isWholeQuarter: boolean;
}

/** Dòng doanh thu đã đọc — tổng kỳ theo từng khách. */
interface CustomerRevenueAmount {
  quantity: number;
  lineTotal: number;
}

interface AssignmentRow {
  assignmentId: number;
  saleId: number;
  customerId: number;
  customerCode: string;
  /**
   * Tên khách theo góc nhìn của SALE: tên liên hệ Zalo của khách với sale
   * đó (mỗi sale một tên riêng). Không có tên Zalo → rơi về tên trong bảng
   * `customers`.
   */
  customerName: string;
  /** Từng tên liên hệ Zalo của khách với sale này (một khách có thể nhiều). */
  zaloNames: string[];
  customerTier: string | null;
  customerRole: string | null;
  departmentSlug: string;
  sapCode: string;
  /** Khách MẸ (customers.id) — null nếu là MẸ hoặc khách đứng riêng. */
  parentCustomerId: number | null;
  /** id nhóm = parent_customer_id ?? customerId — khoá gộp bằng chứng KPI. */
  groupId: number;
  /** Mã khách của dòng MẸ (để FE hiện "Thuộc MẸ <mã>"). */
  parentCustomerCode: string | null;
  groupRole: 'ME' | 'CON' | null;
  /** Số khách KHÁC NHAU trong nhóm ở phạm vi đang xem (>=1). */
  groupSize: number;
}

/** Dòng phân phối của một sale trong báo cáo 3 cấp (pivot của lead). */
export interface SaleRevenueRow {
  keyCustomers: { reached: number; total: number };
  nonCustomers: { reached: number; total: number };
  /** Doanh số khách KEY trong kỳ (chưa VAT) — `null` khi chưa đồng bộ được. */
  dsoKey: number | null;
  dsoNon: number | null;
  keyShareRatio: number | null;
  quarterTarget: number | null;
  achievedRatio: number | null;
  achievedPct: number | null;
  verdict: 'pass' | 'fail' | null;
  /** "x/y khách KEY đạt toàn bộ tiêu chí" (lớp tổng hợp theo loại khách). */
  keyFullyPassed: { passed: number; total: number } | null;
  /** Khách NON: đếm tiêu chí đạt / tổng tiêu chí đã áp dụng (không kết luận). */
  nonCriteria: { passed: number; applicable: number; customers: number } | null;
  /**
   * Gặp khách (support_khach): số KHÁCH khác nhau đã gặp trong kỳ (lịch hoàn
   * thành + check-in; nhóm MẸ+CON = 1 — gặp 10 lần cùng 1 khách vẫn tính 1)
   * so với chỉ tiêu gặp khách. `null` khi tiêu chí gặp khách không bật.
   */
  visitCustomers: {
    reached: number;
    total: number;
    target: number | null;
    actualValue: number | null;
    scoringMode: string;
  } | null;
}

/**
 * Dữ liệu doanh thu của một khách để nạp adapter. `undefined` (chưa đồng bộ được
 * dữ liệu NKM, hoặc sale chưa tra được mã) KHÁC với "khách không mua gì":
 * adapter sẽ trả no_data kèm lý do thay vì kết luận trượt oan.
 */
const revenueData = (
  loaded: { bySale: Map<number, RevenueCustomerInput[]> } | undefined,
  customer:
    { tier: string | null; quantity: number; lineTotal: number } | undefined,
) => (loaded ? customer : undefined);

/**
 * Báo cáo KPI. Engine chấm điểm nằm ở CustomerKpiScoringService (tính lúc đọc
 * từ kpi_definitions + customer_activity_daily — sửa tiêu chí là hiện ngay,
 * không đợi cron). Bảng customer_response_daily chỉ dùng cho màn hình chi tiết
 * khách hàng (mục 4.7 — không dùng chấm KPI).
 *
 * Tiêu chí doanh số đọc thêm `customer_revenue_daily` + `sale_revenue_target`
 * (job đồng bộ API NKM ghi) — xem THIET-KE-DOANH-SO-API-NKM.md. Báo cáo trả
 * theo BA CẤP tuân thủ bảng phân phối khách / doanh số: Sale / QL Nhóm / QL KD.
 */
@Injectable()
export class CustomerKpiReportsService {
  constructor(
    private readonly scoring: CustomerKpiScoringService,
    private readonly appointments: CustomerAppointmentsService,
    @InjectRepository(CustomerAppointment)
    private readonly appointmentRepo: Repository<CustomerAppointment>,
    @InjectRepository(CustomerActivityDaily)
    private readonly activityRepo: Repository<CustomerActivityDaily>,
    @InjectRepository(KpiDefinition)
    private readonly definitionRepo: Repository<KpiDefinition>,
    @InjectRepository(KpiTarget)
    private readonly targetRepo: Repository<KpiTarget>,
    @InjectRepository(KpiVisitTarget)
    private readonly visitTargetRepo: Repository<KpiVisitTarget>,
    @InjectRepository(CustomerAssignment)
    private readonly assignmentRepo: Repository<CustomerAssignment>,
    @InjectRepository(Customer)
    private readonly customerRepo: Repository<Customer>,
    @InjectRepository(CustomerZalo)
    private readonly customerZaloRepo: Repository<CustomerZalo>,
    // Đơn Zalo (DB chính) cho tiêu chí gợi ý đơn hàng — CHỈ ĐỌC, cùng tiền lệ
    // các bảng rollup khác; module khách hàng không sửa đơn của Sale Tracker.
    @InjectRepository(OrderDetail)
    private readonly orderDetailRepo: Repository<OrderDetail>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Debt)
    private readonly debtRepo: Repository<Debt>,
    @InjectRepository(KpiCriterionOverride)
    private readonly overrideRepo: Repository<KpiCriterionOverride>,
    @InjectRepository(CustomerRevenueDaily)
    private readonly revenueRepo: Repository<CustomerRevenueDaily>,
    @InjectRepository(SaleRevenueTarget)
    private readonly quarterTargetRepo: Repository<SaleRevenueTarget>,
    @InjectRepository(DeptRevenueTarget)
    private readonly deptTargetRepo: Repository<DeptRevenueTarget>,
    @InjectRepository(NkmSaleMap)
    private readonly saleMapRepo: Repository<NkmSaleMap>,
    private readonly customersService: CustomersService,
    private readonly kpiScope: KpiScopeService,
    private readonly slaService: KpiSlaService,
    private readonly interactionService: KpiCustomerInteractionService,
    private readonly revenueView: KpiRevenueViewService,
    private readonly salaryLevels: SalaryLevelsService,
  ) {}

  /**
   * Phạm vi xem báo cáo — cùng luật với scopeUserIds của CustomersService:
   *   admin / view / pm-khach-hang -> toàn công ty
   *   manager-<phòng>              -> người trong các phòng ban CÓ server_ip
   *                                   của mình (phòng không có IP như
   *                                   "Chiến dịch" không tính — không quét
   *                                   KPI được)
   *   còn lại                      -> chỉ của chính mình
   * Role 'pm' đơn lẻ (hoặc pm-<phòng khác>) KHÔNG tự động thấy toàn công ty:
   * muốn xem full phải được cấp đúng role 'pm-khach-hang'. Khác resolveScope
   * của sale-response: trang khách hàng không yêu cầu role 'analysis'
   * (quyết định ghi ở CustomerKpiModule).
   */
  private async scopeUserIds(user: any): Promise<number[] | undefined> {
    return this.kpiScope.scopeUserIds(user);
  }

  private assertSaleInScope(saleId: number, userIds: number[] | undefined) {
    this.kpiScope.assertSaleInScope(saleId, userIds);
  }

  // ------------------------------------------------------------- loaders

  private async loadAssignments(
    userIds: number[] | undefined,
    saleId: number | undefined,
  ): Promise<AssignmentRow[]> {
    const qb = this.assignmentRepo
      .createQueryBuilder('a')
      .innerJoinAndSelect('a.customer', 'c')
      // Mã MẸ để hiển thị + nhóm khách gộp (CON trỏ về MẸ).
      .leftJoinAndSelect('c.parent', 'parent')
      .where('c.status <> :deleted', { deleted: 'deleted' });
    const effectiveSale = saleId ?? undefined;
    if (effectiveSale !== undefined) {
      qb.andWhere('a.sale_id = :saleId', { saleId: effectiveSale });
    } else if (userIds !== undefined) {
      if (userIds.length === 0) return [];
      qb.andWhere('a.sale_id IN (:...userIds)', { userIds });
    }
    const rows = await qb.getMany();
    const zaloNames = await this.loadZaloNames(
      rows.map((row) => ({
        assignmentId: row.id,
        customerCode: row.customer?.customer_code ?? '',
      })),
    );
    const mapped = rows.map((row) => {
      const names = zaloNames.get(row.id) ?? [];
      const parentCustomerId = row.customer?.parent_customer_id ?? null;
      return {
        assignmentId: row.id,
        saleId: row.sale_id,
        customerId: row.customer_id,
        customerCode: row.customer?.customer_code ?? '',
        // Tên Zalo là nguồn chính: cùng một khách ở sale A và sale B có thể
        // mang tên khác nhau — đúng thứ tên mà sale đó gọi khách.
        customerName:
          names.length > 0
            ? names.join(', ')
            : (row.customer?.customer_name ?? ''),
        zaloNames: names,
        // Key/Non theo TỪNG PHÒNG BAN nên nằm trên dòng phân công, không phải khách
        customerTier: row.customer_tier ?? null,
        customerRole: row.customer?.customer_role ?? null,
        departmentSlug: row.department_slug ?? '',
        sapCode: row.customer?.sap_code ?? '',
        parentCustomerId,
        groupId: parentCustomerId ?? row.customer_id,
        parentCustomerCode: row.customer?.parent?.customer_code ?? null,
        groupRole: groupRoleOf(
          parentCustomerId,
          row.customer?.customer_role ?? null,
        ),
        groupSize: 1,
      };
    });
    // Nhóm MẸ/CON ghép theo (sale, groupId) — từ 27/11/2026 nhóm vẫn là MỘT
    // khách kể cả khi sale chỉ có CON (MẸ không được phân công): khi đó tier
    // đại diện nhóm lấy theo thành viên mạnh nhất (KEY > NON).
    const saleGroupCustomerIds = new Map<string, Set<number>>();
    for (const row of mapped) {
      const key = `${row.saleId}_${row.groupId}`;
      const set = saleGroupCustomerIds.get(key) ?? new Set<number>();
      set.add(row.customerId);
      saleGroupCustomerIds.set(key, set);
    }
    for (const row of mapped) {
      const key = `${row.saleId}_${row.groupId}`;
      row.groupSize = saleGroupCustomerIds.get(key)?.size ?? 1;
    }
    return mapped;
  }

  /**
   * Tên liên hệ Zalo của từng khách theo SALE — nguồn `customer_zalo.matched_name`
   * (job matcher Python ghi mỗi 5' từ tên hiển thị thật trên Zalo, nên luôn
   * mới). Bảng khoá theo DÒNG PHÂN CÔNG nên cùng một khách ở sale A và sale B
   * ra hai tên khác nhau — đúng ý "mỗi sale mỗi khác".
   *
   * Backend không đọc DB Zalo (zalo_automation): bảng này nằm trong main DB,
   * job Python bổ sung vào — đúng quy tắc kiến trúc mục 3.
   */
  private async loadZaloNames(
    assignments: { assignmentId: number; customerCode: string }[],
  ): Promise<Map<number, string[]>> {
    const result = new Map<number, string[]>();
    if (assignments.length === 0) return result;
    const codeOf = new Map(
      assignments.map((row) => [row.assignmentId, row.customerCode]),
    );
    for (let i = 0; i < assignments.length; i += 1000) {
      const chunk = assignments.slice(i, i + 1000);
      const links = await this.customerZaloRepo.find({
        where: {
          assignment_id: In(chunk.map((row) => row.assignmentId)),
          is_active: true,
        },
        select: ['assignment_id', 'matched_name'],
        order: { id: 'ASC' },
      });
      for (const link of links) {
        const raw = (link.matched_name ?? '').trim();
        if (!raw) continue;
        const name = this.stripZaloCustomerCode(
          raw,
          codeOf.get(link.assignment_id) ?? '',
        );
        const list = result.get(link.assignment_id) ?? [];
        // Nhiều contact có thể trùng tên → chỉ giữ một lần.
        if (!list.includes(name)) list.push(name);
        result.set(link.assignment_id, list);
      }
    }
    return result;
  }

  /**
   * Tên Zalo hay ghi kèm mã khách ("HQC_PNH_TH_CONECT-E Ngọc 0842 05 02 01").
   * Cột Mã khách đã hiện mã rồi nên bỏ tiền tố mã, chỉ giữ phần tên/SĐT.
   * Tên CHỈ có mã ("only") thì giữ nguyên — không có tên người để hiện.
   */
  private stripZaloCustomerCode(name: string, customerCode: string): string {
    const code = (customerCode ?? '').trim();
    if (!code) return name;
    const idx = name.toUpperCase().indexOf(code.toUpperCase());
    if (idx === -1) return name;
    const stripped = (name.slice(0, idx) + name.slice(idx + code.length))
      .replace(/^[\s\-_.,:;|]+/, '')
      .replace(/[\s\-_.,:;|]+$/, '')
      .trim();
    return stripped || name;
  }

  /**
   * mysql2 trả cột DATE là Date object (nửa đêm LOCAL) — String(date) cho ra
   * chuỗi locale ("Mon Oct 06...") làm vỡ mọi so sánh/sort theo ngày. Ép về
   * YYYY-MM-DD theo múi giờ local.
   *
   * Cột DATETIME đọc thô (`getRawMany`) lại về dạng chuỗi
   * `YYYY-MM-DD HH:mm:ss.ffffff` — cắt còn phần ngày để so sánh được với các
   * mốc `YYYY-MM-DD` (dùng cho ngày tạo đơn của tiêu chí gợi ý đơn hàng).
   */
  private fmtDate(value: unknown): string {
    if (value instanceof Date) {
      const p = (n: number) => String(n).padStart(2, '0');
      return `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
    }
    const text = String(value ?? '');
    return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text;
  }

  /** Hoạt động theo ngày cho từng phân công, chunked để không nổ IN (). */
  private async loadActivity(
    assignmentIds: number[],
    from: string,
    to: string,
  ): Promise<Map<number, ActivityDayRow[]>> {
    const result = new Map<number, ActivityDayRow[]>();
    for (let i = 0; i < assignmentIds.length; i += 1000) {
      const chunk = assignmentIds.slice(i, i + 1000);
      const rows = await this.activityRepo
        .createQueryBuilder('d')
        .where('d.assignment_id IN (:...ids)', { ids: chunk })
        .andWhere('d.stat_date >= :from', { from })
        .andWhere('d.stat_date <= :to', { to })
        .orderBy('d.assignment_id', 'ASC')
        .addOrderBy('d.stat_date', 'ASC')
        .getMany();
      for (const row of rows) {
        const list = result.get(row.assignment_id) ?? [];
        list.push({
          stat_date: this.fmtDate(row.stat_date),
          inbound_count: Number(row.inbound_count) || 0,
          outbound_count: Number(row.outbound_count) || 0,
          order_count: Number(row.order_count) || 0,
          revenue: Number(row.revenue) || 0,
          zalo_linked: Boolean(row.zalo_linked),
        });
        result.set(row.assignment_id, list);
      }
    }
    return result;
  }

  /**
   * Tiêu chí 3: lịch completed có check-in trong TOÀN BỘ kỳ [from, to].
   * Không có mốc triển khai và không đọc bằng chứng regex cũ.
   * Dùng đầu ngày kế tiếp làm cận trên để không mất ngày cuối kỳ.
   */
  private async loadMovementEvents(
    saleIds: number[],
    from: string,
    to: string,
  ): Promise<MovementEventRow[]> {
    if (saleIds.length === 0) return [];
    return this.appointmentRepo
      .createQueryBuilder('a')
      .select('a.user_id', 'user_id')
      .addSelect('a.customer_id', 'customer_id')
      .addSelect('a.customer_code', 'customer_code')
      .addSelect('a.checkin_at', 'sent_at')
      .where('a.user_id IN (:...saleIds)', { saleIds: [...new Set(saleIds)] })
      .andWhere(
        "a.status = 'completed' AND a.mapping_status = 'matched' AND a.customer_id IS NOT NULL",
      )
      .andWhere('a.checkin_at >= :from AND a.checkin_at < :until', {
        from: `${from} 00:00:00`,
        until: `${this.shiftDate(to, 1)} 00:00:00`,
      })
      .getRawMany<MovementEventRow>();
  }

  /**
   * Ghép bằng chứng gặp vào map ngày hoạt động. Lịch mới khớp user + customer_id
   * (đã đối chiếu mã/SAP), không fallback theo mã hoặc tin nhắn cũ.
   * Ngày chưa có dòng thì tạo dòng mới với
   * inbound/outbound = 0 và zalo_linked = false (các metric Zalo lọc
   * zalo_linked nên không bị ảnh hưởng; adapter movement_report không gate).
   */
  private mergeMovementReports(
    activity: Map<number, ActivityDayRow[]>,
    rows: AssignmentRow[],
    events: MovementEventRow[],
  ): void {
    if (events.length === 0) return;
    // (user_id | customer identity) -> day -> evidence count
    const counts = new Map<string, Map<string, number>>();
    for (const event of events) {
      if (!event.customer_id) continue;
      const key = `${Number(event.user_id)}|${event.customer_id}`;
      const day =
        event.sent_at instanceof Date
          ? this.fmtDate(event.sent_at)
          : String(event.sent_at ?? '').slice(0, 10);
      if (!day) continue;
      const byDay = counts.get(key) ?? new Map<string, number>();
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
      counts.set(key, byDay);
    }
    for (const row of rows) {
      const byDay = counts.get(`${row.saleId}|${row.customerId}`);
      if (!byDay?.size) continue;
      const days = activity.get(row.assignmentId) ?? [];
      for (const [day, count] of byDay) {
        const existing = days.find((d) => d.stat_date === day);
        if (existing) {
          existing.movement_count = (existing.movement_count ?? 0) + count;
        } else {
          days.push({
            stat_date: day,
            inbound_count: 0,
            outbound_count: 0,
            order_count: 0,
            revenue: 0,
            zalo_linked: false,
            movement_count: count,
          });
        }
      }
      days.sort((a, b) => a.stat_date.localeCompare(b.stat_date));
      activity.set(row.assignmentId, days);
    }
  }

  // ------------------------------------------- gợi ý đơn hàng (tiêu chí 6)

  /**
   * Đơn CHƯA CHỐT trên Zalo của sale × khách trong danh sách của chính sale đó,
   * tạo trong ORDER_SUGGESTION_WINDOW_DAYS ngày gần nhất — nguồn cho tiêu chí 6
   * "Gợi ý đơn hàng" (nhắc sale đốc chốt, kèm tổng giá trị).
   *
   * Liên kết theo ĐÚNG đường của job rollup (`_load_order_counts`):
   * `customer_assignments.sale_id` → `customer_zalo` (is_active, còn account)
   * → `order_details.meta_customer_id`, và đơn phải thuộc chính sale đang xét
   * (`orders.sale_by`) — cột đó là chủ hội thoại/đơn trên Sale Tracker.
   *
   * Loại khỏi danh sách: đơn đã chốt (`completed`), đơn nhu cầu
   * (`demand`/`demand_cared` — không có hàng để đốc chốt), đơn đã xoá
   * (`deleted_at`), đơn sale tự ẩn (`hidden_at` — không còn là việc phải làm)
   * và chat nhóm (`meta_is_group = 0`).
   *
   * Cửa sổ neo vào HÔM NAY (giờ VN) chứ không theo khoảng xem: khoảng quý có
   * `to` là ngày cuối quý (tương lai) nên neo vào đó sẽ ra danh sách rỗng.
   * Chỉ được gọi khi có tiêu chí dùng metric này (`ORDER_SUGGESTION_METRIC`).
   */
  private async loadOrderSuggestions(
    assignments: AssignmentRow[],
  ): Promise<OrderSuggestionBundle> {
    const byAssignment = new Map<number, CustomerOrderSuggestion>();
    const bySale = new Map<number, SaleOrderSuggestion>();
    if (assignments.length === 0) return { byAssignment, bySale };

    const today = this.today();
    const windowFrom = this.shiftDate(
      today,
      -(ORDER_SUGGESTION_WINDOW_DAYS - 1),
    );
    const toExclusive = `${this.shiftDate(today, 1)} 00:00:00`;

    // Mọi sale trong phạm vi đều có ô số liệu (kể cả 0 đơn) — thiếu ô sẽ bị
    // hiểu là "chưa nạp dữ liệu" và trả no_data oan. Từ 27/11/2026, "x/y khách"
    // đếm theo NHÓM MẸ/CON (một nhóm = một khách) và tier đại diện lấy theo MẸ.
    const groupBuckets = groupBySaleGroup(assignments, {
      saleId: (row) => row.saleId,
      groupId: (row) => row.groupId,
      customerId: (row) => row.customerId,
      tier: (row) => row.customerTier,
      isMother: (row) => row.parentCustomerId == null,
    });
    const totalCustomersBySale = new Map<number, number>();
    const totalBySaleTier = new Map<number, SaleTierTotals>();
    const groupTierByKey = new Map<string, 'KEY' | 'NON' | null>();
    const groupKeyByAssignment = new Map<number, string>();
    for (const bucket of groupBuckets) {
      totalCustomersBySale.set(
        bucket.saleId,
        (totalCustomersBySale.get(bucket.saleId) ?? 0) + 1,
      );
      groupTierByKey.set(bucket.key, bucket.tier);
      for (const member of bucket.members) {
        groupKeyByAssignment.set(member.assignmentId, bucket.key);
      }
      const totals = totalBySaleTier.get(bucket.saleId) ?? { key: 0, non: 0 };
      if (bucket.tier === 'KEY') totals.key += 1;
      else if (bucket.tier === 'NON') totals.non += 1;
      totalBySaleTier.set(bucket.saleId, totals);
    }
    const buckets = new Map<number, SaleSuggestionBucket>();
    for (const saleId of totalCustomersBySale.keys()) {
      buckets.set(saleId, {
        ...emptySuggestionBucket(),
        key: emptySuggestionBucket(),
        non: emptySuggestionBucket(),
      });
    }

    // Khách ↔ liên hệ Zalo. Khoá theo (sale, contact) vì zalo_contact_id chỉ
    // duy nhất trong phạm vi một tài khoản Zalo; contact trùng giữa hai dòng
    // phân công của CÙNG sale thì gán về dòng id nhỏ nhất để không đếm 2 lần.
    const assignmentByContact = new Map<string, number>();
    for (let i = 0; i < assignments.length; i += 1000) {
      const chunk = assignments.slice(i, i + 1000);
      const saleOfAssignment = new Map(
        chunk.map((row) => [row.assignmentId, row.saleId]),
      );
      const links = await this.customerZaloRepo.find({
        where: {
          assignment_id: In(chunk.map((row) => row.assignmentId)),
          is_active: true,
        },
        select: ['assignment_id', 'zalo_contact_id'],
      });
      for (const link of links) {
        const saleId = saleOfAssignment.get(link.assignment_id);
        const contact = String(link.zalo_contact_id ?? '').trim();
        if (saleId === undefined || !contact) continue;
        const key = `${saleId}|${contact}`;
        const current = assignmentByContact.get(key);
        if (current === undefined || link.assignment_id < current) {
          assignmentByContact.set(key, link.assignment_id);
        }
      }
    }
    if (assignmentByContact.size === 0) {
      return {
        byAssignment,
        bySale: this.finalizeSaleSuggestions(
          buckets,
          totalCustomersBySale,
          totalBySaleTier,
        ),
      };
    }

    // Đơn chưa chốt trong cửa sổ của các sale trong phạm vi — mỗi dòng
    // order_details là một gợi ý (một sản phẩm khách đang chờ chốt). Gom nhiều
    // sale vào một query (25 sale/lần) thay vì 1 query/sale: báo cáo toàn công
    // ty không bắn hàng chục query; dòng của liên hệ không thuộc danh sách
    // khách bị bỏ ở bước ghép bên dưới.
    const saleIds = [...totalCustomersBySale.keys()];
    for (let i = 0; i < saleIds.length; i += 25) {
      const chunk = saleIds.slice(i, i + 25);
      const rows = await this.orderDetailRepo
        .createQueryBuilder('od')
        .innerJoin(Order, 'o', 'o.id = od.order_id')
        .select('o.id', 'orderId')
        .addSelect('o.sale_by', 'saleId')
        .addSelect('od.meta_customer_id', 'contactId')
        .addSelect('od.unit_price', 'unitPrice')
        .addSelect('od.quantity', 'quantity')
        .addSelect('od.created_at', 'createdAt')
        .where('o.sale_by IN (:...saleIds)', { saleIds: chunk })
        .andWhere('od.meta_customer_id IS NOT NULL')
        .andWhere('od.deleted_at IS NULL')
        .andWhere('od.hidden_at IS NULL')
        .andWhere('od.meta_is_group = 0')
        .andWhere('od.status NOT IN (:...excludedStatuses)', {
          // Đơn nhu cầu không phải "chưa chốt" theo nghĩa bán được: không có
          // hàng để chốt nên không đưa vào gợi ý đốc chốt của sale.
          excludedStatuses: [
            OrderDetailStatus.COMPLETED,
            OrderDetailStatus.DEMAND,
            OrderDetailStatus.DEMAND_CARED,
          ],
        })
        .andWhere('od.created_at >= :windowFrom', {
          windowFrom: `${windowFrom} 00:00:00`,
        })
        .andWhere('od.created_at < :toExclusive', { toExclusive })
        .getRawMany();

      for (const row of rows) {
        const saleId = Number(row.saleId);
        const contact = String(row.contactId ?? '').trim();
        const assignmentId = assignmentByContact.get(`${saleId}|${contact}`);
        // Đơn của liên hệ không nằm trong danh sách khách của sale → bỏ (không
        // phải "khách của sale đó").
        if (assignmentId === undefined) continue;
        const value =
          (Number(row.unitPrice) || 0) * (Number(row.quantity) || 0);
        const day = this.fmtDate(row.createdAt);

        const bucket = buckets.get(saleId) ?? {
          ...emptySuggestionBucket(),
          key: emptySuggestionBucket(),
          non: emptySuggestionBucket(),
        };
        buckets.set(saleId, bucket);
        // Cộng vào ô tổng VÀ ô loại khách theo NHÓM của dòng phân công đã ghép.
        // Nhóm chưa xác định loại chỉ vào ô tổng — cùng luật với `tierBreakdown`
        // của engine (không đoán bừa thành NON).
        const groupKey =
          groupKeyByAssignment.get(assignmentId) ?? `${saleId}|${assignmentId}`;
        const tier = groupTierByKey.get(groupKey) ?? null;
        const targets =
          tier === 'KEY'
            ? [bucket, bucket.key]
            : tier === 'NON'
              ? [bucket, bucket.non]
              : [bucket];
        for (const target of targets) {
          target.count += 1;
          target.totalValue += value;
          target.orderIds.add(Number(row.orderId));
          // Set: nhiều đơn/nhiều thành viên cùng nhóm vẫn chỉ là 1 khách.
          target.groupKeys.add(groupKey);
          if (!target.latest || day > target.latest) target.latest = day;
        }

        const perCustomer = byAssignment.get(assignmentId) ?? {
          count: 0,
          totalValue: 0,
          latestOrderDate: null,
        };
        perCustomer.count += 1;
        perCustomer.totalValue += value;
        if (!perCustomer.latestOrderDate || day > perCustomer.latestOrderDate) {
          perCustomer.latestOrderDate = day;
        }
        byAssignment.set(assignmentId, perCustomer);
      }
    }

    return {
      byAssignment,
      bySale: this.finalizeSaleSuggestions(
        buckets,
        totalCustomersBySale,
        totalBySaleTier,
      ),
    };
  }

  /**
   * Đóng gói bucket thô thành payload trả cho FE: hai con số quản lý cần (tổng
   * số gợi ý + tổng giá trị) kèm "x/y khách", tách thêm KEY / NON để FE hiện
   * ba dòng như các tiêu chí khác.
   */
  private finalizeSaleSuggestions(
    buckets: Map<number, SaleSuggestionBucket>,
    totalCustomersBySale: Map<number, number>,
    totalBySaleTier: Map<number, SaleTierTotals>,
  ): Map<number, SaleOrderSuggestion> {
    const sliceOf = (
      bucket: SuggestionBucket,
      totalCustomers: number,
    ): OrderSuggestionTierSlice => ({
      count: bucket.count,
      totalValue: roundTo(bucket.totalValue, 2),
      latestOrderDate: bucket.latest,
      orderCount: bucket.orderIds.size,
      customersWithOrders: bucket.groupKeys.size,
      totalCustomers,
    });
    const bySale = new Map<number, SaleOrderSuggestion>();
    for (const [saleId, bucket] of buckets) {
      const tierTotals = totalBySaleTier.get(saleId) ?? { key: 0, non: 0 };
      bySale.set(saleId, {
        count: bucket.count,
        totalValue: roundTo(bucket.totalValue, 2),
        latestOrderDate: bucket.latest,
        orderCount: bucket.orderIds.size,
        customersWithOrders: bucket.groupKeys.size,
        totalCustomers: totalCustomersBySale.get(saleId) ?? 0,
        windowDays: ORDER_SUGGESTION_WINDOW_DAYS,
        byTier: {
          key: sliceOf(bucket.key, tierTotals.key),
          non: sliceOf(bucket.non, tierTotals.non),
        },
      });
    }
    return bySale;
  }

  /**
   * Thông tin sale cần cho báo cáo: tên hiển thị, trạng thái Zalo, MÃ NHÂN VIÊN
   * (để nối bảng tra NKM) và phòng ban (để gom nhóm QL Nhóm / QL KD). Chỉ trả
   * phòng ban CÓ server_ip — phòng không có IP không quét KPI được nên không
   * thuộc báo cáo này.
   */
  private async loadSaleInfos(saleIds: number[]): Promise<
    Map<
      number,
      {
        fullName: string;
        zaloLinked: boolean;
        employeeCode: string | null;
        isTelesale: boolean;
        isSaleAdmin: boolean;
        departments: { slug: string; name: string }[];
      }
    >
  > {
    const result = new Map<
      number,
      {
        fullName: string;
        zaloLinked: boolean;
        employeeCode: string | null;
        isTelesale: boolean;
        isSaleAdmin: boolean;
        departments: { slug: string; name: string }[];
      }
    >();
    if (saleIds.length === 0) return result;
    const users = await this.userRepo
      .createQueryBuilder('user')
      .leftJoinAndSelect('user.departments', 'dept')
      .where('user.id IN (:...ids)', { ids: [...new Set(saleIds)] })
      .andWhere('user.deletedAt IS NULL')
      .select([
        'user.id',
        'user.fullName',
        'user.zaloLinkStatus',
        'user.employeeCode',
        'user.isTelesale',
        'user.isSaleAdmin',
      ])
      .addSelect(['dept.id', 'dept.slug', 'dept.name', 'dept.server_ip'])
      .getMany();
    for (const user of users) {
      result.set(user.id, {
        fullName: user.fullName ?? `User #${user.id}`,
        zaloLinked: Number(user.zaloLinkStatus) === 1,
        employeeCode: user.employeeCode ?? null,
        isTelesale: user.isTelesale === true,
        isSaleAdmin: user.isSaleAdmin === true,
        // Chỉ giữ phòng ban có server_ip — phòng không có IP (vd "Chiến
        // dịch") không phải phòng KPI, xuất hiện trong response chỉ gây thừa
        departments: (user.departments ?? [])
          .filter((dept: any) => !!dept.server_ip)
          .map((dept: any) => ({
            slug: dept.slug,
            name: dept.name,
          })),
      });
    }
    return result;
  }

  private async loadDefinitions(): Promise<KpiDefinition[]> {
    return this.definitionRepo.find({
      where: { is_active: true },
      order: { team_group: 'ASC', sort_order: 'ASC' },
    });
  }

  private monthsInRange(from: string, to: string): string[] {
    const months = new Set<string>();
    const cursor = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    while (cursor <= end) {
      months.add(cursor.toISOString().slice(0, 7));
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
    return [...months];
  }

  /** Chỉ tiêu theo (sale_id, customer_id, criterion_key) của các tháng trong khoảng. */
  private async loadTargets(
    saleIds: number[],
    criterionKeys: string[],
    months: string[],
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (
      saleIds.length === 0 ||
      criterionKeys.length === 0 ||
      months.length === 0
    ) {
      return result;
    }
    const rows = await this.targetRepo.find({
      where: {
        sale_id: In([...new Set(saleIds)]),
        criterion_key: In(criterionKeys),
        period_month: In(months),
      },
    });
    for (const row of rows) {
      result.set(
        `${row.sale_id}|${row.customer_id}|${row.criterion_key}`,
        Number(row.target_value),
      );
    }
    return result;
  }

  /**
   * Target gặp khách theo TỪNG SALE (`kpi_visit_targets`) cho kỳ báo cáo.
   *
   * Cùng một tiêu chí `support_khach` dùng cho cả KPI Customer và trang Tiến
   * độ gặp khách: dòng target riêng của sale phải áp cho cả hai. Chỉ nhận
   * `customer_tier='ALL'` và đúng `target_type` với `scoring_mode`
   * (binary → count, ratio → percent); lệch loại thì bỏ qua để không chấm sai.
   */
  private async loadVisitTargetValues(
    saleIds: number[],
    from: string,
    to: string,
    quarter: FiscalQuarter | null,
    scoringMode: ScoringMode,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (saleIds.length === 0) return result;
    let periodType: KpiVisitTargetPeriod;
    let periodKey: string;
    if (quarter) {
      periodType = KpiVisitTargetPeriod.QUARTER;
      periodKey = `${quarter.fiscalYear}-Q${quarter.quarter}`;
    } else if (from.slice(0, 7) === to.slice(0, 7)) {
      periodType = KpiVisitTargetPeriod.MONTH;
      periodKey = from.slice(0, 7);
    } else {
      // Khoảng không trọn tháng/quý → không có target per-sale rõ ràng.
      return result;
    }
    const rows = await this.visitTargetRepo.find({
      where: {
        sale_id: In([...new Set(saleIds)]),
        period_type: periodType,
        period_key: periodKey,
        customer_tier: KpiVisitTargetTier.ALL,
        target_type:
          scoringMode === ScoringMode.BINARY
            ? KpiVisitTargetType.COUNT
            : KpiVisitTargetType.PERCENT,
      },
    });
    for (const row of rows) {
      result.set(row.sale_id, Number(row.target_value));
    }
    return result;
  }

  /**
   * Ghi đè thủ công theo (sale_id, customer_id, criterion_key, period_month).
   * `customer_id = 0` là ghi đè CẢ DANH SÁCH của sale — mạnh nhất, áp cho mọi
   * khách; >0 là ghi đè riêng từng khách. Chỉ áp cho 2 tiêu chí hành vi
   * (service API chặn key khác trước khi vào bảng).
   */
  private async loadOverrides(
    saleIds: number[],
    criterionKeys: string[],
    months: string[],
  ): Promise<Map<string, KpiCriterionOverride>> {
    const result = new Map<string, KpiCriterionOverride>();
    if (
      saleIds.length === 0 ||
      criterionKeys.length === 0 ||
      months.length === 0
    ) {
      return result;
    }
    const rows = await this.overrideRepo.find({
      where: {
        sale_id: In([...new Set(saleIds)]),
        criterion_key: In(criterionKeys),
        period_month: In(months),
      },
    });
    for (const row of rows) {
      result.set(
        `${row.sale_id}|${row.customer_id}|${row.criterion_key}|${row.period_month}`,
        row,
      );
    }
    return result;
  }

  /**
   * Số dư công nợ hiện tại của từng khách — nguồn cho metric `debt_balance`
   * (adapter Debt đọc thẳng module công nợ, thiết kế mục 5.1.6).
   *
   * Khớp theo `debts.customer_raw_code` (file công nợ ghi cột "Mã đối tác" =
   * mã SAP) trước, không có SAP thì thử mã khách; chỉ tính khoản CHƯA THANH
   * TOÁN (`status <> 'paid'`, `deleted_at IS NULL` mặc dù TypeORM không tự lọc
   * khi dùng QueryBuilder). Khách không định danh được (không có mã nào) →
   * `null` → chấm điểm trả no_data; khớp được nhưng không có khoản nợ → 0.
   *
   * Đây là giá trị ĐIỂM THEO THỜI GIAN (hạn mức/tồn công nợ không chia ngày),
   * không phụ thuộc khoảng `from`–`to` của báo cáo.
   */
  private async loadDebtBalances(
    rows: AssignmentRow[],
  ): Promise<Map<number, number | null>> {
    const result = new Map<number, number | null>();
    if (rows.length === 0) return result;

    const codes = [
      ...new Set(
        rows.flatMap((r) => [r.sapCode, r.customerCode]).filter(Boolean),
      ),
    ];
    const byCode = new Map<string, number>();
    for (let i = 0; i < codes.length; i += 500) {
      const chunk = codes.slice(i, i + 500);
      const raw = await this.debtRepo
        .createQueryBuilder('d')
        .select('d.customer_raw_code', 'code')
        .addSelect('SUM(d.remaining)', 'total')
        .where('d.deleted_at IS NULL')
        .andWhere('d.status <> :paid', { paid: DebtStatus.PAID })
        .andWhere('d.customer_raw_code IN (:...codes)', { codes: chunk })
        .groupBy('d.customer_raw_code')
        .getRawMany();
      for (const row of raw) {
        byCode.set(String(row.code), Number(row.total || 0));
      }
    }

    for (const row of rows) {
      if (row.sapCode && byCode.has(row.sapCode)) {
        result.set(row.customerId, byCode.get(row.sapCode) as number);
      } else if (row.customerCode && byCode.has(row.customerCode)) {
        result.set(row.customerId, byCode.get(row.customerCode) as number);
      } else if (!row.sapCode && !row.customerCode) {
        result.set(row.customerId, null);
      } else {
        result.set(row.customerId, 0);
      }
    }
    return result;
  }

  // ------------------------------------------------- doanh thu (API NKM)

  /**
   * Khoảng xem của báo cáo:
   *
   * - `fiscal_year` + `quarter` → khoảng = ĐÚNG QUÝ TÀI CHÍNH đó (mặc định là
   *   quý hiện tại) — nơi duy nhất có target, % đạt và kết luận đạt/không đạt.
   * - `from`/`to` → khoảng tuỳ chọn (tuần, tháng...). Nếu khoảng đó trọn một
   *   quý thì vẫn so được chỉ tiêu; không thì chỉ báo doanh thu thực.
   *
   * Thứ tự ưu tiên là chuẩn mực của lead: "target cốt lõi là target theo quý".
   */
  private resolveWindow(query: any): KpiWindow {
    const hasYear =
      query.fiscal_year !== undefined &&
      query.fiscal_year !== null &&
      query.fiscal_year !== '';
    const hasQuarter =
      query.quarter !== undefined &&
      query.quarter !== null &&
      query.quarter !== '';
    if (hasYear !== hasQuarter) {
      throw new BadRequestException(
        'fiscal_year và quarter phải đi cùng nhau (hoặc không truyền cái nào)',
      );
    }
    if (hasYear) {
      const range = fiscalQuarterRange(
        Number(query.fiscal_year),
        Number(query.quarter),
      );
      if (!range) {
        throw new BadRequestException(
          `fiscal_year/quarter không hợp lệ: ${query.fiscal_year}/${query.quarter}`,
        );
      }
      return {
        from: range.from,
        to: range.to,
        quarter: range,
        isWholeQuarter: true,
      };
    }

    const isDate = (value: unknown): value is string =>
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    const today = vnToday();
    const from = isDate(query.from) ? query.from : undefined;
    const to = isDate(query.to) ? query.to : undefined;
    // Thiếu một đầu thì giữ luật cũ: chỉ có `to` → mặc định 30 ngày trước đó
    const start = from ?? (to ? shiftDateStr(to, -30) : undefined);
    const end = to ?? (from ? today : undefined);
    if (start && end) {
      if (start > end) {
        throw new BadRequestException('from phải nhỏ hơn hoặc bằng to');
      }
      const quarter = fiscalQuarterCovering(start, end);
      return {
        from: start,
        to: end,
        quarter,
        isWholeQuarter: quarter != null,
      };
    }
    // Không khoanh gì → mặc định quý tài chính hiện tại
    const current = currentFiscalQuarter(today);
    return {
      from: current.from,
      to: current.to,
      quarter: current,
      isWholeQuarter: true,
    };
  }

  /**
   * Doanh thu trong kỳ của từng khách, theo từng sale — nạp MỘT lần cho cả báo
   * cáo.
   *
   * Nối ba bước: `users.employee_code` → `nkm_sale_map.employee_code` →
   * `nkm_sale_map.slp_code` → `customer_revenue_daily.slp_code`. Mã khách tra
   * theo `customer_code` (đúng như CardCode API trả về). Khách do nhiều sale
   * cùng quản lý thì mỗi sale chỉ lấy phần phiếu do mình bán — không đếm trùng.
   */
  private async loadRevenue(
    assignments: AssignmentRow[],
    saleInfos: Map<number, { employeeCode: string | null }>,
    from: string,
    to: string,
  ): Promise<{
    byAssignment: Map<number, CustomerRevenueAmount>;
    bySale: Map<number, RevenueCustomerInput[]>;
    /** Sale không tra được mã nhân viên NKM — chưa nạp bảng tra mã. */
    salesWithoutMapping: Set<number>;
  }> {
    const byAssignment = new Map<number, CustomerRevenueAmount>();
    const bySale = new Map<number, RevenueCustomerInput[]>();
    const salesWithoutMapping = new Set<number>();
    if (assignments.length === 0) {
      return { byAssignment, bySale, salesWithoutMapping };
    }

    const { slpCodesOf, allSlp } = await this.resolveSlpCodes(
      assignments,
      saleInfos,
      salesWithoutMapping,
    );

    // (slp_code|mã khách) → tổng phiếu + doanh số trong kỳ
    const totals = new Map<string, CustomerRevenueAmount>();
    const codes = [...allSlp];
    for (let i = 0; i < codes.length; i += 200) {
      const chunk = codes.slice(i, i + 200);
      const rows = await this.revenueRepo
        .createQueryBuilder('r')
        .select('r.slp_code', 'slpCode')
        .addSelect('r.customer_code', 'customerCode')
        .addSelect('SUM(r.quantity)', 'quantity')
        .addSelect('SUM(r.line_total)', 'lineTotal')
        .where('r.slp_code IN (:...slp)', { slp: chunk })
        .andWhere('r.stat_date >= :from', { from })
        .andWhere('r.stat_date <= :to', { to })
        .groupBy('r.slp_code')
        .addGroupBy('r.customer_code')
        .getRawMany<{
          slpCode: number;
          customerCode: string;
          quantity: string;
          lineTotal: string;
        }>();
      for (const row of rows) {
        totals.set(`${row.slpCode}|${String(row.customerCode)}`, {
          quantity: Number(row.quantity) || 0,
          lineTotal: Number(row.lineTotal) || 0,
        });
      }
    }

    for (const row of assignments) {
      const codes = slpCodesOf.get(row.saleId) ?? [];
      let quantity = 0;
      let lineTotal = 0;
      for (const slp of codes) {
        const found = totals.get(`${slp}|${row.customerCode}`);
        if (found) {
          quantity += found.quantity;
          lineTotal += found.lineTotal;
        }
      }
      byAssignment.set(row.assignmentId, { quantity, lineTotal });
      const list = bySale.get(row.saleId) ?? [];
      list.push({
        customerId: row.customerId,
        tier: row.customerTier,
        quantity,
        lineTotal,
      });
      bySale.set(row.saleId, list);
    }
    return { byAssignment, bySale, salesWithoutMapping };
  }

  /**
   * Tra cặp (sale → slp_code) từ bảng tra mã NKM. Tách riêng để nạp doanh
   * số nhiều kỳ (kỳ hiện tại + kỳ trước) chỉ tra bảng tra mã MỘT lần.
   */
  private async resolveSlpCodes(
    assignments: AssignmentRow[],
    saleInfos: Map<number, { employeeCode: string | null }>,
    salesWithoutMapping: Set<number>,
  ): Promise<{
    slpCodesOf: Map<number, number[]>;
    allSlp: Set<number>;
  }> {
    const saleMap = await this.saleMapRepo.find({
      where: { is_active: true },
      select: ['slp_code', 'employee_code'],
    });
    const slpByEmployeeCode = new Map<string, number[]>();
    for (const row of saleMap) {
      const list = slpByEmployeeCode.get(row.employee_code) ?? [];
      list.push(row.slp_code);
      slpByEmployeeCode.set(row.employee_code, list);
    }

    const slpCodesOf = new Map<number, number[]>();
    const allSlp = new Set<number>();
    for (const row of assignments) {
      const employeeCode = saleInfos.get(row.saleId)?.employeeCode ?? null;
      const codes = employeeCode
        ? (slpByEmployeeCode.get(employeeCode) ?? [])
        : [];
      slpCodesOf.set(row.saleId, codes);
      codes.forEach((code) => allSlp.add(code));
      if (codes.length === 0) salesWithoutMapping.add(row.saleId);
    }
    return { slpCodesOf, allSlp };
  }

  /**
   * Doanh số kỳ hiện tại + kỳ trước cho từng khách — nguồn của nhóm gợi ý
   * doanh số (rơi doanh số / chưa có doanh số).
   *
   * Trả `null` cho khách thuộc sale CHƯA tra được mã nhân viên NKM: không có
   * dữ liệu ≠ doanh số bằng 0, tuyệt đối không báo "chưa có doanh số" oan.
   */
  private async loadSuggestionRevenue(
    assignments: AssignmentRow[],
    saleInfos: Map<number, { employeeCode: string | null }>,
    currentFrom: string,
    currentTo: string,
    previousFrom: string,
    previousTo: string,
  ): Promise<Map<number, SuggestionRevenueContext>> {
    const result = new Map<number, SuggestionRevenueContext>();
    if (assignments.length === 0) return result;
    const salesWithoutMapping = new Set<number>();
    const { slpCodesOf, allSlp } = await this.resolveSlpCodes(
      assignments,
      saleInfos,
      salesWithoutMapping,
    );
    const load = async (from: string, to: string) => {
      const totals = new Map<string, CustomerRevenueAmount>();
      const codes = [...allSlp];
      for (let i = 0; i < codes.length; i += 200) {
        const chunk = codes.slice(i, i + 200);
        const rows = await this.revenueRepo
          .createQueryBuilder('r')
          .select('r.slp_code', 'slpCode')
          .addSelect('r.customer_code', 'customerCode')
          .addSelect('SUM(r.line_total)', 'lineTotal')
          .where('r.slp_code IN (:...slp)', { slp: chunk })
          .andWhere('r.stat_date >= :from', { from })
          .andWhere('r.stat_date <= :to', { to })
          .groupBy('r.slp_code')
          .addGroupBy('r.customer_code')
          .getRawMany<{
            slpCode: number;
            customerCode: string;
            lineTotal: string;
          }>();
        for (const row of rows) {
          totals.set(`${row.slpCode}|${String(row.customerCode)}`, {
            quantity: 0,
            lineTotal: Number(row.lineTotal) || 0,
          });
        }
      }
      return totals;
    };
    const [currentTotals, previousTotals] = await Promise.all([
      load(currentFrom, currentTo),
      load(previousFrom, previousTo),
    ]);
    for (const row of assignments) {
      if (salesWithoutMapping.has(row.saleId)) {
        result.set(row.assignmentId, { current: null, previous: null });
        continue;
      }
      const codes = slpCodesOf.get(row.saleId) ?? [];
      let current = 0;
      let previous = 0;
      for (const slp of codes) {
        current +=
          currentTotals.get(`${slp}|${row.customerCode}`)?.lineTotal ?? 0;
        previous +=
          previousTotals.get(`${slp}|${row.customerCode}`)?.lineTotal ?? 0;
      }
      result.set(row.assignmentId, { current, previous });
    }
    return result;
  }

  /**
   * Gộp doanh số kỳ hiện tại/kỳ trước theo nhóm MẸ/CON (cùng sale) để gợi ý
   * "KEY rơi doanh số / chưa có doanh số" không báo oan cho CON khi MẸ đã mua.
   *
   * Dedupe theo customerId (một khách nhiều phòng ban) và chỉ cộng các giá trị
   * không null; nhóm toàn null vẫn null = không có dữ liệu.
   */
  private groupSuggestionRevenue(
    assignments: AssignmentRow[],
    revenue: Map<number, SuggestionRevenueContext> | undefined,
  ): Map<number, SuggestionRevenueContext> | undefined {
    if (!revenue) return undefined;
    const groups = new Map<
      string,
      {
        customerIds: Set<number>;
        current: number | null;
        previous: number | null;
      }
    >();
    for (const row of assignments) {
      const key = `${row.saleId}|${row.groupId}`;
      const group = groups.get(key) ?? {
        customerIds: new Set<number>(),
        current: null,
        previous: null,
      };
      if (!group.customerIds.has(row.customerId)) {
        group.customerIds.add(row.customerId);
        const context = revenue.get(row.assignmentId);
        if (context?.current != null) {
          group.current = (group.current ?? 0) + context.current;
        }
        if (context?.previous != null) {
          group.previous = (group.previous ?? 0) + context.previous;
        }
      }
      groups.set(key, group);
    }
    const result = new Map<number, SuggestionRevenueContext>();
    for (const row of assignments) {
      const group = groups.get(`${row.saleId}|${row.groupId}`);
      if (!group) continue;
      result.set(row.assignmentId, {
        current: group.current,
        previous: group.previous,
      });
    }
    return result;
  }

  /** Ngày dữ liệu hoạt động mới nhất trong tập đã nạp — độ tươi dữ liệu. */
  private lastActivityDate(
    activity: Map<number, ActivityDayRow[]>,
  ): string | null {
    let latest: string | null = null;
    for (const [, days] of activity) {
      for (const day of days) {
        if (!latest || day.stat_date > latest) latest = day.stat_date;
      }
    }
    return latest;
  }

  /** Chỉ tiêu quý của từng sale — cả hai tiêu chí doanh số dùng chung. */
  private async loadQuarterTargets(
    slpCodes: number[],
    quarter: FiscalQuarter,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (slpCodes.length === 0) return result;
    const rows = await this.quarterTargetRepo.find({
      where: {
        slp_code: In([...new Set(slpCodes)]),
        fiscal_year: quarter.fiscalYear,
        quarter: quarter.quarter,
      },
    });
    for (const row of rows) {
      result.set(row.slp_code, Number(row.target_value) || 0);
    }
    return result;
  }

  /**
   * Chỉ tiêu cấp NHÓM do người quản lý nhập tay. Không có dòng thì nhóm lấy
   * TỔNG chỉ tiêu quý của các sale trong phòng — API quý chỉ có target theo
   * sale nên đây là cách chia mặc định, có dòng thì dùng dòng nhập tay.
   */
  private async loadDeptTargets(
    deptSlugs: string[],
    quarter: FiscalQuarter,
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (deptSlugs.length === 0) return result;
    const rows = await this.deptTargetRepo.find({
      where: {
        dept_slug: In([...new Set(deptSlugs)]),
        fiscal_year: quarter.fiscalYear,
        quarter: quarter.quarter,
      },
    });
    for (const row of rows) {
      result.set(row.dept_slug, Number(row.target_value) || 0);
    }
    return result;
  }

  /** Ngày chưa chốt (hôm nay) trong khoảng xem — FE hiện nhãn "tạm tính". */
  private async loadProvisionalDates(
    slpCodes: number[],
    from: string,
    to: string,
  ): Promise<string[]> {
    if (slpCodes.length === 0) return [];
    const rows = await this.revenueRepo
      .createQueryBuilder('r')
      .select('DISTINCT r.stat_date', 'stat_date')
      .where('r.slp_code IN (:...slp)', { slp: [...new Set(slpCodes)] })
      .andWhere('r.stat_date >= :from', { from })
      .andWhere('r.stat_date <= :to', { to })
      .andWhere('r.is_provisional = 1')
      .getRawMany<{ stat_date: string | Date }>();
    return rows
      .map((row) =>
        row.stat_date instanceof Date
          ? row.stat_date.toISOString().slice(0, 10)
          : String(row.stat_date).slice(0, 10),
      )
      .sort();
  }

  // ------------------------------------------------------- dữ liệu chấm

  /** Tra override theo tháng; báo cáo lấy override của tháng nằm trong cửa sổ. */
  private findOverride(
    overrides: Map<string, KpiCriterionOverride>,
    saleId: number,
    customerId: number,
    criterionKey: string,
    months: string[],
  ): KpiCriterionOverride | undefined {
    for (const month of months) {
      const found = overrides.get(
        `${saleId}|${customerId}|${criterionKey}|${month}`,
      );
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Ghi đè 1 ô KHÁCH: ép về "chưa đạt". `force` = ghi đè cấp sale (ép kể cả
   * khi engine đã fail). Chỉ HẠ — trả true khi thực sự đổi kết quả (để trừ
   * vào x/y đầu bảng cấp sale).
   */
  private applyCustomerOverride(
    criterion: CustomerCriterion,
    override: KpiCriterionOverride | undefined,
    force = false,
  ): boolean {
    if (!override) return false;
    if (!force && criterion.status === 'fail') return false;
    const changed = criterion.status !== 'fail';
    criterion.status = 'fail';
    criterion.actualValue = 0;
    if (changed) {
      criterion.overridden = true;
      criterion.overrideReason = override.reason;
    }
    return changed;
  }

  /** Ghi đè CẢ TIÊU CHÍ của sale: đầu bảng về "Không đạt (ghi đè)", x = 0. */
  private applySaleOverride(
    criterion: SaleCriterion,
    override: KpiCriterionOverride | undefined,
  ): void {
    if (!override) return;
    const changed = criterion.status !== 'fail';
    criterion.status = 'fail';
    criterion.numerator = 0;
    criterion.passedCriteria = 0;
    // Ô "đạt x/y" tách KEY/NON phải hạ theo, nếu không FE hiện ba dòng mâu
    // thuẫn nhau. Số liệu thô (đếm/tiền) giữ nguyên — ghi đè là kết luận
    // đạt/không đạt, không phải xoá dữ liệu.
    if (criterion.byTier) {
      criterion.byTier.key.passed = 0;
      criterion.byTier.non.passed = 0;
    }
    if (changed) {
      criterion.overridden = true;
      criterion.overrideReason = override.reason;
    }
  }

  /** Ghi đè làm hạ MỘT khách: trừ vào ô "đạt" của đúng loại khách đó. */
  private demoteTierProgress(
    criterion: SaleCriterion,
    tier: string | null | undefined,
  ): void {
    const normalized = normalizedTier(tier);
    if (!normalized || !criterion.byTier) return;
    const bucket =
      normalized === 'KEY' ? criterion.byTier.key : criterion.byTier.non;
    bucket.passed = Math.max(0, bucket.passed - 1);
  }

  private buildScoredData(
    assignments: AssignmentRow[],
    activity: Map<number, ActivityDayRow[]>,
    targets: Map<string, number>,
    /** Target gặp khách riêng từng sale (`kpi_visit_targets`, tier ALL). */
    visitTargets: Map<number, number>,
    definitions: KpiDefinition[],
    saleInfos: Map<
      number,
      {
        fullName: string;
        zaloLinked: boolean;
        employeeCode: string | null;
        isTelesale: boolean;
        isSaleAdmin: boolean;
        departments: { slug: string; name: string }[];
      }
    >,
    fromDate: string,
    /** Ngày cuối khoảng xem — dùng để biết khoảng xem có chạm tới hôm nay. */
    toDate: string,
    months: string[],
    debtBalances: Map<number, number | null>,
    overrides: Map<string, KpiCriterionOverride>,
    revenue?: {
      byAssignment: Map<number, CustomerRevenueAmount>;
      bySale: Map<number, RevenueCustomerInput[]>;
      /** Chỉ tiêu quý của từng sale (null = chưa đồng bộ được). */
      quarterTargetBySale: Map<number, number | null>;
      quarter: FiscalQuarter | null;
      /** Sale chưa tra được mã nhân viên NKM. */
      salesWithoutMapping: Set<number>;
    },
    orderSuggestions?: OrderSuggestionBundle,
    /** Doanh số kỳ hiện tại + kỳ trước — nguồn cho nhóm gợi ý doanh số. */
    suggestionRevenue?: Map<number, SuggestionRevenueContext>,
    appointmentReasons = new Map<number, string>(),
    slaCounts = new Map<number, number>(),
  ) {
    const customersBySale = new Map<number, AssignmentRow[]>();
    for (const row of assignments) {
      const list = customersBySale.get(row.saleId) ?? [];
      list.push(row);
      customersBySale.set(row.saleId, list);
    }

    // Doanh thu RIÊNG của assignment. `undefined` = chưa đồng bộ được NKM /
    // sale chưa map mã — khác với "khách không mua gì" ({quantity: 0}).
    const revenueForRow = (
      row: AssignmentRow,
    ):
      | { tier: string | null; quantity: number; lineTotal: number }
      | undefined => {
      if (!revenue || revenue.salesWithoutMapping.has(row.saleId)) {
        return undefined;
      }
      const found = revenue.byAssignment.get(row.assignmentId);
      return {
        tier: row.customerTier,
        quantity: found?.quantity ?? 0,
        lineTotal: found?.lineTotal ?? 0,
      };
    };

    // ── Bằng chứng nhóm MẸ/CON, tính MỘT lần cho mỗi (sale, nhóm) ──
    // Dựng khi nhóm có >1 dòng phân công hoặc có dòng CON. Cùng một khách bị
    // gán nhiều phòng trong cùng sale cũng là một nhóm: gộp activity/lịch hẹn
    // thay vì chấm lệch nhau tuỳ dòng. Khách đứng riêng 1 dòng giữ nguyên.
    const groupMembersBySale = new Map<string, AssignmentRow[]>();
    for (const [saleId, saleCustomers] of customersBySale) {
      for (const row of saleCustomers) {
        const key = `${saleId}|${row.groupId}`;
        const list = groupMembersBySale.get(key) ?? [];
        list.push(row);
        groupMembersBySale.set(key, list);
      }
    }
    const groupEvidenceBySale = new Map<string, GroupEvidence>();
    for (const [key, members] of groupMembersBySale) {
      const hasChild = members.some((row) => row.parentCustomerId != null);
      // Nhóm >1 dòng phân công cũng gộp bằng chứng: cùng một khách ở 2 phòng
      // ban trong một sale là MỘT khách — không được lấy bằng chứng nửa này
      // nửa kia tuỳ dòng đại diện.
      if (members.length <= 1 && !hasChild) continue;
      const inputs: GroupMemberEvidenceInput[] = members.map((row) => ({
        customerId: row.customerId,
        tier: row.customerTier,
        days: activity.get(row.assignmentId) ?? [],
        revenue: revenueForRow(row),
        openOrders:
          orderSuggestions?.byAssignment.get(row.assignmentId) ?? null,
        debtBalance: debtBalances.get(row.customerId) ?? null,
        appointmentReason: appointmentReasons.get(row.assignmentId),
      }));
      groupEvidenceBySale.set(key, buildGroupEvidence(inputs));
    }

    const evidenceFor = (row: AssignmentRow) =>
      groupEvidenceBySale.get(`${row.saleId}|${row.groupId}`);
    const evidenceDays = (row: AssignmentRow): ActivityDayRow[] =>
      evidenceFor(row)?.days ?? activity.get(row.assignmentId) ?? [];
    const evidenceDebt = (row: AssignmentRow): number | null => {
      const evidence = evidenceFor(row);
      return evidence
        ? evidence.debtBalance
        : (debtBalances.get(row.customerId) ?? null);
    };
    const evidenceOpenOrders = (row: AssignmentRow) => {
      const evidence = evidenceFor(row);
      return evidence
        ? (evidence.openOrders ?? null)
        : (orderSuggestions?.byAssignment.get(row.assignmentId) ?? null);
    };
    const evidenceAppointmentReason = (
      row: AssignmentRow,
    ): string | undefined => {
      const evidence = evidenceFor(row);
      // Có evidence + reason undefined = ít nhất một thành viên có dữ liệu
      // lịch hẹn → cả nhóm chấm được, KHÔNG fallback lý do riêng của CON.
      return evidence
        ? evidence.appointmentReason
        : appointmentReasons.get(row.assignmentId);
    };
    const revenueWithGroupFor = (row: AssignmentRow) => {
      const own = revenueData(revenue, revenueForRow(row));
      if (!own) return undefined;
      const evidence = evidenceFor(row);
      const tier = (own.tier ?? '').toUpperCase();
      const reached =
        tier === 'KEY'
          ? evidence?.revenue.keyReached
          : tier === 'NON'
            ? evidence?.revenue.nonReached
            : undefined;
      return {
        ...own,
        reached,
        groupQuantity: evidence?.revenue.quantity ?? own.quantity,
        groupLineTotal: evidence?.revenue.lineTotal ?? own.lineTotal,
      };
    };
    const groupRevenueFor = (row: AssignmentRow) => {
      const own = revenueForRow(row);
      const evidence = evidenceFor(row);
      if (!own && !evidence) return null;
      return {
        quantity: evidence?.revenue.quantity ?? own?.quantity ?? 0,
        lineTotal: evidence?.revenue.lineTotal ?? own?.lineTotal ?? 0,
        hasRevenue: evidence?.revenue.hasRevenue ?? (own?.quantity ?? 0) > 0,
      };
    };
    const revenueStatusFor = (
      row: AssignmentRow,
    ): 'has_revenue' | 'no_revenue' | 'no_data' => {
      const own = revenueForRow(row);
      if (!own) return 'no_data';
      const evidence = evidenceFor(row);
      const tier = (own.tier ?? '').toUpperCase();
      const reached =
        tier === 'KEY'
          ? evidence?.revenue.keyReached
          : tier === 'NON'
            ? evidence?.revenue.nonReached
            : undefined;
      return (reached ?? own.quantity > 0) ? 'has_revenue' : 'no_revenue';
    };

    const scored = new Map<
      number,
      {
        saleName: string;
        zaloLinked: boolean;
        employeeCode: string | null;
        /** Flag telesale — overview trả kèm để admin bật/tắt ngay trên bảng. */
        isTelesale: boolean;
        isSaleAdmin: boolean;
        departments: { slug: string; name: string }[];
        criteria: SaleCriterion[];
        /** Key tiêu chí gặp khách (metric movement_report) để map cột pivot. */
        movementKey: string | null;
        customers: {
          row: AssignmentRow;
          zaloLinked: boolean;
          tierSummary: CustomerTierSummary;
          criteria: CustomerCriterion[];
          totals: {
            inbound: number;
            outbound: number;
            orders: number;
            revenue: number;
          };
          /** 'has_revenue' khi khách có phát sinh NKM trong kỳ (≥1 phiếu). */
          revenueStatus: 'has_revenue' | 'no_revenue' | 'no_data';
        }[];
      }
    >();

    for (const [saleId, saleCustomers] of customersBySale) {
      const saleInfo = saleInfos.get(saleId);
      const saleCriteria: SaleCriterion[] = [];
      // Gợi ý "hôm nay nên liên lạc khách nào" (TC5) gắn thẳng vào ô của từng
      // khách để FE hiện câu gợi ý trên dòng, khỏi gọi thêm /suggestions. Chỉ
      // tính khi khoảng xem CHẠM TỚI HÔM NAY: gợi ý luôn neo theo ngày hiện tại,
      // gắn vào một khoảng xem trong quá khứ sẽ sai (báo cáo tuần cũ hiện việc
      // của hôm nay). Khoá theo assignmentId — cùng quy tắc với cả báo cáo.
      //
      // TC5 chỉ chấm nhóm gợi ý CHĂM SÓC (chưa phản hồi / bỏ bê). Gợi ý doanh
      // số (KEY rơi doanh số, KEY chưa có doanh số) vẫn hiện ở màn /suggestions
      // nhưng không gắn vào ô TC5 và không làm trượt tiêu chí.
      const pendingSuggestions =
        toDate >= this.today() &&
        definitions.some(
          (definition) => definition.metric === SUGGESTION_ACK_METRIC,
        )
          ? new Map<number, CustomerSuggestion | null>(
              saleCustomers.map((row) => {
                const suggestion = this.suggestForCustomer(
                  row,
                  activity.get(row.assignmentId) ?? [],
                  this.today(),
                  suggestionRevenue?.get(row.assignmentId),
                );
                return [
                  row.assignmentId,
                  suggestion && isCareSuggestionReason(suggestion.reason)
                    ? suggestion
                    : null,
                ];
              }),
            )
          : undefined;
      const customerRows: {
        row: AssignmentRow;
        zaloLinked: boolean;
        tierSummary: CustomerTierSummary;
        criteria: CustomerCriterion[];
        totals: {
          inbound: number;
          outbound: number;
          /** Đơn luồng Zalo (rollup ghi). */
          orders: number;
          revenue: number;
          /** Số phiếu NKM — cùng nguồn với revenue, xem chú thích ở chỗ push. */
          nkmQuantity: number;
        };
        revenueStatus: 'has_revenue' | 'no_revenue' | 'no_data';
        /** Doanh số cả nhóm (hiển thị "DS nhóm"); `totals.revenue` vẫn riêng khách. */
        groupRevenue: {
          quantity: number;
          lineTotal: number;
          hasRevenue: boolean;
        } | null;
      }[] = [];
      // Doanh thu cấp sale: giữ số tiền/số phiếu của từng dòng, thêm cờ
      // `reached` theo nhóm cùng tier để "Khách KEY x/y" tính cả CON nhờ MẸ.
      const groupIdByCustomerId = new Map<number, number>();
      const motherByCustomerId = new Map<number, boolean>();
      for (const row of saleCustomers) {
        groupIdByCustomerId.set(row.customerId, row.groupId);
        motherByCustomerId.set(row.customerId, row.parentCustomerId == null);
      }
      const revenueCustomers: RevenueCustomerInput[] = (
        revenue?.bySale.get(saleId) ?? []
      ).map((row) => {
        const groupId = groupIdByCustomerId.get(row.customerId);
        const evidence =
          groupId != null
            ? groupEvidenceBySale.get(`${saleId}|${groupId}`)
            : undefined;
        const tier = (row.tier ?? '').toUpperCase();
        const reached =
          tier === 'KEY'
            ? evidence?.revenue.keyReached
            : tier === 'NON'
              ? evidence?.revenue.nonReached
              : undefined;
        return {
          ...row,
          reached,
          // rollupRevenue đếm "Khách KEY x/y" theo nhóm (MẸ + CON = 1).
          groupId: groupId ?? row.customerId,
          isMother: motherByCustomerId.get(row.customerId) ?? false,
        };
      });

      // Nhóm khách của sale — đơn vị đếm của mọi "x/y khách" từ 27/11/2026.
      // Tier đại diện: MẸ trước, không có MẸ trong sale thì mạnh nhất.
      const saleGroups = groupBySaleGroup(saleCustomers, {
        saleId: (row) => row.saleId,
        groupId: (row) => row.groupId,
        customerId: (row) => row.customerId,
        tier: (row) => row.customerTier,
        isMother: (row) => row.parentCustomerId == null,
      });
      const groupTierByKey = new Map<string, 'KEY' | 'NON' | null>();
      for (const bucket of saleGroups) {
        groupTierByKey.set(bucket.key, bucket.tier);
      }

      for (const definition of definitions) {
        // TELESALE: không chấm tiêu chí "Support Khách / Thăm hỏi"
        // (metric movement_report) — telesale không đi hỗ trợ khách. Loại
        // khỏi vòng chấm → tự động không tính vào verdict Đạt/Không đạt,
        // summary "x/y tiêu chí" và tab Support Khách của sale đó.
        if (saleInfo?.isTelesale && definition.metric === 'movement_report') {
          continue;
        }
        const perCustomer = saleCustomers.map((row) => {
          // Dùng bằng chứng NHÓM cho mọi tiêu chí (support/Zalo/gợi ý...) để
          // mọi thành viên cùng nhận một kết quả. Doanh số vẫn tách tier.
          const days = evidenceDays(row);
          const debtBalance = evidenceDebt(row);
          const customerTarget = this.scoring.resolveCustomerTarget(
            definition,
            targets.get(`${saleId}|${row.customerId}|${definition.key}`) ??
              null,
            targets.get(`${saleId}|0|${definition.key}`) ?? null,
          );
          return {
            row,
            days,
            targetValue: customerTarget,
            debtBalance,
            criterion: this.scoring.scoreCustomer(
              definition,
              days,
              customerTarget,
              fromDate,
              debtBalance,
              revenueWithGroupFor(row),
              evidenceOpenOrders(row),
              evidenceAppointmentReason(row),
              row.customerTier,
            ),
          };
        });

        // Một dòng/NHÓM cho scoreSale: cả nhóm MẸ/CON là MỘT khách trong mọi
        // mẫu số "x/y khách". Dòng đại diện = MẸ (hoặc mạnh nhất) — bằng chứng
        // đã đồng nhất giữa các thành viên nên không mất dữ liệu. Target giữ
        // nguyên cách resolve của dòng đại diện; `customerTargets` bên dưới vẫn
        // lấy từ TOÀN BỘ dòng để không đổi cách cộng chỉ tiêu doanh số.
        const groupPool = groupBySaleGroup(perCustomer, {
          saleId: (c) => c.row.saleId,
          groupId: (c) => c.row.groupId,
          customerId: (c) => c.row.customerId,
          tier: (c) => c.row.customerTier,
          isMother: (c) => c.row.parentCustomerId == null,
        }).map((bucket) => ({
          days: bucket.representative.days,
          targetValue: bucket.representative.targetValue,
          debtBalance: bucket.representative.debtBalance,
          tier: bucket.tier,
        }));

        const customerTargets = perCustomer
          .map((c) =>
            targets.get(`${saleId}|${c.row.customerId}|${definition.key}`),
          )
          .filter((value): value is number => value !== undefined)
          .map(Number);
        const saleTarget = this.scoring.resolveSaleTarget(
          definition,
          customerTargets,
          targets.get(`${saleId}|0|${definition.key}`) ?? null,
        );
        // support_khach: target riêng của sale (kpi_visit_targets) thắng target
        // chung — cùng nguồn với trang Tiến độ gặp khách.
        const effectiveSaleTarget =
          definition.metric === 'movement_report'
            ? (visitTargets.get(saleId) ?? saleTarget)
            : saleTarget;

        saleCriteria.push(
          this.scoring.scoreSale(
            definition,
            groupPool,
            effectiveSaleTarget,
            saleInfo?.zaloLinked ?? false,
            fromDate,
            // Tiêu chí doanh số cần doanh thu từng khách + chỉ tiêu quý; các
            // tiêu chí khác bỏ qua tham số này.
            revenue
              ? {
                  quarter: revenue.quarter,
                  quarterTarget:
                    revenue.quarterTargetBySale.get(saleId) ?? null,
                  customers: revenueCustomers,
                  // Chưa tra được mã nhân viên NKM → no_data kèm lý do đúng,
                  // KHÔNG phải "sale không bán được gì"
                  mapped: !revenue.salesWithoutMapping.has(saleId),
                }
              : undefined,
            // Tiêu chí gợi ý đơn hàng cần tổng hợp đơn chưa chốt của sale.
            orderSuggestions?.bySale.get(saleId) ?? null,
            saleCustomers
              .map((c) => appointmentReasons.get(c.assignmentId))
              .find(
                (r) =>
                  r && r !== 'Có lịch hẹn chưa đối chiếu được sale/khách hàng.',
              ) ??
              (saleCustomers.length > 0 &&
              saleCustomers.every((c) =>
                Boolean(appointmentReasons.get(c.assignmentId)),
              )
                ? appointmentReasons.get(saleCustomers[0].assignmentId)
                : undefined),
            slaCounts.get(saleId) ?? 0,
          ),
        );

        // ── Ghi đè thủ công (trưởng phòng cùng phòng / admin) ──
        // Ghi đè cả sale mạnh nhất: cả tiêu chí tháng đó không đạt cho mọi khách.
        const saleOverride = this.findOverride(
          overrides,
          saleId,
          0,
          definition.key,
          months,
        );
        if (saleOverride) {
          this.applySaleOverride(
            saleCriteria[saleCriteria.length - 1],
            saleOverride,
          );
          for (const pc of perCustomer) {
            this.applyCustomerOverride(pc.criterion, saleOverride, true);
          }
        } else {
          let demoted = 0;
          // Ghi đè theo khách nhưng "x/y khách" đếm theo NHÓM: một nhóm chỉ bị
          // trừ MỘT lần dù nhiều CON cùng bị ghi đè.
          const demotedGroups = new Set<string>();
          for (const pc of perCustomer) {
            const customerOverride = this.findOverride(
              overrides,
              saleId,
              pc.row.customerId,
              definition.key,
              months,
            );
            if (this.applyCustomerOverride(pc.criterion, customerOverride)) {
              const groupKey = `${saleId}|${pc.row.groupId}`;
              if (demotedGroups.has(groupKey)) continue;
              demotedGroups.add(groupKey);
              demoted += 1;
              // Hạ luôn ô "đạt" của đúng loại khách, không chỉ dòng tổng
              this.demoteTierProgress(
                saleCriteria[saleCriteria.length - 1],
                groupTierByKey.get(groupKey) ?? null,
              );
            }
          }
          if (demoted > 0) {
            // Ghi đè từng khách trừ vào x/y — đầu bảng tự khớp với bảng dưới
            const criterion = saleCriteria[saleCriteria.length - 1];
            criterion.passedCriteria = Math.max(
              0,
              (criterion.passedCriteria ?? 0) - demoted,
            );
            criterion.numerator = criterion.passedCriteria;
            // TC5 đạt khi KHÔNG còn khách nào tồn; các tiêu chí binary khác
            // vẫn đạt khi còn ≥1 khách đạt.
            criterion.status =
              definition.metric === SUGGESTION_ACK_METRIC
                ? criterion.passedCriteria >= (criterion.totalCriteria ?? 0)
                  ? 'pass'
                  : 'fail'
                : criterion.passedCriteria > 0
                  ? 'pass'
                  : 'fail';
          }
        }
        // TC5: số khách còn gợi ý tồn = tổng - số khách không còn tồn, kể cả
        // sau khi trừ ghi đè thủ công.
        if (
          definition.metric === SUGGESTION_ACK_METRIC &&
          saleCriteria[saleCriteria.length - 1].totalCriteria !== null
        ) {
          const criterion = saleCriteria[saleCriteria.length - 1];
          criterion.customersWithSuggestion = Math.max(
            0,
            (criterion.totalCriteria ?? 0) - (criterion.passedCriteria ?? 0),
          );
        }
      }

      for (const row of saleCustomers) {
        // Số liệu HIỂN THỊ của chính khách (tin nhắn/đơn/doanh số riêng) —
        // không dùng group days ở đây để tránh nhân đôi số liệu nhóm lên từng
        // dòng CON. Tiêu chí bên dưới mới dùng evidence nhóm.
        const days = activity.get(row.assignmentId) ?? [];
        const revenueRow = revenueForRow(row);
        const criteria = definitions.map((definition) => {
          const customerTarget = this.scoring.resolveCustomerTarget(
            definition,
            targets.get(`${saleId}|${row.customerId}|${definition.key}`) ??
              null,
            targets.get(`${saleId}|0|${definition.key}`) ?? null,
          );
          const criterion = this.scoring.scoreCustomer(
            definition,
            evidenceDays(row),
            customerTarget,
            fromDate,
            evidenceDebt(row),
            revenueWithGroupFor(row),
            evidenceOpenOrders(row),
            evidenceAppointmentReason(row),
            row.customerTier,
          );
          // Cùng luật ghi đè với vòng chấm cấp sale: ghi đè cả sale ép mọi ô
          // khách, ghi đè từng khách chỉ hạ ô của khách đó
          const saleOverride = this.findOverride(
            overrides,
            saleId,
            0,
            definition.key,
            months,
          );
          this.applyCustomerOverride(
            criterion,
            saleOverride ??
              this.findOverride(
                overrides,
                saleId,
                row.customerId,
                definition.key,
                months,
              ),
            Boolean(saleOverride),
          );
          // TC5: gắn câu gợi ý của khách vào chính ô tiêu chí (null = hôm nay
          // không có việc gì với khách này).
          if (
            pendingSuggestions &&
            definition.metric === SUGGESTION_ACK_METRIC
          ) {
            criterion.suggestion =
              pendingSuggestions.get(row.assignmentId) ?? null;
          }
          return criterion;
        });
        const latest = days[days.length - 1];
        customerRows.push({
          row,
          zaloLinked: Boolean(latest?.zalo_linked),
          // KEY/NON: khách KEY phải đạt cả 4 tiêu chí, khách NON chỉ đếm x/4
          tierSummary: this.scoring.summarizeCustomerByTier(
            criteria,
            row.customerTier,
          ),
          criteria,
          totals: {
            ...days.reduce(
              (acc, day) => ({
                inbound: acc.inbound + day.inbound_count,
                outbound: acc.outbound + day.outbound_count,
                orders: acc.orders + day.order_count,
                revenue: acc.revenue + day.revenue,
              }),
              { inbound: 0, outbound: 0, orders: 0, revenue: 0 },
            ),
            // Doanh số thật theo đồng bộ NKM — xem ghi chú revenueRow đầu vòng
            revenue: revenueRow?.lineTotal ?? 0,
            // Số phiếu NKM (mua qua SAP) — CÙNG nguồn với revenue ở trên.
            // KHÁC totals.orders (đơn của luồng Zalo do rollup ghi): khách chỉ
            // mua qua SAP có revenue > 0 nhưng orders = 0 — hai cột bổ sung
            // cho nhau, không loại trừ nhau (chốt cách B 16/10/2026).
            nkmQuantity: revenueRow?.quantity ?? 0,
          },
          // FE cột "Doanh số" đọc trạng thái này: có phát sinh = ≥1 phiếu trong
          // kỳ HOẶC MẸ cùng nhóm/tier phát sinh; no_data = sale chưa tra được
          // mã NKM (KHÔNG kết luận trượt).
          revenueStatus: revenueStatusFor(row),
          // Doanh số cả nhóm để FE hiện tooltip "DS nhóm"; totals.revenue vẫn
          // là doanh số riêng của mã khách này.
          groupRevenue: groupRevenueFor(row),
        });
      }

      scored.set(saleId, {
        saleName: saleInfo?.fullName ?? `Sale #${saleId}`,
        zaloLinked: saleInfo?.zaloLinked ?? false,
        employeeCode: saleInfo?.employeeCode ?? null,
        isTelesale: saleInfo?.isTelesale ?? false,
        isSaleAdmin: saleInfo?.isSaleAdmin ?? false,
        departments: saleInfo?.departments ?? [],
        criteria: saleCriteria,
        // Key tiêu chí gặp khách để saleRevenueRow map cột "Chỉ tiêu gặp khách".
        movementKey:
          definitions.find((d) => d.metric === 'movement_report')?.key ?? null,
        customers: customerRows,
      });
    }

    return scored;
  }

  // ------------------------------------------------------------- API

  /**
   * Pipeline dùng chung cho overview / by-sale / export: nạp phân công +
   * hoạt động (kèm lookback cho bài toán gợi ý) + doanh thu API NKM + chỉ tiêu
   * rồi chấm điểm. Map rỗng = người dùng không thấy sale nào trong phạm vi.
   *
   * `loadDebt` = buộc nạp công nợ dù không có tiêu chí `debt_balance` (khi
   * người dùng lọc/sắp xếp theo công nợ). Trả luôn công nợ đã nạp + ngày có
   * tin đi gần nhất để by-sale dựng bộ lọc mà không cần query lại, và trả
   * `definitions` để overview kiểm tra mã tiêu chí truyền vào.
   *
   * Doanh thu chỉ nạp khi có tiêu chí doanh số đang bật — báo cáo không dùng tới
   * thì khỏi tốn 2 query và khỏi phụ thuộc bảng tra NKM đã nạp hay chưa.
   */
  private async buildScoredFor(
    saleId: number | undefined,
    from: string,
    to: string,
    user: any,
    quarter: FiscalQuarter | null,
    options: { loadDebt?: boolean; department?: string } = {},
  ) {
    const userIds = await this.scopeUserIds(user);
    const definitions = await this.loadDefinitions();
    if (userIds !== undefined && userIds.length === 0) {
      return {
        scored: new Map(),
        definitions,
        debtBalances: new Map<number, number | null>(),
        lastOutboundByAssignment: new Map<number, string | null>(),
        provisionalDates: [] as string[],
      };
    }
    if (saleId !== undefined) {
      this.assertSaleInScope(saleId, userIds);
    }
    const lookbackFrom = this.shiftDate(from, -SUGGESTION_LOOKBACK_DAYS);
    let assignments = await this.loadAssignments(userIds, saleId);
    const saleInfos = await this.loadSaleInfos([
      ...new Set(assignments.map((row) => row.saleId)),
    ]);
    // Nhóm xuất Excel dùng phòng ban chính của Sale, giống bảng phân phối.
    if (options.department !== undefined) {
      assignments = assignments.filter(
        (row) => saleInfos.get(row.saleId)?.departments[0]?.slug === options.department,
      );
      if (assignments.length === 0) {
        return {
          scored: new Map<number, never>(),
          definitions,
          debtBalances: new Map<number, number | null>(),
          lastOutboundByAssignment: new Map<number, string | null>(),
        };
      }
    }
    const saleIds = assignments.map((row) => row.saleId);
    const activity = await this.loadActivity(
      assignments.map((row) => row.assignmentId),
      lookbackFrom,
      to,
    );
    const months = this.monthsInRange(from, to);
    // Visit evidence (TC3) across the entire requested reporting period.
    this.mergeMovementReports(
      activity,
      assignments,
      await this.loadMovementEvents(saleIds, from, to),
    );
    const criterionKeys = definitions.map((definition) => definition.key);
    const targets = await this.loadTargets(saleIds, criterionKeys, months);
    const overrides = await this.loadOverrides(saleIds, criterionKeys, months);
    // Chỉ nạp công nợ khi có tiêu chí dùng metric debt_balance hoặc khi người
    // dùng lọc/sắp xếp theo công nợ — tránh 1 query thừa cho mọi lần tải
    const debtBalances =
      options.loadDebt ||
      definitions.some((definition) => definition.metric === 'debt_balance')
        ? await this.loadDebtBalances(assignments)
        : new Map<number, number | null>();

    const revenue = await this.loadRevenueForReport(
      assignments,
      saleInfos,
      definitions,
      from,
      to,
      quarter,
    );

    // Gợi ý đơn hàng chỉ nạp khi có tiêu chí dùng metric này — tính năng tắt
    // thì báo cáo không tốn query nào.
    const orderSuggestions = definitions.some(
      (definition) => definition.metric === ORDER_SUGGESTION_METRIC,
    )
      ? await this.loadOrderSuggestions(assignments)
      : undefined;

    // Doanh số cho NHÓM GỢI Ý DOANH SỐ: kỳ hiện tại (khoảng xem) + kỳ trước
    // cùng độ dài. Chỉ nạp khi khoảng xem chạm tới hôm nay (gợi ý luôn neo
    // theo ngày hiện tại) và có tiêu chí gợi ý đang bật.
    const suggestionRevenueRaw =
      to >= this.today() &&
      definitions.some(
        (definition) => definition.metric === SUGGESTION_ACK_METRIC,
      )
        ? await this.loadSuggestionRevenue(
            assignments,
            saleInfos,
            from,
            to,
            this.shiftDate(from, -(this.diffDays(from, to) + 1)),
            this.shiftDate(from, -1),
          )
        : undefined;
    // Gợi ý doanh số KEY đọc doanh số NHÓM (MẸ + CON) — tránh báo "chưa có
    // doanh số" cho CON khi MẸ đã mua.
    const suggestionRevenue = this.groupSuggestionRevenue(
      assignments,
      suggestionRevenueRaw,
    );

    // SLA 2h chỉ nạp khi tiêu chí đang bật — tránh query thừa.
    const slaViolations = definitions.some(
      (definition) => definition.metric === 'sla_compliance',
    )
      ? await this.slaService.countEffectiveBySale(
          [...new Set(saleIds)],
          from,
          to,
        )
      : new Map<number, number>();

    // Target gặp khách theo sale (kpi_visit_targets) — cùng nguồn với trang
    // Tiến độ gặp khách; chỉ nạp khi tiêu chí support_khach đang bật.
    const visitDefinition = definitions.find(
      (definition) => definition.metric === 'movement_report',
    );
    const visitTargets = visitDefinition
      ? await this.loadVisitTargetValues(
          [...new Set(saleIds)],
          from,
          to,
          quarter,
          visitDefinition.scoring_mode,
        )
      : new Map<number, number>();

    return {
      scored: this.buildScoredData(
        assignments,
        activity,
        targets,
        visitTargets,
        definitions,
        saleInfos,
        from,
        to,
        months,
        debtBalances,
        overrides,
        revenue,
        orderSuggestions,
        suggestionRevenue,
        await this.appointments.unavailableReasons(assignments, from, to),
        slaViolations,
      ),
      definitions,
      debtBalances,
      revenue,
      dataThrough: this.lastActivityDate(activity),
      lastOutboundByAssignment: this.lastOutboundByAssignment(activity),
    };
  }

  /**
   * Nạp doanh thu + chỉ tiêu quý cho báo cáo. Trả `undefined` khi không có tiêu
   * chí doanh số đang bật (đỡ query thừa) hoặc khi bảng tra mã còn trống.
   */
  private async loadRevenueForReport(
    assignments: AssignmentRow[],
    saleInfos: Map<number, { employeeCode: string | null }>,
    definitions: KpiDefinition[],
    from: string,
    to: string,
    quarter: FiscalQuarter | null,
  ) {
    const revenueDefinitions = definitions.filter((definition) =>
      REVENUE_METRICS.includes(definition.metric),
    );
    if (revenueDefinitions.length === 0) return undefined;

    const loaded = await this.loadRevenue(assignments, saleInfos, from, to);
    // Chỉ tiêu quý theo TỪNG SALE: ngược dòng bảng tra mã để ra slp_code rồi
    // tra bảng chỉ tiêu. Một sale có nhiều slpCode thì lấy tổng (hiếm, nhưng
    // đúng hơn là bỏ mất).
    const saleMap = await this.saleMapRepo.find({
      where: { is_active: true },
      select: ['slp_code', 'employee_code'],
    });
    const slpByEmployeeCode = new Map<string, number[]>();
    for (const row of saleMap) {
      const list = slpByEmployeeCode.get(row.employee_code) ?? [];
      list.push(row.slp_code);
      slpByEmployeeCode.set(row.employee_code, list);
    }
    const quarterTargetBySale = new Map<number, number | null>();
    const slpCodesOfSale = new Map<number, number[]>();
    for (const saleId of new Set(assignments.map((row) => row.saleId))) {
      const employeeCode = saleInfos.get(saleId)?.employeeCode ?? null;
      const codes = employeeCode
        ? (slpByEmployeeCode.get(employeeCode) ?? [])
        : [];
      slpCodesOfSale.set(saleId, codes);
      quarterTargetBySale.set(saleId, null);
    }
    if (quarter) {
      const targets = await this.loadQuarterTargets(
        [...slpCodesOfSale.values()].flat(),
        quarter,
      );
      for (const [saleId, codes] of slpCodesOfSale) {
        let total = 0;
        let found = false;
        for (const slp of codes) {
          if (targets.has(slp)) {
            total += targets.get(slp) as number;
            found = true;
          }
        }
        quarterTargetBySale.set(saleId, found ? total : null);
      }
    }

    const provisionalDates = await this.loadProvisionalDates(
      [...slpCodesOfSale.values()].flat(),
      from,
      to,
    );
    return {
      ...loaded,
      quarterTargetBySale,
      quarter,
      provisionalDates,
    };
  }

  /** Ngày gần nhất có tin SALE gửi đi, theo assignmentId (`null` = chưa có). */ private lastOutboundByAssignment(
    activity: Map<number, ActivityDayRow[]>,
  ): Map<number, string | null> {
    const result = new Map<number, string | null>();
    for (const [assignmentId, days] of activity) {
      result.set(
        assignmentId,
        this.lastDayWhere(days, (day) => day.outbound_count > 0),
      );
    }
    return result;
  }

  async overview(query: any, user: any) {
    const window = this.resolveWindow(query);
    const { scored, definitions, revenue, dataThrough } =
      await this.buildScoredFor(
        query.saleId,
        window.from,
        window.to,
        user,
        window.quarter,
      );

    // search = lọc theo TÊN SALE (dataset là các sale trong phạm vi — khách
    // hàng không nằm trong response của overview)
    const search = String(query.search ?? '')
      .trim()
      .toLowerCase();
    const filters = this.parseOverviewFilters(query);
    const revenueView = await this.revenueView.getMode();

    // Tập sale đang xem = trong phạm vi (hoặc đúng `saleId`) và khớp `search`.
    // Cả `summary`, `groups` lẫn `company` đều tính trên tập này.
    const inView = [...scored.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(
        ([, data]) => !search || data.saleName.toLowerCase().includes(search),
      )
      .map(([saleId, data]) => ({
        saleId,
        saleName: data.saleName,
        zaloLinked: data.zaloLinked,
        employeeCode: data.employeeCode,
        // Flag telesale — FE hiển thị badge + admin bật/tắt ngay trên bảng
        // (toggle gọi PATCH /users/:id, không qua endpoint của báo cáo).
        isTelesale: data.isTelesale,
        isSaleAdmin: data.isSaleAdmin,
        departments: data.departments,
        criteria: data.criteria,
        revenue: this.saleRevenueRow(data),
      }));

    this.assertOverviewFilters(filters, definitions);

    // summary tính TRƯỚC bộ lọc tiêu chí: "tiêu chí này bao nhiêu sale đạt /
    // không đạt" không nhảy số khi bật lọc — cùng nguyên tắc đầu bảng
    // `criteria` của by-sale (tổng hợp luôn trên tập đầy đủ). `groups` và
    // `company` cũng tính trên tập đầy đủ vì đây là số liệu tổng quan.
    const summary = summarizeKpiSales(inView.map((sale) => sale.criteria));
    const { groups, company } = await this.rollupGroups(inView, window);
    const sales = filterKpiSales(inView, filters);

    // Chỉ full số khi toàn bộ phạm vi là chính viewer; còn lại mask tiền.
    const onlySelf =
      inView.length > 0 &&
      inView.every((sale) => this.kpiScope.isSelf(user, sale.saleId));
    let hasSelf = false;
    const percent = !onlySelf && revenueView === 'percent';

    // LƯƠNG THEO LEVEL — chính sách "chính sale LUÔN thấy lương của mình;
    // người khác (admin/pm/view toàn công ty, manager-<phòng> trong phòng)
    // thấy lương của sale trong phạm vi mình xem THEO CÔNG TẮC 'Xem doanh
    // số' của admin": công tắc bật (mode 'full' — mặc định) → gắn `salary`
    // cho mọi dòng trong phạm vi; công tắc tắt (mode 'percent') → lương là
    // tiền tuyệt đối nên bị ẩn như doanh số, chỉ dòng self giữ lại. Các đường
    // khác (export Excel, by-sale, customers/:id) không gắn lương.
    // Basis = Chỉ tiêu Quý / 3 so với bảng level hiệu lực quý.
    const salarySet = window.quarter
      ? await this.salaryLevels.resolveSetForQuarter(
          window.quarter.from,
          window.quarter.to,
        )
      : null;

    for (const sale of sales) {
      const self = this.kpiScope.isSelf(user, sale.saleId);
      (sale as any).visibility = self ? 'self' : 'outcome';
      if (self) {
        hasSelf = true;
        (sale as any).salary = this.saleSalaryOf(
          salarySet,
          sale.revenue.quarterTarget,
        );
      } else {
        if (percent) {
          // Công tắc tắt: ẩn tiền tuyệt đối (doanh số + lương) của người khác.
          maskSaleDataPercent(sale);
        } else {
          (sale as any).salary = this.saleSalaryOf(
            salarySet,
            sale.revenue.quarterTarget,
          );
        }
      }
    }
    if (percent) {
      for (const group of groups) maskRevenueObjectPercent(group);
      maskRevenueObjectPercent(company);
    }

    return {
      from: window.from,
      to: window.to,
      quarter: window.quarter,
      isWholeQuarter: window.isWholeQuarter,
      // Ngày chưa chốt (hôm nay) — FE hiện kèm nhãn "tạm tính"
      provisionalDates: revenue?.provisionalDates ?? [],
      // Ngày dữ liệu hoạt động mới nhất — FE hiện độ tươi dữ liệu
      dataThrough: dataThrough ?? null,
      visibility: onlySelf ? 'self' : hasSelf ? 'mixed' : 'outcome',
      revenueView,
      summary,
      sales,
      groups,
      company,
    };
  }

  /**
   * Mức lương của MỘT sale (dòng `salary` trên overview): doanh số tháng =
   * Chỉ tiêu Quý / 3, tra bảng level hiệu lực trong quý lấy mức cao nhất có
   * ngưỡng <= doanh số tháng. Không có đợt hiệu lực / chưa có chỉ tiêu →
   * null (FE hiển thị "—"). Dưới mức nhỏ nhất → `level: null`,
   * `monthlySalary: 0` (chưa đạt mức nào).
   */
  private saleSalaryOf(
    set: SalaryLevelSet | null,
    quarterTarget: number | null,
  ): {
    level: number | null;
    monthlyRevenue: number | null;
    monthlySalary: number | null;
  } | null {
    if (!set || quarterTarget == null) return null;
    const monthlyRevenue = Number(quarterTarget) / 3;
    const picked = this.salaryLevels.pickLevel(set.levels, monthlyRevenue);
    return {
      level: picked ? picked.level : null,
      monthlyRevenue,
      monthlySalary: picked ? Number(picked.monthly_salary) : 0,
    };
  }

  /**
   * Dòng phân phối của MỘT sale — số liệu FE vẽ bảng phân phối (pivot) của lead:
   * Key x/y, Non x/y, Dso, tỷ lệ, % đạt, kết luận.
   *
   * Thiếu dữ liệu đồng bộ (chưa nạp bảng tra mã / chưa chạy job) thì các cột
   * tiền là `null` kèm `reason` ở tiêu chí tương ứng, KHÔNG phải 0 — tránh FE
   * hiểu nhầm "sale không bán được gì".
   */
  private saleRevenueRow(entry: {
    criteria: SaleCriterion[];
    /** Key của tiêu chí gặp khách (metric movement_report) — do caller gắn. */
    movementKey?: string | null;
    customers: {
      row: AssignmentRow;
      tierSummary: CustomerTierSummary;
    }[];
  }): SaleRevenueRow {
    // Đếm theo NHÓM: MẸ + 3 CON = 1 khách. Dòng đại diện (MẸ) mang tierSummary
    // của nhóm; bằng chứng đã đồng nhất nên kết luận đạt/trượt dùng đại diện.
    const groups = groupBySaleGroup(entry.customers, {
      saleId: (customer) => customer.row.saleId,
      groupId: (customer) => customer.row.groupId,
      customerId: (customer) => customer.row.customerId,
      tier: (customer) => customer.row.customerTier,
      isMother: (customer) => customer.row.parentCustomerId == null,
    });
    const keyGroups = groups.filter((group) => group.tier === 'KEY');
    const nonGroups = groups.filter((group) => group.tier === 'NON');
    const detail =
      entry.criteria.find((criterion) => criterion.revenue)?.revenue ?? null;
    // Cột "Chỉ tiêu gặp khách": numerator của support_khach chính là số khách
    // khác nhau đã gặp (gặp nhiều lần cùng 1 khách vẫn tính 1).
    const movement = entry.movementKey
      ? (entry.criteria.find(
          (criterion) => criterion.key === entry.movementKey,
        ) ?? null)
      : null;
    return {
      keyCustomers: detail?.keyCustomers ?? {
        reached: 0,
        total: keyGroups.length,
      },
      nonCustomers: detail?.nonCustomers ?? {
        reached: 0,
        total: nonGroups.length,
      },
      dsoKey: detail?.dsoKey ?? null,
      dsoNon: detail?.dsoNon ?? null,
      keyShareRatio: detail?.keyShareRatio ?? null,
      quarterTarget: detail?.quarterTarget ?? null,
      achievedRatio: detail?.achievedRatio ?? null,
      achievedPct: detail?.achievedPct ?? null,
      verdict: detail?.verdict ?? null,
      // "x/y khách KEY đạt toàn bộ tiêu chí" + trung bình tiêu chí khách NON
      keyFullyPassed: {
        passed: keyGroups.filter(
          (group) => group.representative.tierSummary.verdict === 'pass',
        ).length,
        total: keyGroups.length,
      },
      nonCriteria: {
        passed: nonGroups.reduce(
          (acc, group) => acc + group.representative.tierSummary.passed,
          0,
        ),
        applicable: nonGroups.reduce(
          (acc, group) => acc + group.representative.tierSummary.applicable,
          0,
        ),
        customers: nonGroups.length,
      },
      visitCustomers: movement
        ? {
            reached: movement.numerator ?? 0,
            total: movement.denominatorValue ?? 0,
            target:
              movement.targetValue != null
                ? Number(movement.targetValue)
                : null,
            actualValue:
              movement.actualValue != null
                ? Number(movement.actualValue)
                : null,
            scoringMode: String(movement.scoringMode),
          }
        : null,
    };
  }

  /**
   * Báo cáo 3 cấp: `groups` = mỗi phòng kinh doanh một hàng tổng, `company` =
   * hàng tổng công ty. Phạm vi tự nhiên đã đúng 3 cấp qua `scopeUserIds`
   * (sale = mình, trưởng phòng = phòng mình, admin/view/pm-khach-hang = cả
   * công ty) nên QL Nhóm chỉ nhận đúng nhóm của mình trong `groups`.
   *
   * Chỉ tiêu cấp nhóm: có dòng trong `dept_revenue_target` thì dùng dòng đó,
   * không thì TỔNG chỉ tiêu quý của các sale trong nhóm (API quý chỉ có target
   * theo sale — xem thiết kế §6.3).
   */
  private async rollupGroups(
    rows: {
      saleId: number;
      revenue: SaleRevenueRow;
      departments: { slug: string; name: string }[];
    }[],
    window: KpiWindow,
  ): Promise<{
    groups: (SaleRevenueRow & {
      slug: string | null;
      name: string;
      salesCount: number;
    })[];
    company: SaleRevenueRow;
  }> {
    const byDept = new Map<
      string,
      {
        slug: string | null;
        name: string;
        salesCount: number;
        rows: SaleRevenueRow[];
      }
    >();
    for (const row of rows) {
      const dept = row.departments[0];
      const slug = dept?.slug ?? null;
      const key = slug ?? '(chua-xac-dinh)';
      const bucket = byDept.get(key) ?? {
        slug,
        name: dept?.name ?? 'Chưa xác định phòng',
        salesCount: 0,
        rows: [],
      };
      bucket.salesCount += 1;
      bucket.rows.push(row.revenue);
      byDept.set(key, bucket);
    }

    const deptTargets = window.quarter
      ? await this.loadDeptTargets(
          [...byDept.values()]
            .map((bucket) => bucket.slug)
            .filter((slug): slug is string => slug != null),
          window.quarter,
        )
      : new Map<string, number>();

    const groups = [...byDept.values()]
      .sort((a, b) => (a.slug ?? 'zzz').localeCompare(b.slug ?? 'zzz'))
      .map((bucket) => {
        const rollup = this.rollupRevenueRows(bucket.rows);
        // Không có target nhóm nhập tay → tổng target quý của các sale trong nhóm
        const target =
          bucket.slug != null && deptTargets.has(bucket.slug)
            ? (deptTargets.get(bucket.slug) as number)
            : bucket.rows.reduce(
                (acc, row) => acc + (row.quarterTarget ?? 0),
                0,
              );
        const revenue = (rollup.dsoKey ?? 0) + (rollup.dsoNon ?? 0);
        const achievedRatio =
          target > 0 && window.quarter ? roundTo(revenue / target, 4) : null;
        const verdict: SaleRevenueRow['verdict'] =
          achievedRatio === null ? null : achievedRatio >= 1 ? 'pass' : 'fail';
        return {
          slug: bucket.slug,
          name: bucket.name,
          salesCount: bucket.salesCount,
          ...rollup,
          quarterTarget: target,
          achievedRatio,
          achievedPct:
            achievedRatio === null ? null : roundTo(achievedRatio * 100, 2),
          verdict,
        };
      });

    const company: SaleRevenueRow = {
      ...this.rollupRevenueRows(rows.map((row) => row.revenue)),
      quarterTarget: rows.reduce(
        (acc, row) => acc + (row.revenue.quarterTarget ?? 0),
        0,
      ),
      achievedRatio: null,
      achievedPct: null,
      verdict: null,
    };
    const companyRevenue = (company.dsoKey ?? 0) + (company.dsoNon ?? 0);
    if (
      window.quarter &&
      company.quarterTarget != null &&
      company.quarterTarget > 0
    ) {
      company.achievedRatio = roundTo(
        companyRevenue / company.quarterTarget,
        4,
      );
      company.achievedPct = roundTo(company.achievedRatio * 100, 2);
      company.verdict = company.achievedRatio >= 1 ? 'pass' : 'fail';
    }
    return { groups, company };
  }

  /** Cộng dồn các dòng phân phối (sale → nhóm, nhóm → công ty). */
  private rollupRevenueRows(rows: SaleRevenueRow[]): SaleRevenueRow {
    const dsoKey = rows.reduce((acc, row) => acc + (row.dsoKey ?? 0), 0);
    const dsoNon = rows.reduce((acc, row) => acc + (row.dsoNon ?? 0), 0);
    const total = dsoKey + dsoNon;
    return {
      keyCustomers: {
        reached: rows.reduce((acc, row) => acc + row.keyCustomers.reached, 0),
        total: rows.reduce((acc, row) => acc + row.keyCustomers.total, 0),
      },
      nonCustomers: {
        reached: rows.reduce((acc, row) => acc + row.nonCustomers.reached, 0),
        total: rows.reduce((acc, row) => acc + row.nonCustomers.total, 0),
      },
      dsoKey,
      dsoNon,
      keyShareRatio: total > 0 ? roundTo(dsoKey / total, 4) : null,
      quarterTarget: null,
      achievedRatio: null,
      achievedPct: null,
      verdict: null,
      keyFullyPassed: rows.some((row) => row.keyFullyPassed)
        ? {
            passed: rows.reduce(
              (acc, row) => acc + (row.keyFullyPassed?.passed ?? 0),
              0,
            ),
            total: rows.reduce(
              (acc, row) => acc + (row.keyFullyPassed?.total ?? 0),
              0,
            ),
          }
        : null,
      nonCriteria: rows.some((row) => row.nonCriteria)
        ? {
            passed: rows.reduce(
              (acc, row) => acc + (row.nonCriteria?.passed ?? 0),
              0,
            ),
            applicable: rows.reduce(
              (acc, row) => acc + (row.nonCriteria?.applicable ?? 0),
              0,
            ),
            customers: rows.reduce(
              (acc, row) => acc + (row.nonCriteria?.customers ?? 0),
              0,
            ),
          }
        : null,
      // Gặp khách: cấp phòng/công ty cộng theo sale (giống các cột khác).
      // Chỉ tiêu chỉ hiện khi ít nhất một sale có đặt chỉ tiêu gặp khách.
      visitCustomers: rows.some((row) => row.visitCustomers)
        ? {
            reached: rows.reduce(
              (acc, row) => acc + (row.visitCustomers?.reached ?? 0),
              0,
            ),
            total: rows.reduce(
              (acc, row) => acc + (row.visitCustomers?.total ?? 0),
              0,
            ),
            target: rows.some((row) => row.visitCustomers?.target != null)
              ? rows.reduce(
                  (acc, row) => acc + (row.visitCustomers?.target ?? 0),
                  0,
                )
              : null,
            actualValue: null,
            scoringMode:
              rows.find((row) => row.visitCustomers)?.visitCustomers
                ?.scoringMode ?? 'binary',
          }
        : null,
    };
  }

  async bySale(query: any, user: any) {
    // Bảng khách hàng của MỘT sale — không cho quét toàn công ty trong một call
    // (9.8k khách × tiêu chí sẽ là payload hàng chục MB nếu thiếu saleId)
    if (query.saleId === undefined) {
      throw new BadRequestException(
        'by-sale bắt buộc truyền saleId (bảng khách hàng của một sale)',
      );
    }
    // `met` là bộ lọc cấp SALE của overview — im lặng bỏ qua sẽ khiến FE
    // tưởng đã lọc
    if (query.met !== undefined) {
      throw new BadRequestException(
        'by-sale không lọc theo met (đạt/không đạt) — dùng status hoặc minRatio',
      );
    }
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 100));
    const filters = this.parseCustomerFilters(query);
    // Chính sale xem của mình → full; mọi role khác (manager/pm/view/admin)
    // chỉ thấy đạt/không đạt, không thấy số tiền.
    const outcome = !this.kpiScope.isSelf(user, query.saleId);
    const revenueView = await this.revenueView.getMode();
    const percent = outcome && revenueView === 'percent';
    if (percent) this.assertOutcomeCustomerFilters(filters);
    // Công nợ chỉ nạp khi bộ lọc/sắp xếp cần — chấm điểm tự lo phần còn lại
    const needsDebt =
      filters.minDebt !== undefined ||
      filters.hasDebt !== undefined ||
      filters.sortBy === 'debtBalance';
    const window = this.resolveWindow(query);
    const {
      scored,
      debtBalances,
      lastOutboundByAssignment,
      revenue,
      dataThrough,
    } = await this.buildScoredFor(
      query.saleId,
      window.from,
      window.to,
      user,
      window.quarter,
      {
        loadDebt: needsDebt,
      },
    );

    const entry = scored.get(query.saleId);
    if (!entry) {
      return {
        from: window.from,
        to: window.to,
        quarter: window.quarter,
        isWholeQuarter: window.isWholeQuarter,
        provisionalDates: revenue?.provisionalDates ?? [],
        dataThrough: dataThrough ?? null,
        page,
        pageSize,
        total: 0,
        sales: [],
      };
    }

    // Bộ lọc/sắp xếp theo tiêu chí phải trúng tiêu chí ĐANG BẬT — mã sai hoặc
    // khoanh một tiêu chí mà không kèm điều kiện thì báo lỗi ngay thay vì im
    // lặng trả bảng rỗng.
    const criterionKeys = entry.criteria.map((criterion) => criterion.key);
    this.assertCriterionFilters(filters, criterionKeys);
    this.assertSortKey(filters.sortBy, criterionKeys);

    // Không có tin đi trong toàn bộ cửa sổ → coi như ít nhất bằng độ dài cửa
    // sổ; cần số (không dùng null) để sắp xếp không phải đoán "thiếu dữ liệu".
    const daysSinceContact = new Map<number, number>();
    for (const [assignmentId, lastOutbound] of lastOutboundByAssignment) {
      daysSinceContact.set(
        assignmentId,
        lastOutbound
          ? this.diffDays(lastOutbound, window.to)
          : Number.MAX_SAFE_INTEGER,
      );
    }

    // Chấm điểm vẫn tính trên TOÀN BỘ khách của sale — lọc/sắp xếp chỉ tác
    // động tới danh sách hiển thị, đầu bảng `criteria` giữ nguyên số liệu đầy đủ
    let filtered = filterKpiCustomers(entry.customers, filters, {
      daysSinceContact,
      debtBalances,
    });
    const interactionInputs = (
      customers: typeof filtered,
    ): CustomerInteractionInput[] =>
      customers.map((customer) => ({
        assignmentId: customer.row.assignmentId,
        customerCode: customer.row.customerCode,
        nkmQuantity: customer.totals.nkmQuantity,
        hasRevenue: customer.revenueStatus === 'has_revenue',
      }));

    const careStageRank: Record<string, number> = {
      purchased: 3,
      quoted: 2,
      communicated: 1,
      unreached: 0,
    };
    /**
     * careStage gộp theo nhóm MẸ/CON: lấy stage CAO NHẤT trong nhóm (MẸ đã bán
     * → CON cũng "Đã bán"; MẸ đã giao tiếp → CON cũng vậy). Cần enrich cả
     * thành viên ngoài trang hiện tại để kết luận đúng.
     */
    const enrichWithGroupCareStage = async (
      display: typeof entry.customers,
      seed?: Map<number, CustomerInteractionInfo>,
    ): Promise<Map<number, CustomerInteractionInfo>> => {
      const groupIds = new Set(display.map((customer) => customer.row.groupId));
      const groupMembers = entry.customers.filter((customer) =>
        groupIds.has(customer.row.groupId),
      );
      const result = new Map(seed ?? []);
      const missing = groupMembers.filter(
        (customer) => !result.has(customer.row.assignmentId),
      );
      if (missing.length > 0) {
        const enriched = await this.interactionService.enrich(
          query.saleId,
          window.from,
          window.to,
          interactionInputs(missing),
        );
        for (const [assignmentId, info] of enriched) {
          result.set(assignmentId, info);
        }
      }
      const groupStage = new Map<
        number,
        CustomerInteractionInfo['careStage']
      >();
      for (const member of groupMembers) {
        const stage =
          result.get(member.row.assignmentId)?.careStage ?? 'unreached';
        const current = groupStage.get(member.row.groupId);
        if (current == null || careStageRank[stage] > careStageRank[current]) {
          groupStage.set(member.row.groupId, stage);
        }
      }
      for (const customer of display) {
        const stage = groupStage.get(customer.row.groupId);
        const info = result.get(customer.row.assignmentId);
        if (stage && info) {
          result.set(customer.row.assignmentId, { ...info, careStage: stage });
        }
      }
      return result;
    };

    // careStage chỉ có sau khi gộp tương tác, nên phải enrich TOÀN BỘ khách
    // đã qua bộ lọc danh tính rồi mới cắt trang. Không lọc careStage thì giữ
    // nguyên đường cũ: cắt trang trước, enrich đúng trang đó.
    let interactions: Map<number, CustomerInteractionInfo> | undefined;
    if (filters.careStage) {
      const seed = await this.interactionService.enrich(
        query.saleId,
        window.from,
        window.to,
        interactionInputs(filtered),
      );
      interactions = await enrichWithGroupCareStage(filtered, seed);
      const stage = filters.careStage;
      filtered = filtered.filter(
        (customer) =>
          (interactions?.get(customer.row.assignmentId)?.careStage ??
            'unreached') === stage,
      );
    }

    const matched = sortKpiCustomers(
      filtered,
      filters.sortBy,
      filters.sortOrder,
      { daysSinceContact, debtBalances },
    );
    const total = matched.length;
    const pagedCustomers = matched.slice(
      (page - 1) * pageSize,
      page * pageSize,
    );
    interactions = await enrichWithGroupCareStage(pagedCustomers, interactions);
    const paged = pagedCustomers.map((customer) => {
      const interaction = interactions.get(customer.row.assignmentId);
      return {
        assignmentId: customer.row.assignmentId,
        customerId: customer.row.customerId,
        customerCode: customer.row.customerCode,
        customerName: customer.row.customerName,
        // Từng tên liên hệ Zalo của khách với sale này (khách có thể có
        // nhiều người: mua hàng, kế toán, GĐ...) — FE hiện danh sách.
        zaloNames: customer.row.zaloNames ?? [],
        zaloContactCount: (customer.row.zaloNames ?? []).length,
        customerTier: customer.row.customerTier,
        customerRole: customer.row.customerRole,
        zaloLinked: customer.zaloLinked,
        // Nhóm khách gộp — FE dùng badge MẸ/CON + sắp xếp liền nhau.
        // Khách đứng riêng (không parent, nhóm 1 khách) trả null để FE không
        // hiện badge MẸ/đường phân cách nhóm.
        group:
          customer.row.parentCustomerId != null ||
          (customer.row.groupSize ?? 1) > 1
            ? {
                id: customer.row.groupId,
                parentCustomerId: customer.row.parentCustomerId,
                parentCustomerCode: customer.row.parentCustomerCode,
                role: customer.row.groupRole,
                size: customer.row.groupSize,
              }
            : null,
        // Kết luận theo loại khách: KEY = đạt cả 4 tiêu chí, NON = đếm x/4
        tierSummary: customer.tierSummary,
        totals: customer.totals,
        criteria: customer.criteria,
        // 'has_revenue' khi khách (hoặc MẸ cùng tier trong nhóm) có phát sinh.
        revenueStatus: customer.revenueStatus,
        // Doanh số cả nhóm (tooltip "DS nhóm"); totals.revenue là của riêng khách.
        groupRevenue: customer.groupRevenue,
        // Dữ liệu tương tác gộp sẵn cho FE (Sprint 3).
        careStage: interaction?.careStage ?? 'unreached',
        zalo: interaction?.zalo ?? {
          inCount: 0,
          outCount: 0,
          lastMessageAt: null,
          lastMessagePrecision: 'none',
          isActive: false,
          lastVerifiedAt: null,
        },
        appointment: interaction?.appointment ?? {
          lastVisitAt: null,
          status: null,
          appointmentCode: null,
        },
        quote: interaction?.quote ?? {
          quoteCount: 0,
          lastQuoteAt: null,
          lastQuoteAmount: 0,
        },
      };
    });

    const sale = {
      saleId: query.saleId,
      saleName: entry.saleName,
      zaloLinked: entry.zaloLinked,
      visibility: outcome ? 'outcome' : 'self',
      criteria: entry.criteria,
      revenue: this.saleRevenueRow(entry),
      customers: paged,
    };
    if (percent) {
      maskSaleCriteriaPercent(sale.criteria);
      maskRevenueObjectPercent(sale.revenue);
      for (const customer of sale.customers) maskCustomerPercent(customer);
    }
    return {
      from: window.from,
      to: window.to,
      quarter: window.quarter,
      isWholeQuarter: window.isWholeQuarter,
      provisionalDates: revenue?.provisionalDates ?? [],
      // Ngày dữ liệu hoạt động mới nhất — FE hiện độ tươi dữ liệu
      dataThrough: dataThrough ?? null,
      visibility: outcome ? 'outcome' : 'self',
      revenueView,
      page,
      pageSize,
      total,
      sales: [sale],
    };
  }

  /**
   * Chuẩn hoá query thành bộ lọc. Kiểu dữ liệu + enum đã do `KpiBySaleQueryDto`
   * kiểm tra trước khi tới đây, nên ở đây chỉ gạt chuỗi rỗng và ép kiểu; giá
   * trị lạ bị ValidationPipe chặn từ nhánh controller.
   */
  private parseCustomerFilters(query: any): KpiCustomerFilters {
    const text = this.queryText;
    const numeric = this.queryNumber;
    const boolean = this.queryBoolean;
    const order = query.sortOrder;
    return {
      tier: text(query.tier),
      role: text(query.role),
      department: text(query.department),
      zaloStatus: text(query.zaloStatus) as KpiCustomerFilters['zaloStatus'],
      sapCode: text(query.sapCode),
      search: text(query.search),
      criterionKey: text(query.criterionKey),
      status: text(query.status) as KpiCriterionStatus | undefined,
      minRatio: numeric(query.minRatio),
      hasOrders: boolean(query.hasOrders),
      minOrders: numeric(query.minOrders),
      minRevenue: numeric(query.minRevenue),
      minInbound: numeric(query.minInbound),
      minOutbound: numeric(query.minOutbound),
      daysSinceContact: numeric(query.daysSinceContact),
      minDebt: numeric(query.minDebt),
      hasDebt: boolean(query.hasDebt),
      careStage: text(query.careStage) as KpiCustomerFilters['careStage'],
      sortBy: text(query.sortBy),
      sortOrder: order === 'asc' || order === 'desc' ? order : undefined,
    };
  }

  /** Chuẩn hoá query của overview — chỉ có nhóm lọc theo tiêu chí. */
  private parseOverviewFilters(query: any): KpiSaleFilters {
    const text = this.queryText;
    const numeric = this.queryNumber;
    const boolean = this.queryBoolean;
    return {
      criterionKey: text(query.criterionKey),
      met: boolean(query.met),
      minRatio: numeric(query.minRatio),
      status: text(query.status) as KpiSaleFilters['status'],
    };
  }

  private queryText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  private queryNumber(value: unknown): number | undefined {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private queryBoolean(value: unknown): boolean | undefined {
    return value === 'true' ? true : value === 'false' ? false : undefined;
  }

  /**
   * Kiểm tra bộ lọc theo tiêu chí ở CẤP SALE trước khi chạy: mã tiêu chí sai,
   * khoanh tiêu chí mà không kèm điều kiện, hoặc xin pass/fail của tiêu chí
   * ratio đều báo lỗi ngay thay vì trả danh sách rỗng im lặng.
   */
  private assertOverviewFilters(
    filters: KpiSaleFilters,
    definitions: KpiDefinition[],
  ) {
    const activeKeys = definitions.map((definition) => definition.key);
    if (filters.criterionKey && !activeKeys.includes(filters.criterionKey)) {
      throw new BadRequestException(
        `Không có tiêu chí "${filters.criterionKey}". Tiêu chí đang bật: ${activeKeys.join(', ') || '(chưa có)'}`,
      );
    }
    if (
      filters.criterionKey &&
      filters.status === undefined &&
      filters.minRatio === undefined &&
      filters.met === undefined
    ) {
      throw new BadRequestException(
        'criterionKey cần kèm met, minRatio hoặc status — một mình nó không lọc gì',
      );
    }
    if (filters.met !== undefined && !filters.criterionKey) {
      throw new BadRequestException(
        'met cần kèm criterionKey — đạt/không đạt luôn gắn với một tiêu chí cụ thể',
      );
    }
    if (filters.status === 'ratio') {
      // Tiêu chí ratio ở cấp sale luôn trả status 'ratio' nên lọc theo nó
      // không bỏ được sale nào — dùng minRatio hoặc met mới nói lên được mức độ
      throw new BadRequestException(
        'status=ratio không lọc được gì ở cấp sale — dùng minRatio hoặc met',
      );
    }
    if (filters.status === 'pass' || filters.status === 'fail') {
      const definition = filters.criterionKey
        ? definitions.find((d) => d.key === filters.criterionKey)
        : undefined;
      if (definition) {
        // Tiêu chí doanh số là ratio trong cấu hình NHƯNG cấp sale vẫn kết luận
        // được đạt/không đạt (% đạt so chỉ tiêu quý) nên vẫn lọc được.
        const hasVerdict = REVENUE_METRICS.includes(definition.metric);
        if (definition.scoring_mode === ScoringMode.RATIO && !hasVerdict) {
          throw new BadRequestException(
            `Tiêu chí "${filters.criterionKey}" là ratio — ở cấp sale không có pass/fail. Dùng met hoặc minRatio`,
          );
        }
      } else if (
        !definitions.some(
          (d) =>
            d.scoring_mode === ScoringMode.BINARY ||
            REVENUE_METRICS.includes(d.metric),
        )
      ) {
        throw new BadRequestException(
          'status=pass/fail cần tiêu chí binary hoặc tiêu chí doanh số. Dùng minRatio hoặc met',
        );
      }
    }
  }

  /**
   * Chặn bộ lọc/sắp xếp theo số tiền TUYỆT ĐỐI ở chế độ percent.
   * `minRatio` và sort theo tiêu chí doanh số vẫn cho phép vì chỉ là %.
   */
  private assertOutcomeCustomerFilters(filters: KpiCustomerFilters) {
    if (filters.minRevenue !== undefined) {
      throw new BadRequestException(
        'Không hỗ trợ lọc theo doanh thu tuyệt đối khi chỉ xem %',
      );
    }
    if (filters.minDebt !== undefined || filters.hasDebt !== undefined) {
      throw new BadRequestException(
        'Không hỗ trợ lọc theo công nợ tuyệt đối khi chỉ xem %',
      );
    }
    if (filters.sortBy && ABSOLUTE_MONEY_SORT_KEYS.has(filters.sortBy)) {
      throw new BadRequestException(
        'Không hỗ trợ sắp xếp theo công nợ tuyệt đối khi chỉ xem %',
      );
    }
  }

  private assertCriterionFilters(
    filters: KpiCustomerFilters,
    criterionKeys: string[],
  ) {
    if (filters.criterionKey && !criterionKeys.includes(filters.criterionKey)) {
      throw new BadRequestException(
        `Không có tiêu chí "${filters.criterionKey}". Tiêu chí đang bật: ${criterionKeys.join(', ') || '(chưa có)'}`,
      );
    }
    if (
      filters.criterionKey &&
      filters.status === undefined &&
      filters.minRatio === undefined
    ) {
      throw new BadRequestException(
        'criterionKey cần kèm status hoặc minRatio — một mình nó không lọc gì',
      );
    }
  }

  private assertSortKey(sortBy: string | undefined, criterionKeys: string[]) {
    if (!sortBy) return;
    if (
      !(KPI_SORT_KEYS as readonly string[]).includes(sortBy) &&
      !criterionKeys.includes(sortBy)
    ) {
      throw new BadRequestException(
        `sortBy không hợp lệ: "${sortBy}". Cột cố định: ${KPI_SORT_KEYS.join(', ')} — hoặc mã tiêu chí đang bật (${criterionKeys.join(', ') || 'chưa có'})`,
      );
    }
  }

  /**
   * Gợi ý thực hiện (mục 5.4) — tính lúc đọc từ customer_activity_daily,
   * dùng cùng quy tắc "bị bỏ bê" với tiêu chí goi_y_thuc_hien nên hai nơi
   * không bao giờ lệch nhau.
   */
  async suggestions(saleId: number | undefined, user: any) {
    const userIds = await this.scopeUserIds(user);
    const result: any = await this.buildSuggestions(saleId, userIds);
    const revenueView = await this.revenueView.getMode();
    // Doanh thu trong gợi ý chỉ trả đầy đủ ở chế độ full; percent thì null.
    maskSuggestions(result, Number(user?.id), revenueView);
    const onlySelf = (result.sales ?? []).every(
      (sale: any) => Number(sale.saleId) === Number(user?.id),
    );
    result.visibility = onlySelf ? 'self' : 'outcome';
    result.revenueView = revenueView;
    result.masked = !onlySelf && revenueView === 'percent';
    return result;
  }

  /**
   * Gợi ý TOÀN CÔNG TY cho cron buổi sáng (CustomerSuggestionsCronjob) — chạy
   * ngoài phạm vi người dùng đăng nhập, dùng cùng pipeline với `suggestions`.
   */
  async suggestionsForAllSales() {
    return this.buildSuggestions(undefined, undefined);
  }

  private async buildSuggestions(
    saleId: number | undefined,
    userIds: number[] | undefined,
  ) {
    if (userIds !== undefined && userIds.length === 0) {
      return { date: this.today(), dataThrough: null, sales: [] };
    }
    if (saleId !== undefined) {
      this.assertSaleInScope(saleId, userIds);
    }
    const today = this.today();
    // cần 30 ngày để nhận biết "NON có đơn mới" + 7 ngày lookback
    const windowFrom = this.shiftDate(today, -30);
    const assignments = await this.loadAssignments(userIds, saleId);
    const activity = await this.loadActivity(
      assignments.map((row) => row.assignmentId),
      windowFrom,
      today,
    );
    const saleInfos = await this.loadSaleInfos([
      ...new Set(assignments.map((row) => row.saleId)),
    ]);
    // Doanh số kỳ hiện tại (tháng này) + kỳ trước (tháng trước) — nguồn cho
    // nhóm gợi ý doanh số (rơi doanh số / chưa có doanh số).
    const monthStart = `${today.slice(0, 7)}-01`;
    const previousMonth = this.previousMonthRange(today);
    const suggestionRevenue = await this.loadSuggestionRevenue(
      assignments,
      saleInfos,
      monthStart,
      today,
      previousMonth.from,
      previousMonth.to,
    );

    const bySale = new Map<number, AssignmentRow[]>();
    for (const row of assignments) {
      const list = bySale.get(row.saleId) ?? [];
      list.push(row);
      bySale.set(row.saleId, list);
    }

    const sales = [...bySale.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([sale, rows]) => {
        const items = rows
          .map((row) =>
            this.suggestForCustomer(
              row,
              activity.get(row.assignmentId) ?? [],
              today,
              suggestionRevenue.get(row.assignmentId),
            ),
          )
          .filter((item): item is NonNullable<typeof item> => item !== null)
          .sort(
            (a, b) =>
              (SUGGESTION_REASON_PRIORITY[a.reason] ?? 99) -
              (SUGGESTION_REASON_PRIORITY[b.reason] ?? 99),
          );
        return {
          saleId: sale,
          saleName: saleInfos.get(sale)?.fullName ?? `Sale #${sale}`,
          suggestions: items,
        };
      })
      .filter((entry) => entry.suggestions.length > 0);

    return {
      date: today,
      dataThrough: this.lastActivityDate(activity),
      sales,
    };
  }

  /**
   * Khoảng của THÁNG TRƯỚC so với ngày đưa vào (tháng 1 → tháng 12 năm
   * trước). Dùng cho nhóm gợi ý doanh số.
   */
  private previousMonthRange(date: string): { from: string; to: string } {
    const [year, month] = date.split('-').map(Number);
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    return {
      from: `${prevYear}-${String(prevMonth).padStart(2, '0')}-01`,
      to: `${prevYear}-${String(prevMonth).padStart(2, '0')}-${lastDay}`,
    };
  }

  /**
   * Gợi ý chăm sóc cho MỘT khách (mục 5.4).
   *
   * `revenue`: doanh số kỳ hiện tại + kỳ trước của khách, để sinh thêm nhóm
   * gợi ý kiểu doanh số (rơi doanh số / chưa có doanh số). `undefined` =
   * chưa nạp được dữ liệu doanh số → bỏ qua các nhánh doanh số (không báo
   * "chưa có doanh số" oan cho sale chưa có mã NKM).
   */
  private suggestForCustomer(
    row: AssignmentRow,
    days: ActivityDayRow[],
    today: string,
    revenue?: SuggestionRevenueContext | null,
  ) {
    const linked = days.filter((day) => day.zalo_linked);
    // khách chưa đo được dữ liệu Zalo nào → không gợi ý (đề xuất không gửi được)
    if (linked.length === 0) return null;
    const tier = (row.customerTier ?? '').toUpperCase();
    const lastOutboundDay = this.lastDayWhere(
      days,
      (day) => day.outbound_count > 0,
    );
    const lastInboundDay = this.lastDayWhere(
      days,
      (day) => day.inbound_count > 0,
    );
    const lastOrderDay = this.lastDayWhere(days, (day) => day.order_count > 0);
    const daysSinceOrder = lastOrderDay
      ? this.diffDays(lastOrderDay, today)
      : Number.POSITIVE_INFINITY;
    // Số ngày ĐO ĐƯỢC không có tin đi kể từ lần nhắn gần nhất — ngày sale
    // offline (không đo được dữ liệu) không tính, không biết thì không kết
    // luận là "bỏ bê".
    const silentDays = this.measuredSilentDays(days);
    const hasRevenue = revenue && revenue.current !== null;
    const revenueNow = revenue?.current ?? 0;
    const revenueBefore = revenue?.previous ?? 0;

    // 1. Khách nhắn mà sale chưa trả lời (kể cả hôm qua) — khẩn nhất
    if (
      lastInboundDay &&
      this.diffDays(lastInboundDay, today) <= 3 &&
      (!lastOutboundDay || lastOutboundDay < lastInboundDay)
    ) {
      return this.suggestion(
        row,
        'chua_phan_hoi',
        lastInboundDay,
        lastOutboundDay,
        revenue,
      );
    }
    // 2. Khách KEY lâu không được liên lạc (mục 5.4) — ngưỡng 3 ngày
    if (tier === 'KEY' && silentDays >= SUGGESTION_KEY_GAP_DAYS) {
      return this.suggestion(
        row,
        'key_chua_lien_lac',
        lastOutboundDay,
        lastOutboundDay,
        revenue,
        silentDays,
      );
    }
    // 3. Khách NON có đơn gần đây nhưng bị bỏ bê — ngưỡng 7 ngày
    if (
      tier === 'NON' &&
      daysSinceOrder <= 30 &&
      silentDays >= SUGGESTION_NON_GAP_DAYS
    ) {
      return this.suggestion(
        row,
        'non_don_moi_chua_cham',
        lastOrderDay,
        lastOutboundDay,
        revenue,
        silentDays,
      );
    }
    // 4. Khách KEY rơi doanh số: kỳ trước có, kỳ này không còn
    if (tier === 'KEY' && hasRevenue && revenueBefore > 0 && revenueNow === 0) {
      return this.suggestion(
        row,
        'key_rut_doanh_so',
        null,
        lastOutboundDay,
        revenue,
      );
    }
    // 5. Khách KEY chưa từng có doanh số (cả kỳ trước lẫn kỳ này)
    if (
      tier === 'KEY' &&
      hasRevenue &&
      revenueBefore === 0 &&
      revenueNow === 0
    ) {
      return this.suggestion(
        row,
        'key_chua_co_doanh_so',
        null,
        lastOutboundDay,
        revenue,
      );
    }
    return null;
  }

  /**
   * Số ngày ĐO ĐƯỢC không có tin đi kể từ lần nhắn gần nhất (chưa từng nhắn
   * thì = tổng số ngày đo được). Ngày sale offline (zalo_linked = false) bị
   * bỏ qua — không đo được dữ liệu thì không kết luận là "bỏ bê".
   */
  private measuredSilentDays(days: ActivityDayRow[]): number {
    const sorted = [...days].sort((a, b) =>
      a.stat_date.localeCompare(b.stat_date),
    );
    let lastOutbound = -1;
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      if ((sorted[i].outbound_count ?? 0) > 0) {
        lastOutbound = i;
        break;
      }
    }
    let silent = 0;
    for (let i = lastOutbound + 1; i < sorted.length; i += 1) {
      if (sorted[i].zalo_linked) silent += 1;
    }
    return silent;
  }

  private suggestion(
    row: AssignmentRow,
    reason: string,
    contextDate: string | null,
    lastContactDate: string | null,
    revenue?: SuggestionRevenueContext | null,
    silentDays?: number,
  ): CustomerSuggestion {
    const reasonText = this.suggestionText(reason, revenue, silentDays);
    return {
      assignmentId: row.assignmentId,
      customerId: row.customerId,
      customerCode: row.customerCode,
      customerName: row.customerName,
      customerTier: row.customerTier,
      reason,
      reasonText,
      contextDate,
      lastContactDate,
      revenueCurrent: revenue?.current ?? null,
      revenuePrevious: revenue?.previous ?? null,
    };
  }

  /**
   * Câu gợi ý hiển thị. Nhóm "bị bỏ bê" kèm thêm tình trạng doanh số của
   * khách (chưa có / rơi) để sale biết cần liên lạc gì, không chỉ "gọi đi".
   */
  private suggestionText(
    reason: string,
    revenue?: SuggestionRevenueContext | null,
    silentDays?: number,
  ): string {
    const base = SUGGESTION_REASONS[reason] ?? reason;
    if (reason === 'key_chua_lien_lac' && silentDays !== undefined) {
      const days = Math.max(silentDays, SUGGESTION_KEY_GAP_DAYS);
      const baseText = `Khách KEY đã ${days} ngày không được liên lạc`;
      if (!revenue || revenue.current === null) return baseText;
      if (
        revenue.previous !== null &&
        revenue.previous > 0 &&
        revenue.current === 0
      ) {
        return `${baseText} · rơi doanh số (kỳ trước ${this.formatMoney(revenue.previous)}, kỳ này 0)`;
      }
      if (revenue.current === 0) {
        return `${baseText} · chưa có doanh số trong kỳ`;
      }
      return baseText;
    }
    if (reason === 'key_rut_doanh_so' && revenue) {
      return `${base} (kỳ trước ${this.formatMoney(revenue.previous ?? 0)}, kỳ này 0)`;
    }
    return base;
  }

  /** Định dạng tiền cho câu gợi ý — gọn (triệu/đồng) để vừa ô tooltip. */
  private formatMoney(value: number): string {
    if (!Number.isFinite(value)) return '0';
    if (value >= 1_000_000_000) {
      return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')} tỷ`;
    }
    if (value >= 1_000_000) {
      return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')} tr`;
    }
    if (value >= 1_000) {
      return `${(value / 1_000).toFixed(0)}k`;
    }
    return `${Math.round(value)}`;
  }

  // ------------------------------------------------------------- export

  async exportReport(query: KpiExportQueryDto, user: KpiUser) {
    const { saleId, department } = query;
    if (department !== undefined && (!department.trim() || saleId !== undefined)) {
      throw new BadRequestException('Chỉ chọn một Sale hoặc một nhóm để xuất');
    }
    const scopedExport = saleId !== undefined || department !== undefined;
    const window = this.resolveWindow(query);
    const { scored, definitions } = await this.buildScoredFor(
      saleId,
      window.from,
      window.to,
      user,
      window.quarter,
      { department },
    );
    const saleRows = [...scored.entries()].sort((a, b) => a[0] - b[0]);
    if (scopedExport && saleRows.length === 0) {
      throw new NotFoundException('Không có dữ liệu KPI trong phạm vi đã chọn');
    }
    const hasOtherSales = saleRows.some(([id]) => !this.kpiScope.isSelf(user, id));
    if (!scopedExport && hasOtherSales) {
      throw new ForbiddenException('Hãy chọn một Sale hoặc một nhóm để xuất báo cáo');
    }

    const percent = hasOtherSales && (await this.revenueView.getMode()) === 'percent';
    const moneyCriteria = new Set<string>(
      definitions
        .filter(({ metric }) => REVENUE_METRICS.includes(metric) || metric === 'debt_balance')
        .map(({ key }) => key),
    );
    const rows = saleRows.map(([id, data]) => ({
      saleId: id,
      data,
      departments: data.departments,
      revenue: this.saleRevenueRow(data),
      hideMoney: percent && !this.kpiScope.isSelf(user, id),
    }));
    const { from, to } = window;

    const wb = new ExcelJS.Workbook();
    wb.creator = 'saletracker';
    const summary = wb.addWorksheet('TONG KET');
    const criteriaNames = saleRows[0]?.[1].criteria.map((c) => c.name) ?? [];

    summary.addRow([
      `Báo cáo KPI khách hàng ${from} → ${to}${window.quarter ? ` (${window.quarter.label})` : ''}`,
    ]);
    summary.addRow([]);
    summary.addRow(['Sale', ...criteriaNames]);
    for (const { data, hideMoney } of rows) {
      summary.addRow([
        data.saleName,
        ...data.criteria.map((c) => this.criterionCell(c, hideMoney, moneyCriteria.has(c.key))),
      ]);
    }

    // Sheet phân phối — đúng hình bảng pivot lead gửi: Key x/y, Non x/y, Dso Key,
    // Dso Non, Tỷ lệ (DS Key), target quý, % đạt, đạt/không đạt; kèm hàng tổng
    // từng phòng và hàng tổng công ty.
    const distSheet = wb.addWorksheet('PHAN PHOI');
    distSheet.addRow([
      'Cấp',
      'Đối tượng',
      'Gặp khách (KH/chỉ tiêu)',
      'Key (phát sinh/tổng)',
      'Non (phát sinh/tổng)',
      'Dso Key',
      'Dso Non',
      'Tỷ lệ (DS Key)',
      'Chỉ tiêu quý',
      '% đạt',
      'Kết luận',
    ]);
    distSheet.addRow([]);
    distSheet.addRow([
      'SALE',
      saleId === undefined ? 'Sale trong phạm vi' : 'Sale đã chọn',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
    ]);
    const totals = saleId === undefined ? await this.rollupGroups(rows, window) : undefined;
    const addDistributionRow = (level: string, name: string, row: SaleRevenueRow) => {
      distSheet.addRow([
        level,
        name,
        this.visitText(row.visitCustomers),
        this.reachedText(row.keyCustomers),
        this.reachedText(row.nonCustomers),
        row.dsoKey,
        row.dsoNon,
        this.ratioText(row.keyShareRatio),
        row.quarterTarget,
        this.percentText(row.achievedPct),
        this.verdictText(row.verdict),
      ]);
    };
    for (const { data, revenue, hideMoney } of rows) {
      if (hideMoney) maskRevenueObjectPercent(revenue);
      addDistributionRow('Sale', data.saleName, revenue);
    }
    if (totals) {
      distSheet.addRow([]);
      distSheet.addRow(['NHÓM', 'Tổng theo phòng ban']);
      for (const group of totals.groups) {
        if (percent) maskRevenueObjectPercent(group);
        addDistributionRow('Nhóm', group.name, group);
      }
      if (department === undefined) {
        distSheet.addRow([]);
        addDistributionRow('CÔNG TY', 'Tổng công ty', totals.company);
      }
    }

    const detailSheet = wb.addWorksheet('CHI TIET');
    detailSheet.addRow([
      'Sale',
      'Nhóm',
      'Vai trò nhóm',
      'Mã MẸ',
      'Mã KH',
      'Tên khách hàng',
      'Loại',
      'Zalo',
      'Tin vào',
      'Tin ra',
      'Số đơn',
      'Số phiếu NKM',
      'Doanh số NKM',
      'DS nhóm',
      'Kết luận loại khách',
      ...criteriaNames,
    ]);
    for (const { data, hideMoney } of rows) {
      for (const customer of data.customers) {
        detailSheet.addRow([
          data.saleName,
          customer.row.groupId ? `Nhóm ${customer.row.groupId}` : '',
          customer.row.groupRole === 'ME'
            ? 'MẸ'
            : customer.row.groupRole === 'CON'
              ? 'CON'
              : '',
          customer.row.parentCustomerCode ?? '',
          customer.row.customerCode,
          customer.row.customerName,
          customer.row.customerTier ?? '',
          customer.zaloLinked ? 'Có' : 'Không',
          customer.totals.inbound,
          customer.totals.outbound,
          customer.totals.orders,
          hideMoney ? '' : this.occurrenceCell(customer.criteria),
          hideMoney ? '' : this.occurrenceRevenueCell(customer.criteria),
          hideMoney ? '' : (customer.groupRevenue?.lineTotal ?? ''),
          this.tierCell(customer.tierSummary),
          ...customer.criteria.map((c) => this.customerCell(c, hideMoney, moneyCriteria.has(c.key))),
        ]);
      }
    }

    const scopeSuffix = department !== undefined
      ? `_nhom-${department.replace(/[^a-zA-Z0-9_-]/g, '-')}`
      : saleId !== undefined ? `_sale-${saleId}` : '';
    const buffer = await wb.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(buffer),
      fileName: `bao-cao-kpi-khach-hang${scopeSuffix}_${from}_${to}.xlsx`,
    };
  }

  private criterionCell(c: SaleCriterion, hideMoney: boolean, moneyCriterion: boolean): string {
    if (c.overridden) return 'Không đạt (ghi đè)';
    if (c.status === 'no_data') return 'Thiếu dữ liệu';
    // Tiêu chí gợi ý đơn hàng: hiện đúng hai số lead cần — số gợi ý + giá trị
    if (c.orderSuggestion) return this.orderSuggestionText(c.orderSuggestion, hideMoney);
    if (hideMoney && moneyCriterion && c.scoringMode === 'ratio') {
      return c.actualValue === null ? '—' : `${c.actualValue}%`;
    }
    if (c.scoringMode === 'ratio') {
      const num = c.passedCriteria ?? c.numerator ?? 0;
      const den = c.totalCriteria ?? c.denominatorValue ?? 0;
      return `${c.actualValue}% (${num}/${den})`;
    }
    return c.status === 'pass'
      ? `Đạt (${c.passedCriteria ?? 0}/${c.totalCriteria ?? 0})`
      : `Không đạt (${c.passedCriteria ?? 0}/${c.totalCriteria ?? 0})`;
  }

  /** "12 đơn · 340.500.000đ (5/379 khách)" — số gợi ý và tổng giá trị. */
  private orderSuggestionText(detail: SaleOrderSuggestion, hideMoney: boolean): string {
    const count = `${detail.count} gợi ý`;
    const customers = `(${detail.customersWithOrders}/${detail.totalCustomers} khách)`;
    return hideMoney
      ? `${count} ${customers}`
      : `${count} · ${this.moneyText(detail.totalValue)} ${customers}`;
  }

  private moneyText(value: number): string {
    return `${Math.round(value).toLocaleString('vi-VN')}đ`;
  }

  private customerCell(c: CustomerCriterion, hideMoney: boolean, moneyCriterion: boolean): string {
    if (c.overridden) return 'Không đạt (ghi đè)';
    if (c.status === 'no_data') return '—';
    // Khách của tiêu chí gợi ý đơn hàng: số đơn chưa chốt + giá trị
    if (c.openOrderCount !== undefined) {
      if (c.openOrderCount === 0) return '—';
      const count = `${c.openOrderCount} đơn`;
      return hideMoney ? count : `${count} · ${this.moneyText(c.openOrderValue ?? 0)}`;
    }
    if (c.status === 'pass') return 'Đạt';
    if (c.status === 'fail') return 'Không đạt';
    return hideMoney && moneyCriterion ? '—' : `${c.actualValue}%`;
  }

  /** Số phiếu khách mua trong kỳ — ô của tiêu chí doanh số đúng loại khách. */
  private occurrenceCell(criteria: CustomerCriterion[]): number | string {
    const found = criteria.find(
      (criterion) =>
        (criterion.key === 'doanh_so_key' ||
          criterion.key === 'doanh_so_non') &&
        criterion.quantity !== undefined,
    );
    if (!found) return '';
    return found.quantity ?? 0;
  }

  /** Doanh số của khách trong kỳ (LineTotal, chưa VAT). */
  private occurrenceRevenueCell(
    criteria: CustomerCriterion[],
  ): number | string {
    const found = criteria.find(
      (criterion) => criterion.lineTotal !== undefined,
    );
    if (!found) return '';
    return found.lineTotal ?? 0;
  }

  /**
   * Kết luận theo loại khách: KEY phải đạt cả 4 tiêu chí, NON chỉ đếm "đạt x/4"
   * (không cho ra đạt/trượt).
   */
  private tierCell(summary: CustomerTierSummary | undefined): string {
    if (!summary || summary.applicable === 0) return '';
    if (summary.tier === 'KEY') {
      return summary.verdict === 'pass' ? 'Đạt toàn bộ' : 'Thiếu tiêu chí';
    }
    return `Đạt ${summary.passed}/${summary.applicable} tiêu chí`;
  }

  private reachedText(value: { reached: number; total: number }): string {
    return `${value.reached}/${value.total}`;
  }

  /** Cột "Gặp khách": số khách khác nhau đã gặp / chỉ tiêu (ratio mode → %). */
  private visitText(
    value: {
      reached: number;
      target: number | null;
      actualValue: number | null;
      scoringMode: string;
    } | null,
  ): string {
    if (!value) return '';
    if (value.scoringMode === 'ratio')
      return `${value.actualValue ?? 0}%/${value.target ?? '—'}%`;
    return `${value.reached}/${value.target ?? '—'}`;
  }

  private ratioText(value: number | null): string {
    if (value === null) return '';
    // 4 chữ số thập phân — doanh thu nhiều số lẻ nên giữ đủ như thiết kế §1.2
    return value.toFixed(4).replace('.', ',');
  }

  private percentText(value: number | null): string {
    if (value === null) return '';
    return `${String(value).replace('.', ',')}%`;
  }

  private verdictText(value: 'pass' | 'fail' | null): string {
    if (value === 'pass') return 'Đạt';
    if (value === 'fail') return 'Không đạt';
    return '';
  }

  // ------------------------------------------------------------- helpers

  private today(): string {
    return vnToday();
  }

  private shiftDate(date: string, days: number): string {
    return shiftDateStr(date, days);
  }

  private diffDays(earlier: string, later: string): number {
    return diffDateStr(earlier, later);
  }

  private lastDayWhere(
    days: ActivityDayRow[],
    predicate: (day: ActivityDayRow) => boolean,
  ): string | null {
    let latest: string | null = null;
    for (const day of days) {
      if (predicate(day) && (latest === null || day.stat_date > latest)) {
        latest = day.stat_date;
      }
    }
    return latest;
  }

  async getCustomerDetail(
    assignmentId: number,
    from: string,
    to: string,
    user: any,
  ) {
    // findOne đã kiểm tra tồn tại + phạm vi
    const detail = await this.customersService.findOne(assignmentId, user);
    const daily = await this.customersService.getResponseDaily(
      assignmentId,
      from,
      to,
      user,
    );

    return {
      customer: detail.customer,
      assignment: {
        assignmentId: detail.assignmentId,
        departmentSlug: detail.departmentSlug,
        customerTier: detail.customerTier,
        sale: detail.sale,
      },
      // Nhóm khách gộp (MẸ/CON + danh sách thành viên) cho modal chi tiết.
      group: detail.group ?? null,
      zaloAccounts: detail.zaloAccounts,
      ...daily,
    };
  }
}
