import { Injectable, ServiceUnavailableException } from '@nestjs/common';

/**
 * Client gọi API Python (zalo_entities_api, FastAPI port 5555).
 *
 * Quy tắc kiến trúc: backend NestJS KHÔNG đọc DB Zalo — dữ liệu liên hệ /
 * tài khoản Zalo chỉ lấy qua API này (header x-master-key, cùng MASTER_KEY
 * trong .env hai bên) hoặc do job Python bổ sung thẳng vào main DB.
 */
export interface PythonZaloAccount {
  accountId: number;
  userId: number | null;
  displayName: string | null;
  isActive: boolean;
}

export interface PythonZaloContact {
  accountId: number;
  userId: number | null;
  zaloContactId: string;
  displayName: string | null;
}

export interface SaleEquivalentToolCall {
  id: string;
  name: 'search_s1_products' | 'search_s1_categories' | 'get_s1_product_details' | 'search_web';
  arguments: string;
}

export interface SaleEquivalentToolExchange extends Omit<SaleEquivalentToolCall, 'name'> {
  name: SaleEquivalentToolCall['name'] | 'read_web_page' | 'finish_verification' | 'extract_product_profiles';
  output: string;
}

export interface SaleEquivalentProgressStep {
  id: string;
  label: string;
  status: 'done' | 'running' | 'pending' | 'skipped';
}

export interface SaleEquivalentProgress {
  current: string;
  completed: string[];
  steps: SaleEquivalentProgressStep[];
  web_available: boolean;
  web_disabled_this_turn: boolean;
}

type SaleEquivalentStep =
  | { kind: 'record'; exchange: SaleEquivalentToolExchange; progress?: SaleEquivalentProgress }
  | { kind: 'search'; call: SaleEquivalentToolCall; progress?: SaleEquivalentProgress }
  | { kind: 'final'; results: Array<{ id: number; score: number; suitable: boolean; missing?: string | null; deductions?: string[]; rejection?: 'upgrade' | 'downgrade' | 'not-equivalent' | 'insufficient' | null; comparisons: unknown }>; progress?: SaleEquivalentProgress }
  | { kind: 'switch_protocol'; progress?: SaleEquivalentProgress }
  | { kind: 'unavailable'; progress?: SaleEquivalentProgress }
  | { kind: 'verification_invalid'; reason: string; progress?: SaleEquivalentProgress }
  | { kind: 'timeout'; progress?: SaleEquivalentProgress };

/**
 * Timeout mỗi request — API Python có endpoint chậm (query contacts quét toàn
 * bảng tin nhắn, đo thực tế 7–20s) nên để dài hơn API NKM mới đủ.
 */
const REQUEST_TIMEOUT_MS = 60000;
// A Python step may contain three gateway attempts (each can take ~30s).
// Do not let NestJS return timeout while the Python request is still running.
const EQUIVALENT_STEP_TIMEOUT_MS = 240000;

@Injectable()
export class ZaloPythonApiClient {
  private readonly baseUrl = (
    process.env.PYTHON_API_URL ||
    process.env.CONTACTS_API_BASE_URL ||
    'http://127.0.0.1:5555'
  ).replace(/\/$/, '');
  private readonly masterKey = process.env.MASTER_KEY || '';

