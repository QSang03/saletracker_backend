import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { FileInterceptor } from '@nestjs/platform-express';
import { AdminOrViewReadGuard } from '../common/guards/admin-or-view-read.guard';
import {
  SalaryLevelInput,
  SalaryLevelsService,
} from './salary_levels.service';
import { SalaryLevel } from './salary_level.entity';
import { SalaryLevelSet } from './salary_level_set.entity';

/**
 * Cấu hình LƯƠNG THEO LEVEL — ADMIN ghi đầy đủ, VIEW chỉ đọc (GET).
 *
 * LƯU Ý BẢO MẬT: đây là các endpoint cấu hình. Số lương của từng sale KHÔNG
 * bao giờ đi qua controller này — nó chỉ được gắn vào đúng dòng của chính
 * sale trong `GET /customer-kpi-reports/overview` (xem
 * `CustomerKpiReportsService.overview`).
 */
@Controller('salary-levels')
@UseGuards(AuthGuard('jwt'), AdminOrViewReadGuard)
export class SalaryLevelsController {
  constructor(private readonly salaryLevelsService: SalaryLevelsService) {}

  @Get('sets')
  listSets(): Promise<SalaryLevelSet[]> {
    return this.salaryLevelsService.listSets();
  }

  @Get('sets/:id')
  getSet(@Param('id') id: string): Promise<SalaryLevelSet> {
    return this.salaryLevelsService.getSet(Number(id));
  }

  /** Tạo đợt mới; có thể kèm sẵn `levels` (mảng các mức). */
  @Post('sets')
  createSet(
    @Body()
    body: {
      name?: string;
      effective_from?: string;
      effective_to?: string;
      levels?: SalaryLevelInput[];
    },
  ): Promise<SalaryLevelSet> {
    return this.salaryLevelsService.createSet(body);
  }

  /** Sửa tên/khoảng hiệu lực của đợt. */
  @Patch('sets/:id')
  updateSet(
    @Param('id') id: string,
    @Body()
    body: { name?: string; effective_from?: string; effective_to?: string },
  ): Promise<SalaryLevelSet> {
    return this.salaryLevelsService.updateSet(Number(id), body);
  }

  @Delete('sets/:id')
  async deleteSet(@Param('id') id: string): Promise<{ success: true }> {
    await this.salaryLevelsService.deleteSet(Number(id));
    return { success: true };
  }

  /** Lưu lại toàn bộ bảng mức sau khi edit tay (thay trọn bộ). */
  @Put('sets/:id/levels')
  replaceLevels(
    @Param('id') id: string,
    @Body() body: { levels?: SalaryLevelInput[] },
  ): Promise<{ levels: SalaryLevel[] }> {
    return this.salaryLevelsService
      .replaceLevels(Number(id), body.levels ?? [])
      .then((levels) => ({ levels }));
  }

  /**
   * Upload Excel để thay nhanh bảng mức của một đợt (file mẫu
   * `Level_Luong.xlsx` — header ở bất kỳ dòng nào trong 15 dòng đầu).
   */
  @Post('sets/:id/import')
  @UseInterceptors(FileInterceptor('file'))
  importExcel(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.salaryLevelsService.importWorkbook(Number(id), file);
  }
}
