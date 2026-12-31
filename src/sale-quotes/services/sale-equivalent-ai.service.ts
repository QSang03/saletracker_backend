import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SaleEquivalentProgress, SaleEquivalentToolCall, SaleEquivalentToolExchange, ZaloPythonApiClient } from '../../customer-kpi/zalo-python-api.client';
import { Product } from '../../products/product.entity';
import { catalogItem, criteria, normalized, partNumber, productText, sameSpec, Profile, Specs } from '../utils/equivalent-specs';
import { EQUIVALENT_SEARCH_LIMIT, EquivalentCatalogQuery, SaleCatalogService } from './sale-catalog.service';

export const SALE_EQUIVALENT_MAX_STEPS = 30;
const MAX_CONSECUTIVE_FAILURES = 3;
const SEARCH_TIMEOUT_MS = 300000;
const FINAL_TURN_WINDOW_MS = 100000;
const MAX_DETAIL_PRODUCTS = 5;
const MAX_WEB_QUERIES = 8;
const DETAIL_TEXT_LENGTH = 2500;
const MAX_CONCURRENT_SEARCHES_PER_USER = 2;

function parseSearchArguments(call: SaleEquivalentToolCall): EquivalentCatalogQuery {
  const args = JSON.parse(call.arguments);
  const keys = call.name === 'search_s1_categories'
    ? ['search', 'limit']
    : ['search', 'product_id', 'category_id', 'category', 'min_price', 'max_price', 'limit'];
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
    Object.keys(args).some((key) => !keys.includes(key))) {
    throw new Error('Invalid search arguments');
  }

  const { search, product_id: productId, category, category_id: categoryId, min_price: minPrice, max_price: maxPrice, limit = call.name === 'search_s1_categories' ? 10 : EQUIVALENT_SEARCH_LIMIT } = args;
  if ((search != null && (typeof search !== 'string' || search.length > 255)) ||
    (productId != null && (!Number.isSafeInteger(productId) || productId < 1)) ||
    (category != null && (typeof category !== 'string' || category.length > 120))) {
    throw new Error('Invalid search or category');
  }
  const categoryName = category?.trim() || undefined;
  const effectiveId = categoryId ?? (categoryName && /^\d+$/.test(categoryName) ? Number(categoryName) : undefined);
  if (effectiveId !== undefined &&
    (!Number.isInteger(effectiveId) || effectiveId < 1 || effectiveId > 4294967295)) {
    throw new Error('Invalid category ID');
  }
  if ([minPrice, maxPrice].some((price) => price != null && (!Number.isSafeInteger(price) || price < 0)) ||
    (minPrice != null && maxPrice != null && minPrice > maxPrice)) {
    throw new Error('Invalid price range');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > EQUIVALENT_SEARCH_LIMIT) {
    throw new Error('Invalid limit');
  }
  return {
    search: search?.trim() || undefined,
    productId: productId ?? undefined,
    category: categoryName,
    categoryId: effectiveId,
    minPrice: minPrice ?? undefined,
    maxPrice: maxPrice ?? undefined,
    limit,
  };
}

function parseDetailIds(raw: string): number[] {
  const args = JSON.parse(raw);
  const ids = args?.ids;
  if (!Array.isArray(ids) || ids.length > MAX_DETAIL_PRODUCTS ||
    ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error('Invalid product IDs');
  }
  return [...new Set<number>(ids)];
}

function technicalText(product: Product, length = 650) {
  const warranty = product.warrantyMonths;
  return productText(product).slice(0, length) + (warranty == null ? '' : ` | Bảo hành: ${warranty} tháng`);
}

function toolProduct(product: Product, textLength?: number) {
  return {
    id: product.id,
    productCode: product.productCode,
    price: product.price ?? null,
    stock: product.stock ?? null,
    pn: partNumber(product),
    text: technicalText(product, textLength),
    category: product.category ? { id: product.category.id, name: product.category.catName } : null,
  };
}

interface Comparison {
  label: string;
  original?: string;
  replacement?: string;
  matches?: boolean;
}

export function compareKnown(profile: Profile, source: Specs, candidate: Specs) {
  const labels = [...Object.keys(criteria[profile].core), ...Object.keys(criteria[profile].optional), 'Bảo hành'];
  return labels.map((label): Comparison => ({
    label,
    original: source[label],
    replacement: candidate[label],
    matches: !!source[label] && !!candidate[label] && sameSpec(label, source[label], candidate[label]),
  }));
}