  async sendQuote(payload: {
    user_id: number;
    message_content: string;
    zalo_customer_id: string;
    customer_type: 'group' | 'private';
    msg_id: string;
    send_function?: string;
    notes?: string;
  }): Promise<{
    success: boolean;
    message?: string;
    error?: string;
    data?: any;
  }> {
    if (!this.masterKey) {
      throw new ServiceUnavailableException(
        'Chưa cấu hình MASTER_KEY — không gọi được API Python (zalo_entities_api)',
      );
    }

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/send-message/quote`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-master-key': this.masterKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error: any) {
      throw new ServiceUnavailableException(
        `Không kết nối được API Python (${this.baseUrl}): ${error?.message}`,
      );
    }

    const json: any = await res.json().catch(() => null);
    if (!res.ok) {
      const detail =
        json?.detail || json?.message || `API Python trả HTTP ${res.status}`;
      throw new ServiceUnavailableException(String(detail));
    }
    return json;
  }

  private async getData(
    path: string,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<any[]> {
    if (!this.masterKey) {
      throw new ServiceUnavailableException(
        'Chưa cấu hình MASTER_KEY — không gọi được API Python (zalo_entities_api)',
      );
    }
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        headers: { 'x-master-key': this.masterKey },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error: any) {
      throw new ServiceUnavailableException(
        `Không kết nối được API Python (${this.baseUrl}): ${error?.message}`,
      );
    }
    if (!res.ok) {
      throw new ServiceUnavailableException(
        `API Python ${path} trả HTTP ${res.status}`,
      );
    }
    const json: any = await res.json();
    return Array.isArray(json?.data) ? json.data : [];
  }

  /**
   * Nội dung nhiều tin nhắn theo id (tối đa 200/lần).
   *
   * Dùng cho danh sách vi phạm SLA: mỗi vi phạm chỉ cần tin khách gửi đầu tiên
   * để sale nhận ra ngữ cảnh. Batch một request thay vì gọi theo hội thoại.
   */
  async getMessagesByIds(
    messageIds: Array<number | string>,
    timeoutMs: number = 15000,
  ): Promise<any[]> {
    const ids = [
      ...new Set(
        messageIds
          .map((id) => String(id ?? '').trim())
          .filter((id) => Boolean(id) && id !== '0'),
      ),
    ];
    const result: any[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const rows = await this.getData(
        `/web/messages/by-ids?ids=${encodeURIComponent(chunk.join(','))}`,
        timeoutMs,
      );
      result.push(...rows);
    }
    return result;
  }

  /**
   * Tin nhắn của một hội thoại trong khung giờ chính xác đến giây.
   *
   * Dùng cho drill-down "khoảng chờ" của trang thời gian phản hồi: truyền
   * from_ts/to_ts (ISO 8601, chấp nhận đuôi Z) để API Python lọc đúng
   * zalo_messages.timestamp thay vì chỉ theo ngày (from_date/to_date).
   * Python trả về đã include tên sender (user nếu outgoing, contact nếu khách).
   */
  async getConversationMessages(opts: {
    conversationId: number;
    fromTs?: string;
    toTs?: string;
    page?: number;
    limit?: number;
    sortOrder?: 'asc' | 'desc';
  }): Promise<{ items: any[]; totalCount: number }> {
    if (!this.masterKey) {
      throw new ServiceUnavailableException(
        'Chưa cấu hình MASTER_KEY — không gọi được API Python (zalo_entities_api)',
      );
    }

    const params = new URLSearchParams();
    params.set('conversation_id', String(opts.conversationId));
    if (opts.fromTs) params.set('from_ts', opts.fromTs);
    if (opts.toTs) params.set('to_ts', opts.toTs);
    if (opts.page && opts.page > 1) params.set('page', String(opts.page));
    params.set('limit', String(Math.min(opts.limit ?? 50, 200)));
    params.set('sort_order', opts.sortOrder ?? 'asc');
    params.set('include_quotes', 'false');

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/web/messages?${params.toString()}`, {
        headers: { 'x-master-key': this.masterKey },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error: any) {
      throw new ServiceUnavailableException(
        `Không kết nối được API Python (${this.baseUrl}): ${error?.message}`,
      );
    }
    if (!res.ok) {
      throw new ServiceUnavailableException(
        `API Python /web/messages trả HTTP ${res.status}`,
      );
    }

    const json: any = await res.json().catch(() => null);
    return {
      items: Array.isArray(json?.data) ? json.data : [],
      totalCount: Number(json?.pagination?.total_count ?? 0),
    };
  }

