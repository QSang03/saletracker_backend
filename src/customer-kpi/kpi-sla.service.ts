import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  KpiSlaScreeningStatus,
  KpiSlaViolation,
  KpiSlaWaiveSource,
} from './kpi-sla-violation.entity';
import { KpiSlaResponseType } from './kpi-sla-interval.entity';
import { KpiAppeal, KpiAppealStatus } from './kpi-appeal.entity';
import { KpiScopeService, KpiUser } from './kpi-scope.service';
import { KpiSaleDirectoryService } from './kpi-sale-directory.service';
import { KpiCustomerNamesService } from './kpi-customer-names.service';
import { ZaloPythonApiClient } from './zalo-python-api.client';
import { slaDelayMinutes } from './kpi-sla-delay';
import { vnToday } from './vn-date';

export interface KpiSlaQuery {
  period?: string;
  saleId?: number;
  customerCode?: string;
  /** Khớp một phần tên/mã sale hoặc tên/mã khách. */
  search?: string;
  status?: 'all' | 'open' | 'responded' | 'none' | 'waived';
  page?: number;
  limit?: number;
}

export interface KpiSlaSummaryQuery {
  period?: string;
  saleId?: number;
}

/**
 * Đọc vi phạm SLA 2h (Python ghi) cho KPI customer.
 *
 * Quy tắc chấm: trong tháng, sale có ≥ 1 vi phạm CHƯA miễn → trượt tiêu chí
 * `sla_phan_hoi_2h`. `is_waived=1` (khiếu nại được duyệt) không tính.
 */
@Injectable()
export class KpiSlaService {
  private readonly logger = new Logger(KpiSlaService.name);

  constructor(
    @InjectRepository(KpiSlaViolation)
    private readonly violationRepo: Repository<KpiSlaViolation>,
    @InjectRepository(KpiAppeal)
    private readonly appealRepo: Repository<KpiAppeal>,
    private readonly customerNames: KpiCustomerNamesService,
    private readonly scope: KpiScopeService,
    private readonly saleDirectory: KpiSaleDirectoryService,
    private readonly zaloApi: ZaloPythonApiClient,
  ) {}

  /**
   * ẩn row đang chờ AI; row AI đã loại chỉ hiện khi người dùng chủ động xem
   * tab "Đã miễn trừ". NULL = dòng cũ trước tính năng, vẫn hiện bình thường.
   */
  private static screeningFilter(includeDismissed: boolean): string {
    const hidden = includeDismissed
      ? `'${KpiSlaScreeningStatus.PENDING}'`
      : `'${KpiSlaScreeningStatus.PENDING}', '${KpiSlaScreeningStatus.DISMISSED}'`;
    return `(v.screening_status IS NULL OR v.screening_status NOT IN (${hidden}))`;
  }

