import { PricingRules } from '../sale-quote.constants';
import { AuthenticatedUser } from '../types/auth-user.type';
import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Product } from '../../products/product.entity';
import { Category } from '../../categories/category.entity';
import { CatalogQueryDto, PricingPreviewDto } from '../dto/settings.dto';
import { SaleCategoryQueryDto } from '../dto/category.dto';
import { SalePricingService } from './sale-pricing.service';
import { SaleSettingsService } from './sale-settings.service';
import { getUserId } from '../utils/entity-access.util';
import { stripHtml } from '../utils/text.util';

const MAX_SEARCH_TOKENS = 8;
export const EQUIVALENT_SEARCH_LIMIT = 20;

export interface EquivalentCatalogQuery {
  search?: string;
  productId?: number;
  category?: string;
  categoryId?: number;
  minPrice?: number;
  maxPrice?: number;
  limit: number;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function capacitySearchPattern(token: string): string | undefined {
  const parts = /^(\d+(?:[.,]\d+)?)([gt])b?$/.exec(token);
  if (!parts) return undefined;
  const [, amount, unit] = parts;
  // S1 may use G/GB, spaced units, or compact suffixes like 16GD5 and 512GSSD.
  // Match whole capacities so 16 GB cannot match 116G or 16Gbps.
  const number = amount.replace(/[.,]/, '[.,]');
  return `(^|[^[:alnum:]_])(ram|ssd|nvme)?[[:space:]]*(1[[:space:]]*[x×][[:space:]]*)?${number}[[:space:]]*${unit}b?(ddr[3-5]|d[3-5]|ssd|nvme)?([^[:alnum:]_]|$)`;
}

@Injectable()
export class SaleCatalogService {
  constructor(
    @InjectRepository(Product)
    private readonly productRepo: Repository<Product>,
    @InjectRepository(Category)
    private readonly categoryRepo: Repository<Category>,
    private readonly pricingService: SalePricingService,
    private readonly settingsService: SaleSettingsService,
  ) {}

  async search(query: CatalogQueryDto, user: AuthenticatedUser) {
    const { rows, total, page, pageSize } = await this.searchProducts(query);
    const rules = await this.settingsService.getEffectiveRules(getUserId(user));
    return { data: rows.map((product) => this.mapProduct(product, rules, false)), total, page, pageSize };
  }

  async searchForEquivalents({ search, productId, category, categoryId, minPrice, maxPrice, limit }: EquivalentCatalogQuery) {
    if (productId !== undefined) {
      const product = await this.productRepo.findOne({
        where: { id: productId, isActive: true },
        relations: { brand: true, category: true },
      });
      return {
        rows: product ? [product] : [],
        total: product ? 1 : 0,
        page: 1,
        pageSize: 1,
      };
    }
    const id = categoryId ?? (category && /^\d+$/.test(category) ? Number(category) : undefined);
    return this.searchProducts(
      { search, categoryId: id, minPrice, maxPrice, pageSize: Math.min(limit, EQUIVALENT_SEARCH_LIMIT) },
      { categoryName: id === undefined ? category : undefined },
    );
  }

  private async searchProducts(query: CatalogQueryDto, tool?: { categoryName?: string }) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.max(
      1,
      Math.min(Number(query.pageSize) || 20, 100),
    );

    const qb = this.productRepo
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.brand', 'b')
      .leftJoinAndSelect('p.category', 'c')
      .where('p.is_active = :active', { active: true });

    const searchPhrase = query.search?.trim().toLowerCase() ?? '';
    const tokenText = tool ? searchPhrase.replace(/\b(\d+(?:[.,]\d+)?)\s+([gt]b?)\b/g, '$1$2') : searchPhrase;
    const tokens = tokenText
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, MAX_SEARCH_TOKENS);

    if (tokens.length > 0) {
      const relevanceParts: string[] = [];
      tokens.forEach((token, index) => {
        const key = `keyword${index}`;
        const capacityPattern = tool ? capacitySearchPattern(token) : undefined;
        const operator = capacityPattern ? 'REGEXP' : 'LIKE';
        const nameMatch = `LOWER(p.product_name) ${operator} :${key}`;
        const codeMatch = `LOWER(p.product_code) ${operator} :${key}`;
        const descriptionMatch = tool ? ` OR LOWER(p.description) ${operator} :${key}` : '';
        qb.andWhere(`(${codeMatch} OR ${nameMatch}${descriptionMatch})`, {
          [key]: capacityPattern ?? `%${escapeLikePattern(token)}%`,
        });

        relevanceParts.push(
          `(CASE WHEN ${nameMatch} THEN 10 ELSE 0 END)`,
          `(CASE WHEN ${codeMatch} THEN 8 ELSE 0 END)`,
        );
      });

      const likePhrase = escapeLikePattern(searchPhrase);
      relevanceParts.push(
        '(CASE WHEN LOWER(p.product_name) = :phraseExact THEN 50 ELSE 0 END)',
        '(CASE WHEN LOWER(p.product_code) = :phraseExact THEN 50 ELSE 0 END)',
        '(CASE WHEN LOWER(p.product_name) LIKE :phrasePrefix THEN 20 ELSE 0 END)',
      );

      qb.addSelect(
        `(${relevanceParts.join(' + ')})`,
        'relevance_score',
      );
      qb.setParameter('phraseExact', searchPhrase);
      qb.setParameter('phrasePrefix', `${likePhrase}%`);
    }

