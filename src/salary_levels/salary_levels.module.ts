import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SalaryLevel } from './salary_level.entity';
import { SalaryLevelSet } from './salary_level_set.entity';
import { SalaryLevelsController } from './salary_levels.controller';
import { SalaryLevelsViewController } from './salary_levels_view.controller';
import { SalaryLevelsService } from './salary_levels.service';

/**
 * Cơ chế lương theo level: các đợt bảng lương do admin cấu hình (edit tay or
 * upload Excel). `CustomerKpiModule` import module này để chấm mức lương của
 * CHÍNH viewer trong báo cáo tổng quan — không endpoint nào trả lương của
 * người khác. `/resolve` là endpoint ĐỌC bảng mức hệ thống cho mọi user đã
 * đăng nhập (popover "Mức X" trên báo cáo).
 */
@Module({
  imports: [TypeOrmModule.forFeature([SalaryLevelSet, SalaryLevel])],
  controllers: [SalaryLevelsController, SalaryLevelsViewController],
  providers: [SalaryLevelsService],
  exports: [SalaryLevelsService],
})
export class SalaryLevelsModule {}
