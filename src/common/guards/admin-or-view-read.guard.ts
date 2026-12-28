import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { getRoleNames } from '../utils/user-permission.helper';

/**
 * Guard cho các controller quản trị chỉ-đọc:
 * - `admin`: toàn quyền.
 * - `view`: chỉ được phép gọi HTTP GET (xem/export), mọi thao tác ghi bị chặn.
 */
@Injectable()
export class AdminOrViewReadGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const user = req.user;

    if (!user) {
      throw new ForbiddenException('Bạn chưa đăng nhập');
    }

    const roleNames = getRoleNames(user);
    if (roleNames.includes('admin')) {
      return true;
    }

    if (roleNames.includes('view')) {
      if (req.method === 'GET') {
        return true;
      }
      throw new ForbiddenException(
        'Role view chỉ có quyền xem và export dữ liệu',
      );
    }

    throw new ForbiddenException('Bạn không có quyền admin');
  }
}
