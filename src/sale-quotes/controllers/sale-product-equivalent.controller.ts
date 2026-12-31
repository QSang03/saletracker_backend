import {
  BadRequestException, Body, CanActivate, Controller, DefaultValuePipe, ExecutionContext,
  ForbiddenException, Get, Injectable, ParseIntPipe, Post, Query, Req, Res, StreamableFile, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { hasPMRole } from '../../common/utils/user-permission.helper';
import { AuthenticatedRequest } from '../types/auth-user.type';
import { getUserId, isAdminUser, isViewOnlyUser } from '../utils/entity-access.util';
import { catalogItem, extractSpecs, isOutOfStock, productText, profileFor } from '../utils/equivalent-specs';
import { SaleEquivalentAiService, compareKnown, summarize } from '../services/sale-equivalent-ai.service';
import { SaleEquivalentCatalogService } from '../services/sale-equivalent-catalog.service';
import { SaleEquivalentPmService } from '../services/sale-equivalent-pm.service';

@Injectable()
class QuoteEquivalentReadGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const { user } = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const quotePermissions = new Set(['bao-gia', 'cong-cu-ho-tro-bao-gia', 'quote-tool']);
    return isAdminUser(user) || !!user?.permissions?.some((permission) =>
      typeof permission !== 'string' && permission.action === 'read' && quotePermissions.has(permission.name),
    );
  }
}

@Injectable()
export class EquivalentPmGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const { user } = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (isAdminUser(user) || (hasPMRole(user) && !isViewOnlyUser(user))) return true;
    throw new ForbiddenException('Chỉ PM hoặc quản trị viên được quản lý cặp thay thế.');
  }
}

function searchText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 6000) {
    throw new BadRequestException('Nhập mã hàng, P/N hoặc mô tả tối đa 6.000 ký tự.');
  }
  return value.trim();
}

@UseGuards(AuthGuard)
@Controller('sale-quotes/equivalents')
export class SaleProductEquivalentController {
  constructor(
    private readonly catalog: SaleEquivalentCatalogService,
    private readonly pm: SaleEquivalentPmService,
    private readonly ai: SaleEquivalentAiService,
  ) {}

  @UseGuards(QuoteEquivalentReadGuard)
  @Post('lookup')
  async lookup(@Body('query') value: unknown) {
    const query = searchText(value);
    const resolved = await this.catalog.resolve(query);
    if (!resolved) return { original: null, data: [] };
    const { product, pn } = resolved;
    const pairs = await this.pm.forSource(product.productCode);
    const products = await this.catalog.byCodes(pairs.map((pair) => pair.replacementCode));
    const profile = profileFor(product.category?.catName ?? '', productText(product));
    const source = extractSpecs(profile, productText(product), product.warrantyMonths);
    const data = pairs.flatMap((pair) => {
      const replacement = products.get(pair.replacementCode.toLowerCase());
      if (!replacement || isOutOfStock(replacement)) return [];
      const facts = extractSpecs(profile, productText(replacement), replacement.warrantyMonths);
      return [{ ...catalogItem(replacement), note: pair.note, ...summarize(compareKnown(profile, source, facts)) }];
    });
    return { original: catalogItem(product, pn ?? undefined), data };
  }

  @UseGuards(QuoteEquivalentReadGuard)
  @Get('evaluate/stream')
  async evaluateStream(@Query('query') value: unknown, @Res() response: Response, @Req() req: AuthenticatedRequest) {
    const query = searchText(value);
    const cancellation = new AbortController();
    const onClose = () => cancellation.abort();
    response.once('close', onClose);
    response.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.write(': connected\n\n');
    const heartbeat = setInterval(() => {
      if (!response.writableEnded) response.write(': heartbeat\n\n');
    }, 15000);

    const send = (event: string, data: unknown) => {
      if (!response.writableEnded) {
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    try {
      const original = (await this.catalog.resolve(query))?.product;
      const excluded = original ? (await this.pm.forSource(original.productCode)).map((pair) => pair.replacementCode) : [];
      const result = await this.ai.search(query, original, excluded, cancellation.signal, (progress) => {
        send('progress', progress);
      }, String(getUserId(req.user)));
      send('complete', result);
    } catch (error) {
      if (!cancellation.signal.aborted) {
        send('error', { message: error instanceof Error ? error.message : 'Không thể hoàn tất kiểm chứng.' });
      }
    } finally {
      clearInterval(heartbeat);
      response.off('close', onClose);
      if (!response.writableEnded) response.end();
    }
  }

  @UseGuards(QuoteEquivalentReadGuard)
  @Post('evaluate')
  async evaluate(@Body('query') value: unknown, @Res({ passthrough: true }) response: Response, @Req() req: AuthenticatedRequest) {
    const query = searchText(value);
    const cancellation = new AbortController();
    const onClose = () => cancellation.abort();
    response.once('close', onClose);
    try {
      const original = (await this.catalog.resolve(query))?.product;
      const excluded = original ? (await this.pm.forSource(original.productCode)).map((pair) => pair.replacementCode) : [];
      return await this.ai.search(query, original, excluded, cancellation.signal, undefined, String(getUserId(req.user)));
    } finally {
      response.off('close', onClose);
    }
  }

  @UseGuards(EquivalentPmGuard)
  @Get('pairs')
  list(@Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number) {
    if (page < 1 || page > 1000000) throw new BadRequestException('Số trang không hợp lệ.');
    return this.pm.list(page);
  }

  @UseGuards(EquivalentPmGuard)
  @Get('template')
  async template() {
    return new StreamableFile(await this.pm.template(), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: 'attachment; filename="san-pham-tuong-duong.xlsx"',
    });
  }

  @UseGuards(EquivalentPmGuard)
  @Post('import')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 2 * 1024 * 1024, files: 1 } }))
  import(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Query('commit') commit?: string,
  ) {
    return this.pm.import(file, commit === 'true');
  }
}
