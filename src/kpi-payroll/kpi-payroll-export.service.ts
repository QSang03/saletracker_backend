import { Injectable } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { DATA_START_ROW } from './kpi-payroll.defaults';
import {
  KpiMyPayrollResponse,
  KpiPayrollColumn,
  KpiPayrollParam,
  KpiPayrollRowDto,
  KpiPayrollSheetResponse,
  SalaryLevelEntry,
} from './kpi-payroll.types';
import {
  expandRowFormula,
  normalizeFormulaString,
} from './kpi-payroll-formula.engine';

const VN_TZ = 'Asia/Ho_Chi_Minh';

function fmtDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: VN_TZ,
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date);
}

function fmtDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(
    value.length <= 10 ? `${value}T00:00:00+07:00` : value,
  );
  if (!Number.isFinite(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: VN_TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

function snapshotLabel(
  lastSyncedAt: string | null | undefined,
  latestRevenueDate: string | null | undefined,
): string {
  return `Đồng bộ lúc: ${fmtDateTime(lastSyncedAt)} | Dữ liệu thực tế đến: ${fmtDate(latestRevenueDate)}`;
}

@Injectable()
export class KpiPayrollExportService {
  /**
   * Xuất bảng Excel Official cho Admin / PM / Quản lý:
   * đầy đủ dữ liệu đầu vào, công thức sống và kết quả lương của từng nhân sự.
   */
  async exportOfficialSheet(
    sheet: KpiPayrollSheetResponse,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const workbook = new ExcelJS.Workbook();
    this.buildParamsSheet(workbook, sheet.params);
    this.buildSalaryLevelsSheet(workbook, sheet.salaryLevels);

    const ws = workbook.addWorksheet('Mô phỏng toàn bộ', {
      views: [{ state: 'frozen', xSplit: 3, ySplit: 4 }],
    });

    this.writeSheetBanner(
      ws,
      sheet.columns.length,
      `KPI ${sheet.periodMonth} (${sheet.quarterLabel}) | BẢNG LƯƠNG KPI`,
      `Ô xanh: nhập liệu | Ô trắng: công thức | Kết quả lương hiển thị đầy đủ. | ${snapshotLabel(sheet.lastSyncedAt, sheet.latestRevenueDate)}`,
    );

    this.writeHeaderRow(ws, sheet.columns);

    sheet.rows.forEach((row, idx) => {
      const rowNumber = DATA_START_ROW + idx;
      const sourceRowNum = row.rowNumber;
      const remapPattern =
        sourceRowNum && sourceRowNum !== rowNumber
          ? new RegExp(`(?<=[A-Z])${sourceRowNum}(?![0-9])`, 'g')
          : null;
      const excelRow = ws.getRow(rowNumber);
      sheet.columns.forEach((col, colIdx) => {
        const cell = excelRow.getCell(colIdx + 1);
        const applied = row.appliedFormulas[col.key];
        const remappedFormula = applied?.formula
          ? remapPattern
            ? applied.formula.replace(remapPattern, String(rowNumber))
            : applied.formula
          : null;

        if (remappedFormula) {
          cell.value = { formula: remappedFormula.replace(/^=/, '') };
        } else {
          const val = row.computedValues[col.key] ?? null;
          cell.value = val as any;
        }
        this.styleDataCell(cell, col);
      });
    });

    this.writeTotalsRow(ws, sheet.columns, sheet.rows.length);
    this.applyColumnWidths(ws, sheet.columns);

    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    return {
      buffer,
      fileName: `KPI_CongThuc_${sheet.periodMonth}.xlsx`,
    };
  }

  /**
   * Xuất bảng Excel cá nhân cho chính Sale (gồm sheet tổng hợp 1 dòng + sheet dọc chi tiết kèm công thức).
   */
  async exportMyPayroll(
    data: KpiMyPayrollResponse,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const workbook = new ExcelJS.Workbook();
    this.buildParamsSheet(workbook, data.params);
    this.buildSalaryLevelsSheet(workbook, data.salaryLevels);

    const wsMain = workbook.addWorksheet('Bảng lương KPI cá nhân', {
      views: [{ state: 'frozen', xSplit: 3, ySplit: 4 }],
    });

    this.writeSheetBanner(
      wsMain,
      data.columns.length,
      `KPI ${data.periodMonth} (${data.quarterLabel}) | BẢNG LƯƠNG KPI CÁ NHÂN`,
      `Nhân viên: ${data.row?.employeeCode ?? ''} - ${data.row?.fullName ?? ''} | ${snapshotLabel(data.lastSyncedAt, data.latestRevenueDate)}`,
    );

    this.writeHeaderRow(wsMain, data.columns);

    if (data.row) {
      const excelRow = wsMain.getRow(DATA_START_ROW);
      const sourceRowNum = data.row.rowNumber;
      const remapPattern =
        sourceRowNum && sourceRowNum !== DATA_START_ROW
          ? new RegExp(`(?<=[A-Z])${sourceRowNum}(?![0-9])`, 'g')
          : null;

      data.columns.forEach((col, colIdx) => {
        const cell = excelRow.getCell(colIdx + 1);
        const applied = data.row!.appliedFormulas[col.key];
        const val = data.row!.computedValues[col.key] ?? null;
        if (applied?.formula) {
          const rawFormula = applied.formula.replace(/^=/, '');
          const remappedFormula = remapPattern
            ? rawFormula.replace(remapPattern, String(DATA_START_ROW))
            : rawFormula;
          cell.value = {
            formula: remappedFormula,
            result: val as any,
          };
        } else {
          cell.value = val as any;
        }
        this.styleDataCell(cell, col);
      });
    }
    this.applyColumnWidths(wsMain, data.columns);

    // Sheet 2: Vertical breakdown matching "Mô phỏng cá nhân"
    const wsDetail = workbook.addWorksheet('Chi tiết công thức');
    wsDetail.getCell('A1').value = `CHI TIẾT LƯƠNG KPI ${data.periodMonth}`;
    wsDetail.getCell('A1').font = { bold: true, size: 13 };
    const hdr = wsDetail.getRow(3);
    ['STT', 'Cột', 'Tiêu chí', 'Giá trị', 'Công thức đang áp dụng', 'Ghi chú'].forEach(
      (title, i) => {
        const c = hdr.getCell(i + 1);
        c.value = title;
        c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FF087E8B' },
        };
      },
    );

    if (data.row) {
      data.columns.forEach((col, idx) => {
        const r = wsDetail.getRow(idx + 4);
        const val = data.row!.computedValues[col.key] ?? null;
        const applied = data.row!.appliedFormulas[col.key];
        r.getCell(1).value = idx + 1;
        r.getCell(2).value = col.colLetter;
        r.getCell(3).value = col.label;
        const valCell = r.getCell(4);
        valCell.value = val as any;
        this.applyNumberFormat(valCell, col);
        r.getCell(5).value = applied?.formula ?? '(Nhập liệu / Đồng bộ)';
        r.getCell(6).value = applied?.isOverride
          ? 'Công thức riêng cho ô này'
          : col.key === 'level' && data.row!.levelIsOverridden
            ? `Đang ghi đè (Auto: ${data.row!.autoLevel ?? '—'})`
            : col.manualNote ?? '';
      });
    }

    wsDetail.getColumn(1).width = 6;
    wsDetail.getColumn(2).width = 8;
    wsDetail.getColumn(3).width = 30;
    wsDetail.getColumn(4).width = 20;
    wsDetail.getColumn(5).width = 55;
    wsDetail.getColumn(6).width = 38;

    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const safeCode = (data.row?.employeeCode || 'MY_KPI').replace(
      /[^A-Za-z0-9_-]/g,
      '_',
    );
    return {
      buffer,
      fileName: `KPI_${safeCode}_${data.periodMonth}.xlsx`,
    };
  }

  private buildParamsSheet(
    workbook: ExcelJS.Workbook,
    params: KpiPayrollParam[],
  ): void {
    const ws = workbook.addWorksheet('Params');
    ws.getRow(1).values = ['ParamKey', 'Value', 'Label', 'Group'];
    ws.getRow(1).font = { bold: true };
    params.forEach((p, idx) => {
      const excelRow = idx + 2;
      ws.getRow(excelRow).values = [p.key, Number(p.value), p.label, p.group];
      workbook.definedNames.add(`Params!$B$${excelRow}`, p.key);
    });
    ws.getColumn(1).width = 26;
    ws.getColumn(2).width = 16;
    ws.getColumn(3).width = 38;
    ws.getColumn(4).width = 24;
  }

  private buildSalaryLevelsSheet(
    workbook: ExcelJS.Workbook,
    levels: SalaryLevelEntry[],
  ): void {
    const ws = workbook.addWorksheet('SalaryLevels');
    ws.getRow(1).values = [
      'Mức',
      'Doanh số Tháng Theo Level',
      'Lương theo Doanh Số Tháng',
    ];
    ws.getRow(1).font = { bold: true };
    const sorted = [...levels].sort((a, b) => a.level - b.level);
    sorted.forEach((l, idx) => {
      const r = ws.getRow(idx + 2);
      r.values = [
        Number(l.level),
        Number(l.revenue_threshold),
        Number(l.monthly_salary),
      ];
      r.getCell(2).numFmt = '#,##0';
      r.getCell(3).numFmt = '#,##0';
    });
    ws.getColumn(1).width = 10;
    ws.getColumn(2).width = 26;
    ws.getColumn(3).width = 26;
  }

  private writeSheetBanner(
    ws: ExcelJS.Worksheet,
    colCount: number,
    title: string,
    subtitle: string,
  ): void {
    const lastCol = ws.getColumn(Math.max(1, colCount)).letter;
    ws.mergeCells(`A1:${lastCol}1`);
    ws.getCell('A1').value = title;
    ws.getCell('A1').font = { bold: true, size: 13, color: { argb: 'FF087E8B' } };

    ws.mergeCells(`A2:${lastCol}2`);
    ws.getCell('A2').value = subtitle;
    ws.getCell('A2').font = { italic: true, size: 10, color: { argb: 'FF475569' } };
  }

  private writeHeaderRow(
    ws: ExcelJS.Worksheet,
    columns: KpiPayrollColumn[],
  ): void {
    const row = ws.getRow(4);
    columns.forEach((col, idx) => {
      const cell = row.getCell(idx + 1);
      cell.value = col.label;
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF087E8B' },
      };
      cell.alignment = {
        vertical: 'middle',
        horizontal: 'center',
        wrapText: true,
      };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
    });
    row.height = 30;
  }

  private writeTotalsRow(
    ws: ExcelJS.Worksheet,
    columns: KpiPayrollColumn[],
    rowCount: number,
  ): void {
    const totalRowNumber = DATA_START_ROW + rowCount + 1;
    const row = ws.getRow(totalRowNumber);
    row.getCell(2).value = 'TỔNG CỘNG';
    row.getCell(2).font = { bold: true };
    const endRow = Math.max(DATA_START_ROW, DATA_START_ROW + rowCount - 1);

    columns.forEach((col, idx) => {
      const cell = row.getCell(idx + 1);
      if (col.summable) {
        if (rowCount > 0) {
          cell.value = {
            formula: `SUM(${col.colLetter}${DATA_START_ROW}:${col.colLetter}${endRow})`,
          };
          this.applyNumberFormat(cell, col);
        }
      }
      cell.font = { bold: true };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFF1F5F9' },
      };
    });
  }

  private styleDataCell(cell: ExcelJS.Cell, col: KpiPayrollColumn): void {
    if (col.sourceType === 'manual_input') {
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFE3F2FD' },
      };
    } else if (col.sourceType === 'system_sync') {
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFECFDF5' },
      };
    }
    this.applyNumberFormat(cell, col);
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    };
  }

  private applyNumberFormat(cell: ExcelJS.Cell, col: KpiPayrollColumn): void {
    if (col.format === 'currency') {
      cell.numFmt = '#,##0;[Red](#,##0);"-"';
    } else if (col.format === 'percent') {
      cell.numFmt = '0.0%';
    } else if (col.format === 'integer' || col.format === 'binary') {
      cell.numFmt = '0';
    }
  }

  private applyColumnWidths(
    ws: ExcelJS.Worksheet,
    columns: KpiPayrollColumn[],
  ): void {
    columns.forEach((col, idx) => {
      ws.getColumn(idx + 1).width = Math.max(
        10,
        Math.round((col.width ?? 120) / 7.5),
      );
    });
  }

  /** Helper reused when building formula cells from row DTO. */
  getRowCellFormula(
    row: KpiPayrollRowDto,
    col: KpiPayrollColumn,
    rowNumber: number,
  ): string | null {
    const override = row.cellFormulaOverrides?.[col.key];
    if (override) return normalizeFormulaString(override);
    if (col.sourceType === 'formula' && col.formulaTemplate) {
      return expandRowFormula(col.formulaTemplate, rowNumber);
    }
    return null;
  }
}
