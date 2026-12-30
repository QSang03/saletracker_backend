import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as ExcelJS from 'exceljs';
import { Repository } from 'typeorm';
import { SaleProductEquivalent } from '../entities/sale-product-equivalent.entity';
import { SaleEquivalentCatalogService } from './sale-equivalent-catalog.service';

const HEADERS = ['Mã hàng gốc *', 'Mã hàng thay thế *', 'Ghi chú'];
const MAX_ROWS = 1000;

@Injectable()
export class SaleEquivalentPmService {
  constructor(
    @InjectRepository(SaleProductEquivalent)
    private readonly pairs: Repository<SaleProductEquivalent>,
    private readonly catalog: SaleEquivalentCatalogService,
  ) {}

  async list(page: number) {
    const pageSize = 30;
    const [data, total] = await this.pairs.findAndCount({
      order: { sourceCode: 'ASC', replacementCode: 'ASC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { data, total, pageSize };
  }

  forSource(sourceCode: string) {
    return this.pairs.find({ where: { sourceCode }, order: { replacementCode: 'ASC' } });
  }

  async template() {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sản phẩm tương đương');
    sheet.columns = HEADERS.map((header, index) => ({
      header, width: index === 2 ? 56 : 30,
      style: { numFmt: '@' },
    }));
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  async import(file: Express.Multer.File | undefined, commit: boolean) {
    if (!file?.buffer?.length || !file.originalname.toLowerCase().endsWith('.xlsx')) {
      throw new BadRequestException('Vui lòng chọn file Excel .xlsx.');
    }
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(file.buffer as unknown as ExcelJS.Buffer);
    } catch {
      throw new BadRequestException('Không đọc được file Excel .xlsx.');
    }
    const sheet = workbook.worksheets[0];
    if (!sheet || HEADERS.some((header, index) =>
      sheet.getRow(1).getCell(index + 1).text.trim().replace(/\s*\*$/, '') !== header.replace(/\s*\*$/, ''))) {
      throw new BadRequestException('Tiêu đề cột không đúng. Vui lòng dùng mẫu Excel của chức năng này.');
    }
    if (sheet.rowCount > MAX_ROWS + 1) {
      throw new BadRequestException('Mỗi file chỉ được nhập tối đa ' + MAX_ROWS + ' dòng.');
    }

    const rows = Array.from({ length: sheet.rowCount - 1 }, (_, index) => {
      const number = index + 2;
      const row = sheet.getRow(number);
      const [sourceCode, replacementCode, note] = [1, 2, 3].map((column) => {
        const cell = row.getCell(column);
        return cell.text.trim();
      });
      const formula = [1, 2, 3].some((column) => row.getCell(column).type === ExcelJS.ValueType.Formula);
      return { number, sourceCode, replacementCode, note, formula };
    }).filter((row) => row.sourceCode || row.replacementCode || row.note || row.formula);
    if (!rows.length) throw new BadRequestException('File chưa có cặp thay thế.');

    const products = await this.catalog.byCodes(rows.flatMap((row) => [row.sourceCode, row.replacementCode])
      .filter((code) => code && code.length <= 255));
    const seen = new Map<string, number>();
    const data = rows.map(({ formula, ...row }) => {
      const errors: string[] = [];
      if (formula) errors.push('Nhập giá trị trực tiếp, không dùng công thức.');
      const source = products.get(row.sourceCode.toLowerCase());
      const replacement = products.get(row.replacementCode.toLowerCase());
      if (!source) errors.push(row.sourceCode ? 'Mã gốc không tồn tại trong catalog S1 đang hoạt động.' : 'Thiếu mã gốc.');
      if (!replacement) errors.push(row.replacementCode ? 'Mã thay thế không tồn tại trong catalog S1 đang hoạt động.' : 'Thiếu mã thay thế.');
      if (row.note.length > 1000) errors.push('Ghi chú không được vượt quá 1.000 ký tự.');
      if (row.sourceCode && row.replacementCode) {
        const from = (source?.productCode ?? row.sourceCode).toLowerCase();
        const to = (replacement?.productCode ?? row.replacementCode).toLowerCase();
        if (from === to) errors.push('Mã gốc và mã thay thế phải khác nhau.');
        const key = JSON.stringify([from, to]);
        const previous = seen.get(key);
        if (previous) errors.push('Cặp đã xuất hiện tại dòng ' + previous + '.');
        else seen.set(key, row.number);
      }
      return {
        ...row,
        sourceCode: source?.productCode ?? row.sourceCode,
        replacementCode: replacement?.productCode ?? row.replacementCode,
        errors,
      };
    });

    const valid = data.every((row) => row.errors.length === 0);
    if (commit && valid) {
      const entries = data.map(({ sourceCode, replacementCode, note }) => ({ sourceCode, replacementCode, note }));
      entries.sort((a, b) => a.sourceCode.localeCompare(b.sourceCode) || a.replacementCode.localeCompare(b.replacementCode));
      await this.pairs.upsert(entries, ['sourceCode', 'replacementCode']);
    }
    return { data, valid, saved: commit && valid };
  }
}
