import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Product } from '../../products/product.entity';
import { criteria, extractSpecs, identifiers, normalized, partNumber, productText, profileFor, sameSpec } from '../utils/equivalent-specs';
import { stripHtml } from '../utils/text.util';

@Injectable()
export class SaleEquivalentCatalogService {
  constructor(
    @InjectRepository(Product) private readonly products: Repository<Product>,
  ) {}

  async byCodes(codes: string[], activeOnly = true) {
    if (!codes.length) return new Map<string, Product>();
    const rows = await this.products.find({
      where: { productCode: In([...new Set(codes)]), ...(activeOnly ? { isActive: true } : {}) },
      relations: { category: true },
      order: { id: 'ASC' },
    });
    const result = new Map<string, Product>();
    for (const row of rows) {
      const key = row.productCode.trim().toLowerCase();
      if (!result.has(key)) result.set(key, row);
    }
    return result;
  }

  async resolve(query: string) {
    const text = stripHtml(query);
    const tokens = [...new Set([
      ...(text.length <= 255 && !/\s/.test(text) ? [text] : []),
      ...identifiers(text),
    ])].filter(Boolean);
    const codes = await this.byCodes(tokens);
    for (const token of tokens) {
      const product = codes.get(token.toLowerCase());
      if (product) return { product, pn: null };
    }

    if (/\s/.test(text)) {
      const titleMatches = await this.products.createQueryBuilder('p')
        .leftJoinAndSelect('p.category', 'c')
        .where('p.isActive = true')
        .andWhere('p.productName = :title', { title: text })
        .orderBy('p.id', 'ASC').take(10).getMany();
      const exact = titleMatches.filter((row) => normalized(row.productName) === normalized(text));
      if (exact.length && exact.every((row) => row.productCode === exact[0].productCode)) {
        return { product: exact[0], pn: partNumber(exact[0]) };
      }
    }

    // The S1 cache has no separate P/N column. Match only bounded identifiers
    // in the name or explicitly labelled in the description, never a substring.
    const pnTokens = tokens.filter((token) => /^[a-z0-9._/-]{4,60}$/i.test(token))
      .filter((token) => (tokens.length === 1 || token.length >= 5) &&
        !/^(?:i[3579][- ]?\d|\d{3}[vhu]$|(?:\d+[gt]b?\d*(?:ssd)?|\d+(?:fhd|uhd|hz)|\d+yrs?)$)/i.test(token))
      .slice(0, 20);
    if (!pnTokens.length) return null;
    const patterns = Object.fromEntries(pnTokens.map((token, index) => [
      'pn' + index, '%' + token.toLowerCase().replace(/[%_]/g, (char) => '\\' + char) + '%',
    ]));
    const profile = profileFor('', text);
    const requested = extractSpecs(profile, text);
    const matching = async (field: string) => {
      const condition = Object.keys(patterns).map((key) => field + ' LIKE :' + key).join(' OR ');
      const rows = await this.products.createQueryBuilder('p')
        .leftJoinAndSelect('p.category', 'c')
        .where('p.isActive = true')
        .andWhere('(' + condition + ')', patterns)
        .orderBy('p.id', 'ASC')
        .take(100)
        .getMany();
      // A shared P/N can identify multiple S1 variants; don't choose arbitrarily.
      if (rows.length === 100) return null;
      for (const token of pnTokens) {
        const matches = [...new Map(rows.filter((row) => partNumber(row, token))
          .map((row) => [row.productCode.toLowerCase(), row])).values()];
        if (matches.length === 1) return { product: matches[0], pn: token };

        // A chassis code such as PA14250 may cover several CPU/RAM/display variants.
        // Use the explicitly requested specs to identify a variant, never just the first row.
        const ranked = matches.flatMap((product) => {
          const facts = extractSpecs(profile, productText(product), product.warrantyMonths);
          const labels = Object.keys(criteria[profile].core).filter((label) => requested[label] && facts[label]);
          if (labels.some((label) => !sameSpec(label, requested[label], facts[label]))) return [];
          const score = labels.reduce((sum, label) => sum + (label === 'CPU' ? 3 : 1), 0);
          return [{ product, score }];
        }).sort((a, b) => b.score - a.score);
        if (ranked[0]?.score > 0 && ranked[0].score > (ranked[1]?.score ?? 0)) {
          return { product: ranked[0].product, pn: token };
        }
      }
      return null;
    };
    return (await matching('LOWER(p.productName)')) ?? matching('LOWER(LEFT(p.description, 4500))');
  }
}
