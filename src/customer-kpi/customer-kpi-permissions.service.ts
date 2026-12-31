import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { User } from '../users/user.entity';

export interface CustomerKpiPermissionItem {
  userId: number;
  canManage: boolean;
}

@Injectable()
export class CustomerKpiPermissionsService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  private isAdminRole(user: { roles?: Array<{ name?: string }> }): boolean {
    return (user.roles || []).some(
      (r) => String(r?.name || '').toLowerCase() === 'admin',
    );
  }

  /**
   * Danh sách nhân viên kèm trạng thái quyền KPI khách hàng. Chỉ Admin gọi
   * (controller chặn bằng AdminAuthGuard).
   */
  async listPermissions() {
    const users = await this.userRepo
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.roles', 'r')
      .leftJoinAndSelect('u.departments', 'd')
      .where('u.deletedAt IS NULL')
      .orderBy('u.fullName', 'ASC')
      .getMany();

    return users.map((u) => {
      const isAdmin = this.isAdminRole(u);
      return {
        userId: u.id,
        username: u.username,
        fullName: u.fullName || u.username,
        email: u.email || null,
        employeeCode: u.employeeCode || null,
        roles: (u.roles || []).map((r) => r.name),
        departments: (u.departments || []).map((d) => d.name),
        isAdmin,
        isCustomerKpiAdmin: isAdmin || u.isCustomerKpiAdmin === true,
      };
    });
  }

  async savePermissions(
    permissions: CustomerKpiPermissionItem[],
    actorId?: number,
  ) {
    if (!Array.isArray(permissions)) {
      throw new BadRequestException('Dữ liệu phân quyền không hợp lệ');
    }

    const normalized = permissions.map((p) => {
      const userId = Number(p?.userId);
      if (!Number.isInteger(userId) || userId <= 0 || typeof p?.canManage !== 'boolean') {
        throw new BadRequestException('Dữ liệu phân quyền không hợp lệ');
      }
      return { userId, canManage: p.canManage };
    });

    const userIds = [...new Set(normalized.map((p) => p.userId))];
    if (userIds.length === 0) return { success: true, data: await this.listPermissions() };

    const users = await this.userRepo.find({
      where: { id: In(userIds) },
      relations: ['roles'],
    });
    const userMap = new Map(users.map((u) => [u.id, u]));

    for (const p of normalized) {
      const target = userMap.get(p.userId);
      if (!target) {
        throw new NotFoundException(`Không tìm thấy nhân viên #${p.userId}`);
      }
      // Admin hệ thống mặc định đã có toàn quyền — không ghi đè cờ này.
      if (this.isAdminRole(target)) continue;
      await this.userRepo.update(target.id, {
        isCustomerKpiAdmin: p.canManage === true,
      });
    }

    // Ghi nhận ai cấp quyền (không bắt buộc, chỉ để tránh unused param warning)
    void actorId;

    return { success: true, data: await this.listPermissions() };
  }

  async getMyPermission(user: any) {
    const isAdmin = this.isAdminRole(user);
    return {
      isAdmin,
      canManage: isAdmin || user?.isCustomerKpiAdmin === true,
    };
  }
}
