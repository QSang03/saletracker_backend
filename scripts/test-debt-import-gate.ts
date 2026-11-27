import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DebtService } from '../src/debts/debt.service';
import { readUploadedFileBuffer } from '../src/common/utils/upload-file-name';

const CONFIG_NAME = 'debt_import_completed_at';

function makeFakeDataSource(initial?: { name: string; value: string }) {
  const rows = new Map<string, any>();
  if (initial) rows.set(initial.name, { id: 1, ...initial });

  const repo = {
    findOne: async ({ where }: any) => rows.get(where.name) ?? null,
    create: (data: any) => ({ ...data }),
    save: async (entity: any) => {
      rows.set(entity.name, { id: 1, ...entity });
      return entity;
    },
  };

  return {
    dataSource: { getRepository: () => repo },
    rows,
  };
}

function makeService(dataSource: any): DebtService {
  return new DebtService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    dataSource,
  );
}

(async () => {
  {
    const { dataSource, rows } = makeFakeDataSource();
    const service = makeService(dataSource);
    await (service as any).setDebtImportCompletedAt('2026-11-26 10:47:39');

    const config = rows.get(CONFIG_NAME);
    assert.ok(config, 'config row must be created');
    assert.equal(config.value, '2026-11-26 10:47:39');
    assert.equal(config.section, 'debt');
    assert.equal(config.type, 'text');
    assert.equal(config.status, 1);
  }

  {
    const { dataSource, rows } = makeFakeDataSource({
      name: CONFIG_NAME,
      value: '2026-11-25 09:00:00',
    });
    const service = makeService(dataSource);
    await (service as any).setDebtImportCompletedAt('2026-11-26 10:47:39');

    const config = rows.get(CONFIG_NAME);
    assert.equal(config.value, '2026-11-26 10:47:39');
    assert.equal(config.id, 1, 'existing config must be updated, not duplicated');
  }

  {
    const { dataSource, rows } = makeFakeDataSource({
      name: CONFIG_NAME,
      value: '2026-11-26 10:47:39',
    });
    const service = makeService(dataSource);
    await (service as any).setDebtImportCompletedAt('');

    assert.equal(rows.get(CONFIG_NAME).value, '', 'rollback must re-lock the gate');
  }

  {
    const service = makeService(makeFakeDataSource().dataSource);
    const stamp = (service as any).formatImportTimestamp(
      new Date(2026, 10, 26, 10, 47, 39),
    );
    assert.equal(stamp, '2026-11-26 10:47:39');
  }

  {
    // Fallback disk storage: chỉ có path, không có buffer.
    const tempPath = path.join(os.tmpdir(), `debt-gate-test-${Date.now()}.xlsx`);
    fs.writeFileSync(tempPath, Buffer.from('from-disk'));
    try {
      assert.equal(
        readUploadedFileBuffer({ path: tempPath }).toString(),
        'from-disk',
      );
      assert.equal(
        readUploadedFileBuffer({ buffer: Buffer.from('from-memory') }).toString(),
        'from-memory',
      );
    } finally {
      fs.unlinkSync(tempPath);
    }
  }

  console.log('✅ test-debt-import-gate: tất cả assertion đã pass');
})().catch((error) => {
  console.error('❌ test-debt-import-gate failed:', error);
  process.exit(1);
});