    if (query.brand?.trim()) {
      qb.andWhere('LOWER(b.name) LIKE :brand', {
        brand: `%${escapeLikePattern(query.brand.trim().toLowerCase())}%`,
      });
    }

    let catIds: number[] = [];
    if (Array.isArray(query.categoryIds)) {
      catIds = (query.categoryIds as any[]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    } else if (typeof query.categoryIds === 'string' && (query.categoryIds as string).trim()) {
      catIds = (query.categoryIds as string)
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
    }

    if (catIds.length > 0) {
      qb.andWhere('c.id IN (:...catIds)', { catIds });
    } else if (query.categoryId) {
      qb.andWhere('c.id = :categoryId', { categoryId: query.categoryId });
    }

    if (tool?.categoryName) {
      qb.andWhere('(LOWER(c.cat_name) LIKE :categoryName OR LOWER(c.slug) LIKE :categoryName)', {
        categoryName: `%${escapeLikePattern(tool.categoryName.toLowerCase())}%`,
      });
    }

    if (query.inStock) {
      qb.andWhere('COALESCE(p.stock, 0) > 0');
    }

    if (query.hasPrice === true) {
      qb.andWhere('p.price IS NOT NULL AND p.price > 0');
    } else if (query.hasPrice === false) {
      qb.andWhere('(p.price IS NULL OR p.price <= 0)');
    }

    if (query.minPrice !== undefined) {
      qb.andWhere('p.price >= :minPrice', { minPrice: query.minPrice });
    }

    if (query.maxPrice !== undefined) {
      qb.andWhere('p.price <= :maxPrice', { maxPrice: query.maxPrice });
    }

    if (query.priceChanged) {
      qb.andWhere('p.priceChangedAt IS NOT NULL');
    }

    const sortOptions: Record<string, [string, 'ASC' | 'DESC']> = {
      price_asc: ['p.price', 'ASC'],
      price_desc: ['p.price', 'DESC'],
      stock_desc: ['p.stock', 'DESC'],
      updated_desc: ['p.updatedAt', 'DESC'],
      name_asc: ['p.productName', 'ASC'],
    };
    const [sortColumn, sortDirection] = sortOptions[query.sort ?? ''] ?? [
      'p.productName',
      'ASC',
    ];

    if (tokens.length > 0) {
      qb.orderBy('relevance_score', 'DESC');
      qb.addOrderBy(sortColumn, sortDirection);
    } else {
      qb.orderBy(sortColumn, sortDirection);
    }
    qb.addOrderBy('p.id', 'ASC');
    qb.skip((page - 1) * pageSize).take(pageSize);

    const [rows, total] = await qb.getManyAndCount();
    return { rows, total, page, pageSize };
  }

  /**
   * Danh mục dùng riêng cho Công cụ hỗ trợ báo giá.
   * Không áp dụng filter role/permission (khác GET /categories của PM).
   * Search tokenized + relevance giống GET /sale-quotes/catalog.
   */
  async listCategories(query: SaleCategoryQueryDto, limit?: number) {
    const qb = this.categoryRepo
      .createQueryBuilder('c')
      .select(['c.id', 'c.catName', 'c.slug'])
      .where('c.deleted_at IS NULL');

    const searchPhrase = query.search?.trim().toLowerCase() ?? '';
    const tokens = searchPhrase
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, MAX_SEARCH_TOKENS);

