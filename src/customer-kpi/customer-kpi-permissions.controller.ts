import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminAuthGuard } from '../common/guards/admin-auth.guard';
import {
  CustomerKpiPermissionItem,
  CustomerKpiPermissionsService,
} from './customer-kpi-permissions.service';

/**
 * Phân quyền KPI khách hàng:
 * - Admin bật/tắt cờ `isCustomerKpiAdmin` cho một nhân viên.
 * - Nhân viên được cấp quyền được nạp Excel danh sách khách hàng KPI và
 *   sửa dữ liệu khách hàng như admin (trong phạm vi module khách hàng).
 */
@Controller('customer-kpi-permissions')
export class CustomerKpiPermissionsController {
  constructor(
    private readonly permissionsService: CustomerKpiPermissionsService,
  ) {}

  /** Quyền hiện tại của chính người đang đăng nhập. */
  @Get('my')
  @UseGuards(JwtAuthGuard)
  getMy(@Req() req: any) {
    return this.permissionsService.getMyPermission(req.user);
  }

  /** Danh sách nhân viên + trạng thái quyền — chỉ Admin. */
  @Get()
  @UseGuards(JwtAuthGuard, AdminAuthGuard)
  async list() {
    return {
      success: true,
      data: await this.permissionsService.listPermissions(),
    };
  }

  /** Lưu phân quyền — chỉ Admin. */
  @Post()
  @UseGuards(JwtAuthGuard, AdminAuthGuard)
  async save(
    @Body('permissions') permissions: CustomerKpiPermissionItem[],
    @Req() req: any,
  ) {
    if (!Array.isArray(permissions)) {
      throw new BadRequestException('Thiếu danh sách phân quyền');
    }
    return this.permissionsService.savePermissions(permissions, req.user?.id);
  }
}