export function summarize(comparisons: Comparison[]) {
  const similar: string[] = [];
  const different: string[] = [];
  const unverified: string[] = [];
  for (const { label, original, replacement, matches } of comparisons) {
    if (!original || !replacement) {
      unverified.push(label + ': ' + (original ?? 'Chưa xác minh') + ' → ' + (replacement ?? 'Chưa xác minh'));
    } else if (matches) {
      similar.push(label + ': ' + original + (original === replacement ? '' : ' ↔ ' + replacement));
    } else {
      different.push(label + ': ' + original + ' → ' + replacement);
    }
  }
  return { similar, different, unverified };
}

function shortString(value: unknown, max: number) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function groundedComparisons(
  raw: unknown, source: string, candidate: string, sourceTitle: string, candidateTitle: string,
): Comparison[] {
  if (!Array.isArray(raw)) return [];
  const seenLabels = new Set<string>();
  const seenEvidence = new Set<string>();
  const originalText = normalized(source);
  const replacementText = normalized(candidate);
  return raw.slice(0, 10).flatMap((item) => {
    const label = shortString(item?.label, 60);
    const key = normalized(label);
    if (!key || seenLabels.has(key) || /^(ten|thuong hieu|hang|brand|name|ma hang|pn|p\/n|gia|ton kho)\b/.test(key)) return [];
    seenLabels.add(key);
    const left = shortString(item.original, 90);
    const right = shortString(item.replacement, 90);
    let original = left.length >= 2 && originalText.includes(normalized(left)) ? left : undefined;
    let replacement = right.length >= 2 && replacementText.includes(normalized(right)) ? right : undefined;
    const matches = item.matches === true;
    if (/^(cpu|processor|bo xu ly)(?:$|\s|[(:/])/.test(key)) {
      const cpuPattern = criteria.laptop.core.CPU;
      const sourceCpu = sourceTitle.match(cpuPattern)?.[0];
      const candidateCpu = candidateTitle.match(cpuPattern)?.[0];
      if (sourceCpu && candidateCpu && /\d{3}/.test(sourceCpu) && sameSpec('CPU', sourceCpu, candidateCpu)) {
        // Display the same model from both titles, independent of formatting in the AI response.
        original = sourceCpu;
        replacement = candidateCpu;
      }
    }
    const evidence = normalized(original ?? '') + '|' + normalized(replacement ?? '');
    if (original && replacement && seenEvidence.has(evidence)) return [];
    if (original && replacement) seenEvidence.add(evidence);
    return [{ label, original, replacement, matches }];
  });
}

@Injectable()
export class SaleEquivalentAiService {
  private readonly logger = new Logger(SaleEquivalentAiService.name);
  private readonly activeSearchesByUser = new Map<string, number>();
  private readonly inFlightSearches = new Map<string, Promise<unknown>>();

  constructor(
    private readonly catalog: SaleCatalogService,
    private readonly pythonApi: ZaloPythonApiClient,
  ) {}

  private async waitForSharedSearch<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) throw signal.reason ?? new Error('Search cancelled');
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error('Search cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  async search(
    query: string,
    original: Product | undefined,
    excluded: string[],
    requestSignal?: AbortSignal,
    onProgress?: (progress: SaleEquivalentProgress) => void,
    userKey = "anonymous",
  ) {
    const searchKey = [userKey, normalized(query), original?.id ?? original?.productCode ?? 'unresolved'].join('|');
    const existing = this.inFlightSearches.get(searchKey);
    if (existing) return this.waitForSharedSearch(existing, requestSignal);

    const promise = this.executeSearch(query, original, excluded, requestSignal, onProgress, userKey);
    this.inFlightSearches.set(searchKey, promise);
    try {
      return await this.waitForSharedSearch(promise, requestSignal);
    } finally {
      if (this.inFlightSearches.get(searchKey) === promise) this.inFlightSearches.delete(searchKey);
    }
  }

  private async executeSearch(
    query: string,
    original: Product | undefined,
    excluded: string[],
    requestSignal?: AbortSignal,
    onProgress?: (progress: SaleEquivalentProgress) => void,
    userKey = "anonymous",
  ) {
    const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
    const closeSearchAt = performance.now() + SEARCH_TIMEOUT_MS - FINAL_TURN_WINDOW_MS;
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
    while ((this.activeSearchesByUser.get(userKey) ?? 0) >= MAX_CONCURRENT_SEARCHES_PER_USER) {
      await delay(100, undefined, { signal });
    }
    this.activeSearchesByUser.set(userKey, (this.activeSearchesByUser.get(userKey) ?? 0) + 1);
    const releaseSearchSlot = () => {
      const active = (this.activeSearchesByUser.get(userKey) ?? 1) - 1;
      if (active <= 0) this.activeSearchesByUser.delete(userKey);
      else this.activeSearchesByUser.set(userKey, active);
    };
    const requestId = randomUUID();
    const history: SaleEquivalentToolExchange[] = [];
    const discovered = new Map<number, Product>();
    const detailed = new Set<number>();
    const webCache = new Map<string, string>();
    const searchCache = new Map<string, string>();
    const excludedCodes = [...excluded, ...(original ? [original.productCode] : [])];
    const seenCodes = new Set(excludedCodes.map((code) => code.trim().toLowerCase()));
    const source = { query, catalog: original ? toolProduct(original, 4500) : null };
    let failures = 0;
    let stepTimedOut = false;
    let productSearchCompleted = false;
    let finishWithExistingProducts = false;
    let protocol: 'native' | 'json' = 'native';
    let progress: SaleEquivalentProgress | undefined;

    try {
      for (let step = 1; step <= SALE_EQUIVALENT_MAX_STEPS; step++) {
        signal.throwIfAborted();
        const allowSearch = step < SALE_EQUIVALENT_MAX_STEPS &&
          !finishWithExistingProducts && !(discovered.size && performance.now() >= closeSearchAt);
        const response = await this.pythonApi.stepSaleEquivalents({
          original: source,
          request_id: requestId,
          excluded_codes: excludedCodes.slice(0, 100),
          history,
          allow_search: allowSearch,
          protocol,
        }, signal).catch((error: unknown) => {
          if (signal.aborted || ++failures >= MAX_CONSECUTIVE_FAILURES) throw error;
          return null;
        });
        if (!response) {
          await delay(250 * 2 ** (failures - 1), undefined, { signal });
          continue;
        }
        if (response.kind === 'timeout') {
          stepTimedOut = true;
          if (++failures >= MAX_CONSECUTIVE_FAILURES) break;
          if (discovered.size) finishWithExistingProducts = true;
          await delay(250 * 2 ** (failures - 1), undefined, { signal });
          continue;
        }
        stepTimedOut = false;
        failures = 0;
        progress = response.progress ?? progress;
        if (progress) onProgress?.(progress);

        if (response.kind === 'verification_invalid') {
          return { status: 'verification_invalid' as const, data: [], reason: response.reason, progress };
        }
        if (response.kind === 'unavailable') {
          return { status: 'unavailable' as const, data: [], progress };
        }
        if (response.kind === 'switch_protocol') {
          if (protocol === 'json') return { status: 'unavailable' as const, data: [] };
          protocol = 'json';
          continue;
        }
        if (response.kind === 'record') {
          history.push(response.exchange);
          continue;
        }
        if (response.kind === 'final') {
          this.logger.warn(`AI final score handoff: resultIds=${response.results.map((item) => item.id).join(',')} discoveredIds=${[...discovered.keys()].join(',')}`);
          if (!productSearchCompleted) throw new Error('AI chưa thực hiện truy vấn S1 hợp lệ.');
          const eligible = [...discovered.values()].filter((product) =>
            !seenCodes.has(product.productCode.trim().toLowerCase()) &&
            (original || normalized(query) !== normalized(product.productName)),
          );
          const originalText = [query, source.catalog?.text ?? ''].join(' ');
          const data = response.results.flatMap((item) => {
            const candidateId = Number(item?.id);
            const product = Number.isInteger(candidateId) ? discovered.get(candidateId) : undefined;
            const score = Number.isFinite(Number(item.score)) ? Number(item.score) : 0;
            if (!product || score < 2) return [];
            const code = product.productCode.trim().toLowerCase();
            if (seenCodes.has(code) || (!original && normalized(query) === normalized(product.productName))) return [];
            seenCodes.add(code);
            const candidateText = technicalText(product, detailed.has(product.id) ? DETAIL_TEXT_LENGTH : undefined);
            const comparisons = groundedComparisons(
              item.comparisons, originalText, candidateText, original?.productName ?? query, product.productName,
            );
            return { ...catalogItem(product), score, suitable: true as const, deductions: item.deductions ?? [], ...summarize(comparisons) };
          });
          this.logger.warn(`AI final mapped result count=${data.length} ids=${data.map((item) => item.id).join(',')}`);
          const eligibleById = new Map(eligible.map((product) => [product.id, product]));
          const notApproved = response.results.flatMap((item) => {
            const candidateId = Number(item?.id);
            const product = Number.isInteger(candidateId) ? eligibleById.get(candidateId) : undefined;
            const score = Number.isFinite(Number(item.score)) ? Number(item.score) : 0;
            if (!product || score >= 2 ||
              seenCodes.has(product.productCode.trim().toLowerCase())) return [];
            return [{
              ...catalogItem(product), score, suitable: false, rejection: 'insufficient' as const,
              missing: shortString(item.missing, 200),
            }];
          });
          // Preserve pending for older clients; the new UI reads all AI rejection categories.
          const pending = notApproved.filter((row) => row.rejection === 'insufficient');
          if (data.length) return { status: 'ok' as const, data, pending, rejected: notApproved, progress };
          if (!eligible.length) return { status: 'no-candidates' as const, data, progress };
          const rejectedIds = new Set(notApproved.filter((item) =>
            item.rejection && item.rejection !== 'insufficient',
          ).map((item) => item.id));
          return {
            status: eligible.every((product) => rejectedIds.has(product.id)) ? 'no-match' as const : 'insufficient' as const,
            data, pending, rejected: notApproved, progress,
          };
        }
        if (!allowSearch) break;

        const call = response.call;
        if (call.name === 'search_web') {
          let output: string;
          try {
            const args = JSON.parse(call.arguments);
            const term = typeof args?.query === 'string' ? args.query.trim().replace(/ +/g, ' ') : '';
            const key = term.toLowerCase();
            const cached = webCache.get(key);
            if (!/^[\p{L}\p{M}0-9 +()./_-]{3,120}$/u.test(term)) {
              output = JSON.stringify({ error: 'Không có truy vấn công khai hợp lệ. Tiếp tục với dữ liệu S1.' });
            } else if (cached) {
              output = cached;
            } else if (webCache.size >= MAX_WEB_QUERIES || performance.now() + 6500 >= closeSearchAt) {
              output = JSON.stringify({ error: 'Hết lượt tra web. Tiếp tục với dữ liệu hiện có.' });
            } else {
              output = await this.pythonApi.searchEquivalentWeb(term, signal).catch(() => {
                signal.throwIfAborted();
                return JSON.stringify({ error: 'Web unavailable' });
              });
              webCache.set(key, output);
            }
          } catch {
            signal.throwIfAborted();
            output = JSON.stringify({ error: 'Không tra được web. Không suy đoán hiệu năng.' });
          }
          history.push({ ...call, output });
          continue;
        }
        if (call.name === 'get_s1_product_details') {
          let output: string;
          try {
            const ids = parseDetailIds(call.arguments);
            const products = ids.flatMap((id) => {
              const product = discovered.get(id);
              if (!product) return [];
              detailed.add(id);
              return [toolProduct(product, DETAIL_TEXT_LENGTH)];
            });
            output = JSON.stringify({
              details: products,
              unknown_ids: ids.filter((id) => !discovered.has(id)),
            });
          } catch {
            output = JSON.stringify({ error: 'Truyền ids gồm tối đa 5 ID sản phẩm đã tìm thấy qua search_s1_products.' });
          }
          history.push({ ...call, output });
          continue;
        }
        const findCategories = call.name === 'search_s1_categories';
        let filters: EquivalentCatalogQuery;
        try {
          filters = parseSearchArguments(call);
        } catch {
          const error = findCategories
            ? 'Tham số không hợp lệ. Dùng search dạng chuỗi và limit từ 1 đến 20.'
            : 'Tham số không hợp lệ. Dùng category_id là ID số nguyên dương, khoảng giá VND hợp lệ và limit từ 1 đến 20.';
          history.push({ ...call, output: JSON.stringify({ error }) });
          continue;
        }

        const cacheKey = JSON.stringify([call.name, filters]);
        const cached = searchCache.get(cacheKey);
        if (cached) {
          history.push({ ...call, output: cached });
          continue;
        }
        let output: string;
        if (findCategories) {
          const rows = await this.catalog.listCategories({ search: filters.search }, filters.limit);
          output = JSON.stringify({ categories: rows.map(({ id, catName, slug }) => ({ id, name: catName, slug })) });
        } else {
          const { rows, total } = await this.catalog.searchForEquivalents(filters);
          const products = rows.slice(0, filters.limit);
          for (const product of products) discovered.set(product.id, product);
          output = JSON.stringify({ total, products: products.map((product) => toolProduct(product)) });
          productSearchCompleted = true;
        }
        searchCache.set(cacheKey, output);
        history.push({ ...call, output });
      }
      this.logger.warn('AI tìm sản phẩm tương đương dừng khi hết ngân sách bước hoặc retry.');
    } catch {
      if (!requestSignal?.aborted) this.logger.warn('Không nhận được đánh giá hợp lệ từ API Python hoặc tra cứu S1 lỗi.');
    } finally {
      releaseSearchSlot();
    }
    return { status: stepTimedOut || timeout.aborted ? 'timeout' as const : 'unavailable' as const, data: [], progress };
  }
}