    if (tokens.length > 0) {
      const relevanceParts: string[] = [];

      tokens.forEach((token, index) => {
        const key = `catKeyword${index}`;
        qb.andWhere(
          `(LOWER(c.cat_name) LIKE :${key} OR LOWER(c.slug) LIKE :${key})`,
          { [key]: `%${escapeLikePattern(token)}%` },
        );

        relevanceParts.push(
          `(CASE WHEN LOWER(c.cat_name) LIKE :${key} THEN 10 ELSE 0 END)`,
          `(CASE WHEN LOWER(c.slug) LIKE :${key} THEN 8 ELSE 0 END)`,
        );
      });

      const likePhrase = escapeLikePattern(searchPhrase);
      relevanceParts.push(
        '(CASE WHEN LOWER(c.cat_name) = :catPhraseExact THEN 50 ELSE 0 END)',
        '(CASE WHEN LOWER(c.slug) = :catPhraseExact THEN 50 ELSE 0 END)',
        '(CASE WHEN LOWER(c.cat_name) LIKE :catPhrasePrefix THEN 20 ELSE 0 END)',
      );

      qb.addSelect(`(${relevanceParts.join(' + ')})`, 'relevance_score');
      qb.setParameter('catPhraseExact', searchPhrase);
      qb.setParameter('catPhrasePrefix', `${likePhrase}%`);
      qb.orderBy('relevance_score', 'DESC');
      qb.addOrderBy('c.cat_name', 'ASC');
    } else {
      qb.orderBy('c.cat_name', 'ASC');
    }

    qb.addOrderBy('c.id', 'ASC');
    if (limit !== undefined) qb.take(Math.min(limit, EQUIVALENT_SEARCH_LIMIT));

    const rows = await qb.getMany();
    return rows.map((row) => ({
      id: row.id,
      catName: row.catName,
      slug: row.slug ?? null,
    }));
  }

  async findOne(productId: number, user: AuthenticatedUser) {
    const product = await this.productRepo.findOne({
      where: { id: productId },
      relations: ['brand', 'category'],
    });
    if (!product) {
      throw new NotFoundException('Sản phẩm không tồn tại');
    }

    const rules = await this.settingsService.getEffectiveRules(
      getUserId(user),
    );
    return {
      ...this.mapProduct(product, rules, true),
      descriptionHtml: product.description ?? null,
    };
  }

  async previewPricing(dto: PricingPreviewDto, user: AuthenticatedUser) {
    const rules = await this.settingsService.getEffectiveRules(
      getUserId(user),
    );
    const productIds = dto.items
      .map((item) => Number(item.productId))
      .filter((id) => Number.isFinite(id) && id > 0);

    const products =
      productIds.length > 0
        ? await this.productRepo.find({ where: { id: In(productIds) } })
        : [];
    const productMap = new Map(products.map((product) => [product.id, product]));

    return {
      items: dto.items.map((item) => {
        const product = item.productId
          ? productMap.get(Number(item.productId))
          : undefined;
        const costPrice =
          item.costPrice !== undefined && item.costPrice !== null
            ? Number(item.costPrice)
            : product?.price ?? null;
        const salePrice = costPrice;
        return {
          productId: product?.id ?? item.productId ?? null,
          productCode: product?.productCode ?? null,
          productName: product?.productName ?? null,
          costPrice,
          suggestedPrice: salePrice,
          marginAmount: this.pricingService.marginAmount(salePrice, costPrice),
          marginPercent: this.pricingService.marginPercent(salePrice, costPrice),
          quantity: Math.max(1, Number(item.quantity) || 1),
        };
      }),
    };
  }

  private mapProduct(product: Product, rules: PricingRules, includeDescription: boolean) {
    const costPrice =
      product.price === null || product.price === undefined
        ? null
        : Number(product.price);
    const suggestedPrice = costPrice;
    const descriptionText = stripHtml(product.description);

    return {
      id: product.id,
      productCode: product.productCode,
      productName: product.productName,
      descriptionText: includeDescription
        ? descriptionText
        : descriptionText.slice(0, 300),
      brand: product.brand
        ? { id: product.brand.id, name: product.brand.name }
        : null,
      category: product.category
        ? {
            id: product.category.id,
            catName: product.category.catName,
          }
        : null,
      costPrice,
      suggestedPrice,
      displayPrice: suggestedPrice,
      marginAmount: this.pricingService.marginAmount(
        suggestedPrice,
        costPrice,
      ),
      marginPercent: this.pricingService.marginPercent(
        suggestedPrice,
        costPrice,
      ),
      warranty:
        product.warrantyMonths !== null && product.warrantyMonths !== undefined
          ? (product.warrantyMonths === 0 ? 'Không BH' : `BH ${product.warrantyMonths}T`)
          : null,
      warrantyMonths: product.warrantyMonths ?? null,
      previousPrice:
        product.previousPrice !== null && product.previousPrice !== undefined
          ? Number(product.previousPrice)
          : null,
      priceChangedAt: product.priceChangedAt ?? null,
      stock: product.stock ?? 0,
      isInStock: product.isInStock ?? false,
      isActive: product.isActive,
      syncedAt: product.syncedAt ?? null,
      updatedAt: product.updatedAt,
    };
  }
}
