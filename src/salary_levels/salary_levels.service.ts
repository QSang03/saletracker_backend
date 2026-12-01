import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as ExcelJS from 'exceljs';
import { DataSource, Repository } from 'typeorm';
import { readUploadedFileBuffer } from '../common/utils/upload-file-name';
import { SalaryLevel } from './salary_level.entity';
import { SalaryLevelSet } from './salary_level_set.entity';
import {
  currentFiscalQuarter,
  fiscalQuarterRange,
} from '../customer-kpi/nkm-fiscal';
import { vnToday } from '../customer-kpi/vn-date';

/** Một dòng level lương đã chuẩn hoá (đầu vào/đầu ra của import & edit). */
export interface SalaryLevelInput {
  level: number;
  revenue_threshold: number;
  monthly_salary: number;
}

/**
 * Cấu hình lương theo level (xem THIẾT KẾ trong `salary_levels/`):
 * - Nhiều ĐỢT bảng lương (`salary_level_sets`) mỗi đợt một khoảng hiệu lực
 *   (vd "Cơ chế lương 2026" = cả năm 2026).
 * - Trong đợt: các mức (`salary_levels`) — ngưỡng doanh số tháng + lương.
 * - Chấm level: doanh số tháng (Chỉ tiêu Quý / 3) đạt MỨC CAO NHẤT có ngưỡng
 *   `<=` doanh số tháng (quy tắc >= ngưỡng, số liệu theo file admin upload).
 */
@Injectable()
export class SalaryLevelsService {
  constructor(
    @InjectRepository(SalaryLevelSet)
    private readonly setRepo: Repository<SalaryLevelSet>,
    @InjectRepository(SalaryLevel)
    private readonly levelRepo: Repository<SalaryLevel>,
    private readonly dataSource: DataSource,
  ) {}

  // ------------------------------------------------------------ đợt lương

  /** Toàn bộ các đợt kèm levels (bảng cấu hình ít dòng — load luôn cho gọn). */
  async listSets(): Promise<SalaryLevelSet[]> {
    const sets = await this.setRepo.find({ order: { effective_from: 'DESC' } });
    if (sets.length === 0) return [];
    // Phải load relation `set` để gom levels về đúng đợt theo set.id.
    const levels = await this.levelRepo.find({
      relations: { set: true },
      order: { level: 'ASC' },
    });
    const bySet = new Map<number, SalaryLevel[]>();
    for (const level of levels) {
      if (!level.set) continue;
      const bucket = bySet.get(level.set.id) ?? [];
      bucket.push(level);
      bySet.set(level.set.id, bucket);
    }
    for (const set of sets) set.levels = bySet.get(set.id) ?? [];
    return sets;
  }

  async getSet(id: number): Promise<SalaryLevelSet> {
    const set = await this.setRepo.findOne({
      where: { id },
      relations: { levels: true },
    });
    if (!set) throw new NotFoundException('Không tìm thấy đợt bảng lương');
    set.levels?.sort((a, b) => a.level - b.level);
    return set;
  }

  async createSet(data: {
    name?: string;
    effective_from?: string;
    effective_to?: string;
    levels?: SalaryLevelInput[];
  }): Promise<SalaryLevelSet> {
    const meta = this.validateSetMeta(data);
    const set = this.setRepo.create({
      name: meta.name,
      effective_from: meta.effective_from,
      effective_to: meta.effective_to,
    });
    const saved = await this.setRepo.save(set);
    if (data.levels?.length) {
      await this.replaceLevels(saved.id, data.levels);
    }
    return this.getSet(saved.id);
  }

  async updateSet(
    id: number,
    data: { name?: string; effective_from?: string; effective_to?: string },
  ): Promise<SalaryLevelSet> {
    const set = await this.getSet(id);
    const merged = this.validateSetMeta({
      name: data.name ?? set.name,
      effective_from: data.effective_from ?? set.effective_from,
      effective_to: data.effective_to ?? set.effective_to,
    });
    set.name = merged.name;
    set.effective_from = merged.effective_from;
    set.effective_to = merged.effective_to;
    await this.setRepo.save(set);
    return this.getSet(id);
  }

  async deleteSet(id: number): Promise<void> {
    const set = await this.getSet(id);
    await this.setRepo.remove(set);
  }

  // ------------------------------------------------------- bảng các mức