  private normalizePeriod(period?: string): string {
    const value = period ?? vnToday().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
      throw new BadRequestException('period phải có dạng YYYY-MM');
    }
    return value;
  }

  async listViolations(query: KpiSlaQuery, user: KpiUser): Promise<any> {
    const period = this.normalizePeriod(query.period);
    const userIds = await this.scope.scopeUserIds(user);
    if (query.saleId !== undefined) {
      this.scope.assertSaleInScope(query.saleId, userIds);
    }

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));

    if (userIds !== undefined && userIds.length === 0) {
      return { period, total: 0, page, limit, items: [] };
    }

    const qb = this.violationRepo
      .createQueryBuilder('v')
      .where('v.period = :period', { period })
      .andWhere(KpiSlaService.screeningFilter(query.status === 'waived'));
    if (query.saleId !== undefined) {
      qb.andWhere('v.sale_id = :saleId', { saleId: query.saleId });
    } else if (userIds !== undefined) {
      qb.andWhere('v.sale_id IN (:...userIds)', { userIds });
    }
    if (query.customerCode?.trim()) {
      qb.andWhere('v.customer_code = :customerCode', {
        customerCode: query.customerCode.trim(),
      });
    }
    switch (query.status) {
      case 'open':
        qb.andWhere('v.responded_time IS NULL');
        break;
      case 'responded':
        qb.andWhere('v.responded_time IS NOT NULL');
        break;
      case 'none':
        qb.andWhere('v.response_type = :none', {
          none: KpiSlaResponseType.NONE,
        });
        break;
      case 'waived':
        qb.andWhere('v.is_waived = :waived', { waived: true });
        break;
      default:
        break;
    }

    // Ô tìm kiếm chung: tên/mã sale HOẶC tên/mã khách. Dùng subquery để giữ
    // các bộ lọc khác dạng AND và không phải nạp sẵn danh sách ID.
    const search = query.search?.trim();
    if (search) {
      qb.andWhere(
        `(
          v.sale_id IN (
            SELECT u.id FROM users u
            WHERE u.deleted_at IS NULL
              AND (u.full_name LIKE :search OR u.employee_code LIKE :search)
          )
          OR v.customer_code IN (
            SELECT c.customer_code FROM customers c
            WHERE c.status <> 'deleted'
              AND (c.customer_code LIKE :search OR c.customer_name LIKE :search)
          )
          OR v.customer_code IN (
            SELECT c2.customer_code
            FROM customer_zalo z
            JOIN customer_assignments a ON a.id = z.assignment_id
            JOIN customers c2 ON c2.id = a.customer_id
            WHERE z.is_active = 1
              AND z.matched_name LIKE :search
          )
        )`,
        { search: `%${this.escapeLike(search)}%` },
      );
    }

    const [rows, total] = await qb
      .orderBy('v.inbound_time', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    const waivedByIds = [
      ...new Set(
        rows
          .map((row) => row.waived_by)
          .filter((id): id is number => id !== null && id !== undefined),
      ),
    ];
    const infos = await this.saleDirectory.loadSaleInfos([
      ...new Set([...rows.map((row) => row.sale_id), ...waivedByIds]),
    ]);
    const customerNames = await this.customerNames.load([
      ...new Set(rows.map((row) => row.customer_code)),
    ]);
    const previews = await this.loadInboundPreviews(rows);
    const appeals = rows.length
      ? await this.appealRepo.find({
          where: { violation_id: In(rows.map((row) => row.id)) },
          order: { created_at: 'DESC' },
        })
      : [];
    const appealByViolation = new Map<string, KpiAppeal>();
    for (const appeal of appeals) {
      const key = String(appeal.violation_id);
      if (!appealByViolation.has(key)) appealByViolation.set(key, appeal);
    }
    return {
      period,
      total,
      page,
      limit,
      items: rows.map((row) => {
        const appeal = appealByViolation.get(String(row.id));
        const approved = appeal?.status === KpiAppealStatus.APPROVED;
        const preview = previews.get(String(row.first_inbound_message_id));
        return {
          ...row,
          saleName: infos.get(row.sale_id)?.fullName ?? null,
          customerName: customerNames.get(row.customer_code) ?? null,
          delay_minutes: slaDelayMinutes(row),
          appeal_status: appeal?.status ?? 'none',
          waive_reason: row.is_waived
            ? (row.waive_reason ?? (approved ? appeal.reason : null))
            : null,
          waived_at: row.is_waived
            ? (row.waived_at ?? (approved ? appeal.reviewed_at : null))
            : null,
          waived_by_name:
            row.is_waived && row.waived_by
              ? (infos.get(row.waived_by)?.fullName ?? null)
              : null,
          /** appeal = duyệt khiếu nại; admin = admin hủy thủ công. */
          waive_source: row.is_waived
            ? (row.waive_source ??
              (approved ? 'appeal' : row.waived_by ? 'admin' : null))
            : null,
          first_inbound_content: preview?.content ?? null,
          first_inbound_content_type: preview?.contentType ?? null,
          first_inbound_sender_name: preview?.senderName ?? null,
          first_inbound_content_truncated: preview?.truncated ?? false,
          screening_status: row.screening_status ?? null,
          screening_category: row.screening_category ?? null,
          screening_reason: row.screening_reason ?? null,
          screening_confidence: row.screening_confidence ?? null,
          screened_at: row.screened_at ?? null,
          screening_model: row.screening_model ?? null,
        };
      }),
    };
  }

  /**
   * Sự kiện thu hồi tin nhắn Zalo (`content_type=SYSTEM`,
   * `content.action=undo_message`) — trả về id tin gốc mà nó trỏ tới.
   *
   * Không phải tin nhắn thật: modal SLA phải bỏ qua bản ghi này và đánh dấu
   * tin gốc bị thu hồi thay vì hiển thị thành bubble "(Tin nhắn trống)".
   */
  private parseUndoMessageTargets(message: any): {
    globalIds: string[];
    clientIds: string[];
  } | null {
    if (String(message?.content_type ?? '').toUpperCase() !== 'SYSTEM') {
      return null;
    }
    const raw = typeof message?.content === 'string' ? message.content.trim() : '';
    if (!raw.startsWith('{')) return null;
    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!data || typeof data !== 'object') return null;
    const action = data.action ?? data.systemAction;
    if (action !== 'undo_message' && action !== 'chat.undo') return null;

    let original = data.originalContent ?? data.actionData ?? {};
    if (typeof original === 'string') {
      try {
        original = JSON.parse(original);
      } catch {
        original = {};
      }
    }
    if (!original || typeof original !== 'object') original = {};
    const normalize = (value: unknown): string | null => {
      if (value === null || value === undefined) return null;
      const text = String(value).trim();
      return text && text !== '0' && text !== 'null' ? text : null;
    };
    const globalId = normalize(original.globalMsgId ?? original.deletedMessageId);
    const clientId = normalize(original.cliMsgId);
    return {
      globalIds: globalId ? [globalId] : [],
      clientIds: clientId ? [clientId] : [],
    };
  }

  /**
   * Tin nhắn Zalo lưu `content` dạng JSON (`{"text": ...}`, media có
   * `caption`/`title`). Chỉ trả phần chữ để FE hiển thị, không trả JSON thô.
   *
   * Tin chữ gửi từ Zalo Web (`action=rtf`) lưu `text` là object
   * `{"title": "..."}` thay vì chuỗi — phải bóc title ở trong.
   */
  private normalizeMessageContent(content: unknown): string {
    if (typeof content !== 'string') return '';
    const raw = content.trim();
    if (!raw.startsWith('{')) return raw;
    try {
      let data: any = JSON.parse(raw);
      // Một số bản ghi bị double-encode (JSON chứa chuỗi JSON).
      for (let i = 0; i < 3 && typeof data === 'string' && data.trim().startsWith('{'); i += 1) {
        try {
          data = JSON.parse(data);
        } catch {
          break;
        }
      }
      if (typeof data === 'string') return data;
      if (!data || typeof data !== 'object') return raw;
      for (const key of [
        'text',
        'caption',
        'title',
        'description',
        'address',
        'name',
        'displayName',
      ]) {
        const value = data[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          for (const nestedKey of [
            'title',
            'text',
            'content',
            'description',
            'caption',
            'name',
            'displayName',
            'address',
          ]) {
            const nested = value[nestedKey];
            if (typeof nested === 'string' && nested.trim()) return nested.trim();
          }
        }
      }
      return '';
    } catch {
      return raw;
    }
  }

  /**
   * Nội dung tin khách gửi đầu tiên của từng vi phạm (trích đoạn ≤ 500 ký tự).
   *
   * Gọi API Python theo lô id. Lỗi API Python không được làm hỏng danh sách
   * vi phạm — chỉ log và trả `null` cho phần nội dung.
   */
  private async loadInboundPreviews(
    rows: KpiSlaViolation[],
  ): Promise<
    Map<
      string,
      {
        content: string | null;
        contentType: string | null;
        senderName: string | null;
        truncated: boolean;
      }
    >
  > {
    const result = new Map<
      string,
      {
        content: string | null;
        contentType: string | null;
        senderName: string | null;
        truncated: boolean;
      }
    >();
    const ids = [
      ...new Set(
        rows
          .map((row) => row.first_inbound_message_id)
          .filter((id) => id !== null && id !== undefined),
      ),
    ];
    if (ids.length === 0) return result;
    try {
      const messages = await this.zaloApi.getMessagesByIds(ids, 5000);
      for (const message of messages) {
        const key = String(message?.id ?? '');
        if (!key) continue;
        const raw =
          typeof message?.content === 'string' ? message.content.trim() : '';
        const truncated = raw.length > 500;
        result.set(key, {
          content: raw ? (truncated ? `${raw.slice(0, 500)}…` : raw) : null,
          contentType: message?.content_type ?? null,
          senderName: message?.sender_name ?? null,
          truncated,
        });
      }
    } catch (error: any) {
      this.logger.warn(
        `Không tải được nội dung tin nhắn vi phạm SLA: ${error?.message ?? error}`,
      );
    }
    return result;
  }

  /**
   * Toàn bộ tin nhắn quanh thời điểm vi phạm để sale/admin đọc ngữ cảnh.
   *
   * Khung mặc định: trước tin khách 15 phút → sau phản hồi (hoặc hạn SLA + 2h)
   * 15 phút, tối đa 100 tin. Chỉ người trong phạm vi được xem vi phạm đó.
   */
  async getMessagesForViolation(
    id: number,
    user: KpiUser,
    limit = 100,
  ): Promise<any> {
    const row = await this.violationRepo.findOne({ where: { id } });
    if (!row) {
      throw new NotFoundException('Không tìm thấy vi phạm SLA');
    }
    this.scope.assertSaleInScope(
      row.sale_id,
      await this.scope.scopeUserIds(user),
    );

    const empty = {
      violationId: row.id,
      conversationId: row.conversation_id ?? null,
      inboundTime: row.inbound_time,
      slaDeadline: row.sla_deadline,
      respondedTime: row.responded_time,
      /** `message` = sale trả lời bằng tin, `call` = gọi lại, `none` = chưa. */
      responseType: row.response_type,
      firstInboundMessageId: row.first_inbound_message_id,
      slaWindow: {
        from: row.inbound_time,
        to: row.sla_deadline,
        durationMinutes: 120,
      },
      /** Tin sale trả lời muộn nhất sau hạn (nếu có). */
      lateReply: null as any,
      windowMessageCount: 0,
      omittedAfterDeadlineCount: 0,
      messages: [] as any[],
      totalCount: 0,
      providerTotalCount: 0,
    };
    if (!row.conversation_id) return empty;

    const inbound = new Date(row.inbound_time).getTime();
    if (!Number.isFinite(inbound)) return empty;
    const deadline = new Date(row.sla_deadline).getTime();
    const responded = row.responded_time
      ? new Date(row.responded_time).getTime()
      : null;
    const endBase =
      responded && responded > inbound
        ? Math.min(responded, inbound + 24 * 60 * 60 * 1000)
        : inbound + 2 * 60 * 60 * 1000;
    const fromTs = new Date(inbound - 15 * 60 * 1000).toISOString();
    const toTs = new Date(endBase + 15 * 60 * 1000).toISOString();

    const { items, totalCount } = await this.zaloApi.getConversationMessages({
      conversationId: Number(row.conversation_id),
      fromTs,
      toTs,
      limit: Math.min(200, Math.max(1, Number(limit) || 100)),
      sortOrder: 'asc',
    });

    // Sự kiện thu hồi (SYSTEM undo_message) trỏ tới globalMsgId/cliMsgId của
    // tin gốc. Tin gốc vẫn còn trong zalo_messages nên modal phải biết để
    // không hiển thị/đếm nó như tin thật.
    const undoGlobalIds = new Set<string>();
    const undoCliIds = new Set<string>();
    const undoRowIds = new Set<string>();
    for (const item of items) {
      const targets = this.parseUndoMessageTargets(item);
      if (!targets) continue;
      if (item?.id != null) undoRowIds.add(String(item.id));
      targets.globalIds.forEach((id) => undoGlobalIds.add(id));
      targets.clientIds.forEach((id) => undoCliIds.add(id));
    }
    const isRecalledMessage = (message: any): boolean => {
      const zaloId =
        message?.zalo_message_id != null
          ? String(message.zalo_message_id).trim()
          : '';
      if (zaloId && undoGlobalIds.has(zaloId)) return true;
      const clientId =
        message?.client_message_id != null
          ? String(message.client_message_id).trim()
          : '';
      return !!clientId && undoCliIds.has(clientId);
    };

    const messages = items
      // Bản ghi SYSTEM (undo_message/actionlist...) là sự kiện hệ thống,
      // không phải tin nhắn và scanner SLA cũng bỏ qua chúng.
      .filter((message) => {
        if (String(message?.content_type ?? '').toUpperCase() === 'SYSTEM') {
          return false;
        }
        return !undoRowIds.has(String(message?.id ?? ''));
      })
      .map((message) => {
        const timestamp = message?.timestamp ?? null;
        const at = timestamp ? new Date(timestamp).getTime() : NaN;
        const phase =
          !Number.isFinite(at) || !Number.isFinite(deadline)
            ? 'unknown'
            : at < inbound
              ? 'before'
              : at <= deadline
                ? 'in_window'
                : 'after_deadline';
        return {
          id: message?.id ?? null,
          content: this.normalizeMessageContent(message?.content),
          content_type: message?.content_type ?? 'TEXT',
          timestamp,
          is_outgoing: !!message?.is_outgoing,
          sender_name: message?.sender?.name ?? null,
          /** before = trước tin khách; in_window = trong 2h; after_deadline = sau hạn. */
          phase,
          is_first_inbound:
            String(message?.id ?? '') === String(row.first_inbound_message_id),
          is_recalled: isRecalledMessage(message),
          is_late_reply: false as boolean,
          delay_minutes: null as number | null,
        };
      });

    let lateReply: any = null;
    let lateMessageId: any = null;
    if (Number.isFinite(deadline)) {
      const late = messages.find(
        (message) =>
          message.is_outgoing &&
          message.phase === 'after_deadline' &&
          !message.is_recalled,
      );
      if (late) {
        const at = new Date(late.timestamp).getTime();
        late.is_late_reply = true;
        late.delay_minutes = Math.max(
          0,
          Math.round((at - deadline) / 60000),
        );
        lateMessageId = late.id;
        lateReply = {
          id: late.id,
          content: late.content,
          content_type: late.content_type,
          timestamp: late.timestamp,
          sender_name: late.sender_name,
          delay_minutes: late.delay_minutes,
        };
      }
    }

    // Timeline gọn: context trước tin khách + toàn bộ khung 2h + đúng tin sale
    // trả lời trễ đầu tiên. Các tin sau hạn khác (nếu có) chỉ đếm để FE báo
    // "N tin sau hạn", không đổ hết vào modal.
    const afterDeadline = messages.filter(
      (message) => message.phase === 'after_deadline',
    );
    const timeline = messages.filter(
      (message) =>
        message.phase === 'before' ||
        message.phase === 'in_window' ||
        message.phase === 'unknown',
    );
    const lateMessage = messages.find(
      (message) => message.id === lateMessageId,
    );
    if (lateMessage) timeline.push(lateMessage);

    return {
      ...empty,
      totalCount: timeline.length,
      providerTotalCount: totalCount,
      omittedAfterDeadlineCount: Math.max(
        0,
        afterDeadline.filter((message) => !message.is_recalled).length -
          (lateMessage ? 1 : 0),
      ),
      lateReply,
      windowMessageCount: messages.filter(
        (message) => message.phase === 'in_window' && !message.is_recalled,
      ).length,
      messages: timeline,
    };
  }

  /**
   * Admin miễn / bỏ miễn vi phạm thủ công (SLA ghi nhận sai, khách gọi điện...).
   *
   * Chỉ admin. Miễn thủ công bắt buộc có lý do và ghi đè kết quả khiếu nại
   * (nếu có) — báo cáo KPI đọc `is_waived` nên có hiệu lực ngay.
   */
  async setWaived(
    id: number,
    input: { waived: boolean; reason?: string },
    user: KpiUser,
  ): Promise<any> {
    if (!this.scope.roleNames(user).includes('admin')) {
      throw new ForbiddenException('Chỉ admin được hủy/miễn vi phạm SLA');
    }
    const row = await this.violationRepo.findOne({ where: { id } });
    if (!row) {
      throw new NotFoundException('Không tìm thấy vi phạm SLA');
    }

    if (input.waived) {
      const reason = (input.reason ?? '').trim();
      if (reason.length < 3) {
        throw new BadRequestException(
          'Cần nhập lý do hủy vi phạm (ít nhất 3 ký tự)',
        );
      }
      row.is_waived = true;
      row.waived_by = user.id ?? null;
      row.waive_source = KpiSlaWaiveSource.ADMIN;
      row.waive_reason = reason.slice(0, 500);
      row.waived_at = new Date();
    } else {
      row.is_waived = false;
      row.waived_by = null;
      row.waive_source = null;
      row.waive_reason = null;
      row.waived_at = null;
    }
    await this.violationRepo.save(row);
    return {
      id: row.id,
      is_waived: row.is_waived,
      waived_by: row.waived_by,
      waive_source: row.waive_source,
      waive_reason: row.waive_reason,
      waived_at: row.waived_at,
    };
  }

  /** Escape ký tự đại diện để `%`/`_` người dùng gõ không thành wildcard. */
  private escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (char) => `\\${char}`);
  }

  async summary(query: KpiSlaSummaryQuery, user: KpiUser): Promise<any> {
    const period = this.normalizePeriod(query.period);
    const userIds = await this.scope.scopeUserIds(user);
    if (query.saleId !== undefined) {
      this.scope.assertSaleInScope(query.saleId, userIds);
    }

    const qb = this.violationRepo
      .createQueryBuilder('v')
      .where('v.period = :period', { period })
      // pending chưa có quyết định, dismissed đã bị AI loại — cả hai không tính
      .andWhere(KpiSlaService.screeningFilter(false));
    if (query.saleId !== undefined) {
      qb.andWhere('v.sale_id = :saleId', { saleId: query.saleId });
    } else if (userIds !== undefined) {
      if (userIds.length === 0) {
        return {
          period,
          totalViolations: 0,
          totalWaived: 0,
          totalEffective: 0,
          sales: [],
        };
      }
      qb.andWhere('v.sale_id IN (:...userIds)', { userIds });
    }

    const rows = await qb
      .orderBy('v.sale_id', 'ASC')
      .addOrderBy('v.inbound_time', 'DESC')
      .getMany();
    const bySale = new Map<
      number,
      {
        total: number;
        waived: number;
        effective: number;
        lastInboundTime: Date | null;
      }
    >();
    for (const row of rows) {
      const bucket = bySale.get(row.sale_id) ?? {
        total: 0,
        waived: 0,
        effective: 0,
        lastInboundTime: null,
      };
      bucket.total += 1;
      if (row.is_waived) {
        bucket.waived += 1;
      } else {
        bucket.effective += 1;
      }
      if (
        !bucket.lastInboundTime ||
        row.inbound_time > bucket.lastInboundTime
      ) {
        bucket.lastInboundTime = row.inbound_time;
      }
      bySale.set(row.sale_id, bucket);
    }

    const infos = await this.saleDirectory.loadSaleInfos([...bySale.keys()]);
    const sales = [...bySale.entries()]
      .sort(([a], [b]) => a - b)
      .map(([saleId, bucket]) => ({
        saleId,
        saleName: infos.get(saleId)?.fullName ?? null,
        total: bucket.total,
        waived: bucket.waived,
        effective: bucket.effective,
        passed: bucket.effective === 0,
        lastInboundTime: bucket.lastInboundTime,
      }));

    const totalViolations = sales.reduce((sum, row) => sum + row.total, 0);
    const totalWaived = sales.reduce((sum, row) => sum + row.waived, 0);
    return {
      period,
      totalViolations,
      totalWaived,
      totalEffective: totalViolations - totalWaived,
      sales,
    };
  }

  /** Dùng cho engine KPI sau này: sale có vi phạm chưa miễn trong tháng không. */
  async getSaleStatus(
    saleId: number,
    period?: string,
  ): Promise<{
    saleId: number;
    period: string;
    violationCount: number;
    waivedCount: number;
    passed: boolean;
  }> {
    const normalized = this.normalizePeriod(period);
    const [violationCount, waivedCount] = await Promise.all([
      this.violationRepo
        .createQueryBuilder('v')
        .where('v.sale_id = :saleId', { saleId })
        .andWhere('v.period = :period', { period: normalized })
        .andWhere('v.is_waived = :waived', { waived: false })
        .andWhere(KpiSlaService.screeningFilter(false))
        .getCount(),
      this.violationRepo.count({
        where: { sale_id: saleId, period: normalized, is_waived: true },
      }),
    ]);
    return {
      saleId,
      period: normalized,
      violationCount,
      waivedCount,
      passed: violationCount === 0,
    };
  }

  /**
   * Đếm vi phạm CHƯA miễn theo sale trong khoảng ngày — dùng cho engine KPI
   * (báo cáo tháng/quý). Sale không có vi phạm không nằm trong Map (đọc = 0).
   */
  async countEffectiveBySale(
    saleIds: number[],
    from: string,
    to: string,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (saleIds.length === 0) return result;
    const rows = await this.violationRepo
      .createQueryBuilder('v')
      .select('v.sale_id', 'saleId')
      .addSelect('COUNT(*)', 'count')
      .where('v.sale_id IN (:...saleIds)', { saleIds })
      .andWhere('v.inbound_time >= :from', { from: `${from} 00:00:00` })
      .andWhere('v.inbound_time <= :to', { to: `${to} 23:59:59` })
      .andWhere('v.is_waived = :waived', { waived: false })
      .andWhere(KpiSlaService.screeningFilter(false))
      .groupBy('v.sale_id')
      .getRawMany<{ saleId: number | string; count: string }>();
    for (const row of rows) {
      result.set(Number(row.saleId), Number(row.count) || 0);
    }
    return result;
  }
}