  async searchEquivalentWeb(query: string, signal: AbortSignal): Promise<string> {
    const response = await fetch(`${this.baseUrl}/sale-quotes/equivalents/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-master-key': this.masterKey },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
      body: JSON.stringify({ query }),
    });
    if (!response.ok) throw new Error('Web search unavailable');
    return JSON.stringify(await response.json());
  }

  async stepSaleEquivalents(payload: {
    original: { query: string; catalog: unknown };
    request_id: string;
    excluded_codes: string[];
    history: SaleEquivalentToolExchange[];
    allow_search: boolean;
    protocol: 'native' | 'json';
  }, signal: AbortSignal): Promise<SaleEquivalentStep> {
    if (!this.masterKey.trim()) {
      throw new ServiceUnavailableException('Chưa cấu hình MASTER_KEY cho API Python');
    }

    const res = await fetch(`${this.baseUrl}/sale-quotes/equivalents/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-master-key': this.masterKey,
      },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(EQUIVALENT_STEP_TIMEOUT_MS)]),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new ServiceUnavailableException(`API Python trả HTTP ${res.status} khi đánh giá sản phẩm tương đương`);
    }
    const step = await res.json();
    const progress = step?.progress as SaleEquivalentProgress | undefined;
    if (step?.kind === 'record' &&
      (step.exchange?.name === 'read_web_page' || step.exchange?.name === 'finish_verification' ||
        step.exchange?.name === 'extract_product_profiles') &&
      typeof step.exchange.id === 'string' && typeof step.exchange.arguments === 'string' &&
      typeof step.exchange.output === 'string') {
      return { kind: 'record', exchange: step.exchange, progress };
    }
    if (step?.kind === 'search' && typeof step.call?.id === 'string' &&
      (step.call.name === 'search_s1_products' || step.call.name === 'search_s1_categories' ||
        step.call.name === 'get_s1_product_details' || step.call.name === 'search_web') &&
        typeof step.call.arguments === 'string') return { ...step, progress };
    if (step?.kind === 'verification_invalid' && typeof step.reason === 'string') {
      return { kind: 'verification_invalid', reason: step.reason, progress };
    }
    if (step?.kind === 'switch_protocol' || step?.kind === 'unavailable' || step?.kind === 'timeout') return { kind: step.kind, progress };
    if (step?.kind === 'final' && Array.isArray(step.results)) {
      return { kind: 'final', results: step.results.slice(0, 20), progress };
    }
    throw new ServiceUnavailableException('Phản hồi đánh giá của API Python không hợp lệ');
  }

  /** Tài khoản Zalo theo nhân viên (za.user_id) — tối đa 200 dòng/lần. */
  async getAccounts(limit = 200): Promise<PythonZaloAccount[]> {
    const rows = await this.getData(
      `/web/accounts?limit=${Math.min(limit, 200)}`,
    );
    return rows.map((r) => ({
      accountId: Number(r.id),
      userId: r.user_id == null ? null : Number(r.user_id),
      displayName: r.display_name ?? null,
      isActive: !!r.is_active,
    }));
  }

  /**
   * Liên hệ theo tài khoản của một nhân viên, tìm theo tên hoặc mã liên hệ.
   * Python hỗ trợ phân trang (page/limit ≤ 200) — truyền `page` để lấy các
   * trang sau khi tài khoản có nhiều hơn 200 liên hệ.
   */
  async getContacts(opts: {
    userId?: number;
    search?: string;
    limit?: number;
    page?: number;
  }): Promise<PythonZaloContact[]> {
    const params = new URLSearchParams();
    params.set('limit', String(Math.min(opts.limit ?? 50, 200)));
    if (opts.page && opts.page > 1) params.set('page', String(opts.page));
    if (opts.userId != null) params.set('user_id', String(opts.userId));
    if (opts.search) params.set('search', opts.search);
    const rows = await this.getData(`/web/contacts?${params.toString()}`);
    return rows
      .filter((r) => r.is_active !== 0 && r.is_active !== false)
      .map((r) => ({
        accountId: Number(r.zalo_account_id),
        userId: r.user_id == null ? null : Number(r.user_id),
        zaloContactId: String(r.zalo_contact_id ?? ''),
        displayName: r.display_name ?? null,
      }))
      .filter((r) => r.zaloContactId && r.zaloContactId !== '0');
  }

  /**
   * Tên hiển thị của nhiều contact theo zalo_contact_id.
   *
   * Dùng endpoint batch `/web/contacts/by-ids` (tối đa 200 id/lần) thay vì
   * gọi search từng contact — search có thể mất 7–20s mỗi lần.
   */
  async getContactNamesByIds(
    zaloContactIds: string[],
    opts?: { timeoutMs?: number },
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        zaloContactIds
          .map((id) => String(id).trim())
          .filter((id) => Boolean(id) && id !== '0'),
      ),
    ];
    const names = new Map<string, string>();
    const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;

    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const rows = await this.getData(
        `/web/contacts/by-ids?ids=${encodeURIComponent(chunk.join(','))}`,
        timeoutMs,
      );
      for (const row of rows) {
        const contactId = String(row.zalo_contact_id ?? '').trim();
        const displayName = row.display_name;
        if (contactId && displayName && !names.has(contactId)) {
          names.set(contactId, String(displayName));
        }
      }
    }

    return names;
  }
}
