import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEBT_IMPORT_FILE_RETENTION_DAYS,
  DEBT_IMPORT_UPLOAD_DIR,
} from '../debts/debt-import.constants';
import { DebtImportSession } from '../debts/debt-import-session.entity';

/** Dọn file Excel đã upload sau 3 ngày, giữ lại audit trong DB. */
@Injectable()
export class DebtImportFilesCleanupCronjobService {
  private readonly logger = new Logger(
    DebtImportFilesCleanupCronjobService.name,
  );

  constructor(private readonly dataSource: DataSource) {}

  @Cron(process.env.CRON_DEBT_IMPORT_FILE_CLEANUP || '0 5 * * *', {
    name: 'debt-import-files-cleanup',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async cleanupOldImportFiles(): Promise<void> {
    const dir = path.resolve(process.cwd(), DEBT_IMPORT_UPLOAD_DIR);
    if (!fs.existsSync(dir)) return;

    const cutoff =
      Date.now() - DEBT_IMPORT_FILE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const repo = this.dataSource.getRepository(DebtImportSession);
    let removed = 0;

    for (const name of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, name);

      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      // Chỉ dọn file do cơ chế này tạo (import_<...>.xlsx), không đụng file
      // upload của các module khác dùng chung thư mục uploads/.
      if (
        !stat.isFile() ||
        !name.startsWith('import_') ||
        !name.endsWith('.xlsx') ||
        stat.mtimeMs >= cutoff
      ) {
        continue;
      }

      try {
        fs.unlinkSync(fullPath);
        removed += 1;
        const sessionId = name.endsWith('.xlsx')
          ? path.basename(name, '.xlsx')
          : name;
        await repo.update(
          { import_session_id: sessionId },
          { file_deleted_at: new Date() },
        );
      } catch (error) {
        this.logger.warn(
          `Không dọn được file ${name}: ${(error as Error)?.message || error}`,
        );
      }
    }

    if (removed > 0) {
      this.logger.log(
        `Đã dọn ${removed} file import công nợ cũ hơn ${DEBT_IMPORT_FILE_RETENTION_DAYS} ngày`,
      );
    }
  }
}
