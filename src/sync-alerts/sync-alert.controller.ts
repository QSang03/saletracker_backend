import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminAuthGuard } from '../common/guards/admin-auth.guard';
import { WebhookAuthGuard } from '../common/guards/webhook-auth.guard';
import { SyncAlertService } from './sync-alert.service';
import { SyncHealthCronjob } from './sync-health.cronjob';

@Controller('internal/sync-alerts')
export class SyncAlertInternalController {
  constructor(private readonly alerts: SyncAlertService) {}

  /** Python services báo lỗi đồng bộ về đây (xác thực bằng MASTER_KEY). */
  @UseGuards(WebhookAuthGuard)
  @Post()
  @HttpCode(HttpStatus.OK)
  report(@Body() body: any) {
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Body không hợp lệ');
    }
    const jobKey = String(body.jobKey ?? body.job_key ?? '').trim();
    if (!jobKey) {
      throw new BadRequestException('Thiếu jobKey');
    }
    return this.alerts.reportExternal({
      source: body.source ?? 'python',
      jobKey,
      jobName: body.jobName ?? body.job_name,
      refKey: body.refKey ?? body.ref_key ?? null,
      status: body.status,
      error: body.error,
      message: body.message ?? body.error_message,
      stack: body.stack ?? body.traceback,
      detail: body.detail ?? body.context ?? null,
      startedAt: body.startedAt ?? body.started_at ?? null,
      finishedAt: body.finishedAt ?? body.finished_at ?? null,
    });
  }

  @Get('health')
  @HttpCode(HttpStatus.OK)
  health(@Headers('x-master-key') key: string | undefined) {
    const expected = process.env.MASTER_KEY || '';
    if (!expected || key !== expected) throw new UnauthorizedException();
    return { ok: true };
  }
}

@Controller('sync-alerts')
@UseGuards(JwtAuthGuard, AdminAuthGuard)
export class SyncAlertAdminController {
  constructor(
    private readonly alerts: SyncAlertService,
    private readonly health: SyncHealthCronjob,
  ) {}

  @Post('health-check')
  @HttpCode(HttpStatus.OK)
  async runHealthCheck() {
    await this.health.checkAll();
    return { ok: true, message: 'Đã chạy kiểm tra sức khỏe dữ liệu' };
  }

  @Get()
  list(
    @Query('source') source?: string,
    @Query('jobKey') jobKey?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.alerts.query({
      source,
      jobKey,
      status,
      from,
      to,
      search,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
  }
}