  /**
   * Thay toàn bộ bảng mức của một đợt trong 1 transaction — dùng cho cả edit
   * tay lẫn import Excel ("thay đổi nhanh" = thay trọn bộ theo file).
   */
  async replaceLevels(
    setId: number,
    levels: SalaryLevelInput[],
  ): Promise<SalaryLevel[]> {
    const normalized = this.validateLevels(levels);
    await this.getSet(setId); // 404 nếu đợt không tồn tại
    return this.dataSource.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .delete()
        .from(SalaryLevel)
        .where('set_id = :setId', { setId })
        .execute();
      // ~50 mức/đợt — insert tuần tự cho đơn giản, vẫn trong 1 transaction.
      const saved: SalaryLevel[] = [];
      for (const row of normalized) {
        saved.push(
          await manager.save(SalaryLevel, {
            set: { id: setId } as SalaryLevelSet,
            level: row.level,
            revenue_threshold: row.revenue_threshold,
            monthly_salary: row.monthly_salary,
          }),
        );
      }
      return saved;
    });
  }

  // ------------------------------------------------------- import Excel

  /**
   * Import file Excel của admin (vd `Level_Luong.xlsx`): tìm dòng header trong
   * ~15 dòng đầu (file mẫu có tiêu đề ở dòng 2, header ở dòng 4), map cột theo
   * CHỨA CHUỖI ("mức" / "doanh số tháng" / "lương theo doanh số"), đọc tới hết
   * phần có "Mức" rồi THAY TOÀN BỘ bảng mức của đợt.
   */
  async importWorkbook(setId: number, file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(
      readUploadedFileBuffer(file) as unknown as ExcelJS.Buffer,
    );
    const worksheet = workbook.worksheets[0];
    if (!worksheet) {
      throw new BadRequestException('File Excel không có worksheet nào');
    }

    const header = this.findHeaderRow(worksheet);
    if (!header) {
      throw new BadRequestException(
        'Không tìm thấy dòng header với 3 cột "Mức", "Doanh số Tháng" và "Lương theo Doanh Số" trong 15 dòng đầu của sheet đầu tiên',
      );
    }

    const rows: SalaryLevelInput[] = [];
    const errors: { row: number; error: string }[] = [];
    let blankStreak = 0;
    for (let rowNumber = header.rowNumber + 1; rowNumber <= worksheet.rowCount; rowNumber++) {
      const row = worksheet.getRow(rowNumber);
      const level = this.parseAmount(
        row.getCell(header.columns.level).value,
      );
      if (level === null) {
        // Dòng trống sau header: cho phép vài dòng trống rồi dừng hẳn.
        blankStreak += 1;
        if (blankStreak >= 3) break;
        continue;
      }
      blankStreak = 0;
      const threshold = this.parseAmount(
        row.getCell(header.columns.threshold).value,
      );
      const salary = this.parseAmount(
        row.getCell(header.columns.salary).value,
      );
      if (threshold === null || salary === null) {
        errors.push({
          row: rowNumber,
          error: 'Thiếu ngưỡng doanh số tháng hoặc lương (không phải số)',
        });
        continue;
      }
      rows.push({
        level: Math.round(level),
        revenue_threshold: threshold,
        monthly_salary: salary,
      });
    }

    if (rows.length === 0) {
      throw new BadRequestException(
        'File không có dòng level hợp lệ nào — không thay đổi dữ liệu' +
          (errors.length
            ? ` (${errors.length} dòng lỗi)`
            : ''),
      );
    }

    await this.replaceLevels(setId, rows);
    return { imported: rows.length, errors };
  }

  // ------------------------------------------------------- chấm level

  /**
   * Chọn đợt hiệu lực cho một khoảng quý: đợt giao với `[quarterFrom,
   * quarterTo]`, ưu tiên `effective_from` muộn nhất. Các ngày là chuỗi
   * 'YYYY-MM-DD' nên so sánh chuỗi là đúng thứ tự thời gian.
   */
  async resolveSetForQuarter(
    quarterFrom: string,
    quarterTo: string,
  ): Promise<SalaryLevelSet | null> {
    const set = await this.setRepo
      .createQueryBuilder('s')
      .where('s.effective_from <= :quarterTo', { quarterTo })
      .andWhere('s.effective_to >= :quarterFrom', { quarterFrom })
      .orderBy('s.effective_from', 'DESC')
      .addOrderBy('s.id', 'DESC')
      .getOne();
    if (!set) return null;
    set.levels = await this.levelRepo.find({
      where: { set: { id: set.id } },
      order: { level: 'ASC' },
    });
    return set;
  }

  /**
   * Resolve đợt hiệu lực cho FE popover "Mức lương" (bấm vào badge mức trên
   * báo cáo để xem toàn bộ bảng level của hệ thống): nhận `fiscal_year` +
   * `quarter` như tham số của trang báo cáo; thiếu thì dùng quý tài chính
   * hiện tại. Không có đợt hiệu lực → null (FE hiển thị thông báo tương ứng).
   */
  async resolveForQuery(
    fiscalYear?: number,
    quarter?: number,
  ): Promise<SalaryLevelSet | null> {
    const hasYear = fiscalYear != null && Number.isFinite(fiscalYear);
    const hasQuarter = quarter != null && Number.isFinite(quarter);
    if (hasYear !== hasQuarter) {
      throw new BadRequestException(
        'fiscal_year và quarter phải đi cùng nhau (hoặc không truyền cái nào)',
      );
    }
    const window = hasYear
      ? fiscalQuarterRange(Number(fiscalYear), Number(quarter))
      : currentFiscalQuarter(vnToday());
    if (!window) {
      throw new BadRequestException(
        `fiscal_year/quarter không hợp lệ: ${fiscalYear}/${quarter}`,
      );
    }
    return this.resolveSetForQuarter(window.from, window.to);
  }

  /**
   * Mức cao nhất có ngưỡng `<=` doanh số tháng; dưới mức nhỏ nhất → null
   * (chưa đạt mức nào). `levels` thường đã sort theo `level` — sort theo
   * ngưỡng lại để chắc chắn đúng regardless thứ tự nhập.
   */
  pickLevel(
    levels: SalaryLevel[] | undefined,
    monthlyRevenue: number,
  ): SalaryLevel | null {
    let picked: SalaryLevel | null = null;
    for (const level of levels ?? []) {
      if (Number(level.revenue_threshold) <= monthlyRevenue) {
        if (
          !picked ||
          Number(level.revenue_threshold) >= Number(picked.revenue_threshold)
        ) {
          picked = level;
        }
      }
    }
    return picked;
  }

  // ------------------------------------------------------------ helpers

  private validateSetMeta(data: {
    name?: string;
    effective_from?: string;
    effective_to?: string;
  }): { name: string; effective_from: string; effective_to: string } {
    const name = String(data.name ?? '').trim();
    if (!name) throw new BadRequestException('Tên đợt bảng lương bắt buộc');
    const effectiveFrom = String(data.effective_from ?? '').trim();
    const effectiveTo = String(data.effective_to ?? '').trim();
    const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
    if (!isDate(effectiveFrom) || !isDate(effectiveTo)) {
      throw new BadRequestException(
        'effective_from/effective_to phải có dạng YYYY-MM-DD',
      );
    }
    if (effectiveFrom > effectiveTo) {
      throw new BadRequestException('effective_from phải <= effective_to');
    }
    return { name, effective_from: effectiveFrom, effective_to: effectiveTo };
  }

  /** Validate + chuẩn hoá bảng mức: số hợp lệ, "Mức"/ngưỡng không trùng. */
  private validateLevels(levels: SalaryLevelInput[]): SalaryLevelInput[] {
    if (!Array.isArray(levels) || levels.length === 0) {
      throw new BadRequestException('Bảng level phải có ít nhất một mức');
    }
    if (levels.length > 500) {
      throw new BadRequestException('Tối đa 500 mức mỗi đợt');
    }
    const seenLevels = new Set<number>();
    const seenThresholds = new Set<number>();
    const normalized: SalaryLevelInput[] = [];
    for (const [index, row] of levels.entries()) {
      const level = Math.round(Number(row?.level));
      const threshold = Number(row?.revenue_threshold);
      const salary = Number(row?.monthly_salary);
      if (!Number.isFinite(level) || level < 1) {
        throw new BadRequestException(`Dòng ${index + 1}: "Mức" không hợp lệ`);
      }
      if (!Number.isFinite(threshold) || threshold <= 0) {
        throw new BadRequestException(
          `Dòng ${index + 1}: ngưỡng doanh số tháng phải là số > 0`,
        );
      }
      if (!Number.isFinite(salary) || salary < 0) {
        throw new BadRequestException(
          `Dòng ${index + 1}: lương theo doanh số tháng phải là số >= 0`,
        );
      }
      if (seenLevels.has(level)) {
        throw new BadRequestException(`Mức ${level} bị lặp`);
      }
      if (seenThresholds.has(threshold)) {
        throw new BadRequestException(
          `Ngưỡng ${threshold} bị lặp ở mức ${level}`,
        );
      }
      seenLevels.add(level);
      seenThresholds.add(threshold);
      normalized.push({
        level,
        revenue_threshold: threshold,
        monthly_salary: salary,
      });
    }
    return normalized;
  }

  /**
   * Tìm dòng header: dòng đầu tiên trong 15 dòng đầu có đủ 3 cột — cột "Mức"
   * (chứa 'mức' nhưng KHÔNG chứa 'doanh số'/'lương' vì header ngưỡng
   * "Doanh số Tháng Theo Level mức doanh số" cũng chứa 'mức').
   */
  private findHeaderRow(
    worksheet: ExcelJS.Worksheet,
  ): {
    rowNumber: number;
    columns: { level: number; threshold: number; salary: number };
  } | null {
    const cellText = (value: unknown): string => {
      if (value == null) return '';
      if (typeof value === 'string') return value;
      if (typeof value === 'number') return String(value);
      if (value instanceof Date) return '';
      if (typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        if (Array.isArray(obj.richText)) {
          return (obj.richText as { text?: string }[])
            .map((part) => part?.text ?? '')
            .join('');
        }
        if ('result' in obj) return cellText(obj.result);
        if ('text' in obj) return cellText(obj.text);
      }
      return '';
    };

    for (let rowNumber = 1; rowNumber <= Math.min(15, worksheet.rowCount); rowNumber++) {
      // ExcelJS Row.values có thể là mảng HOẶC object-map — chỉ dùng mảng.
      const rawValues = worksheet.getRow(rowNumber).values;
      const values: unknown[] = Array.isArray(rawValues) ? rawValues : [];
      if (values.length === 0) continue;
      const texts = values
        .slice(1)
        .map((value) => cellText(value).trim().toLowerCase());
      const indexOf = (predicate: (text: string) => boolean) =>
        texts.findIndex((text) => text.length > 0 && predicate(text)) + 1;
      const levelCol = indexOf(
        (text) =>
          (text.includes('mức') || text.includes('muc')) &&
          !text.includes('doanh') &&
          !text.includes('lương') &&
          !text.includes('luong'),
      );
      // Cột ngưỡng: "Doanh số Tháng Theo Level..." — NHỚ loại trừ 'lương' vì
      // header cột lương "Lương theo Doanh Số Tháng" cũng chứa "doanh số tháng".
      const thresholdCol = indexOf(
        (text) =>
          (text.includes('doanh số tháng') || text.includes('doanh so thang')) &&
          !text.includes('lương') &&
          !text.includes('luong'),
      );
      const salaryCol = indexOf((text) => text.includes('lương theo doanh số'));
      // Dự phòng header viết không dấu ("LUONG THEO DOANH SO THANG")
      const salaryColFallback =
        salaryCol > 0
          ? salaryCol
          : indexOf((text) => text.includes('luong theo doanh so'));
      if (levelCol > 0 && thresholdCol > 0 && salaryColFallback > 0) {
        return {
          rowNumber,
          columns: {
            level: levelCol,
            threshold: thresholdCol,
            salary: salaryColFallback,
          },
        };
      }
    }
    return null;
  }

  /**
   * Ô số có thể là number, chuỗi "7.020.000.000" (dấu chấm ngăn cách nghìn),
   * "7,02" (dấu phẩy thập phân) hoặc ô formula. Trả null khi không parse được.
   */
  private parseAmount(value: unknown): number | null {
    if (value == null || value instanceof Date) return null;
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    let text: string | null = null;
    if (typeof value === 'string') {
      text = value;
    } else if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      if (Array.isArray(obj.richText)) {
        text = (obj.richText as { text?: string }[])
          .map((part) => part?.text ?? '')
          .join('');
      } else if ('result' in obj) {
        return this.parseAmount(obj.result);
      } else if ('text' in obj) {
        return this.parseAmount(obj.text);
      }
    }
    if (text == null) return null;
    const compact = text.replace(/\s|₫|đ/g, '');
    if (!compact) return null;
    if (/^-?\d+(\.\d+)?$/.test(compact)) return Number(compact);
    // "1.234.567,89" hoặc "1.234.567" (kiểu VN)
    if (/^-?[\d.]+(,\d+)?$/.test(compact)) {
      return Number(compact.replace(/\./g, '').replace(',', '.'));
    }
    // "1,234,567.89" hoặc "1,234,567" (kiểu EN)
    if (/^-?[\d,]+(\.\d+)?$/.test(compact)) {
      return Number(compact.replace(/,/g, ''));
    }
    return null;
  }
}
