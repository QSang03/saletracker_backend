import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { UserService } from '../users/user.service';

type FreshAccessFlags = {
  isCustomerKpiAdmin: boolean;
  isSaleAdmin: boolean;
  isTelesale: boolean;
};

export type JwtPayload = {
  sub: number;
  username: string;
  full_name?: string;
  email?: string;
  phone?: string;
  avatar?: string;
  status?: 'active' | 'inactive';
  permissions: string[];
  department?: string;
  lastLogin?: string;
  iat?: number;
  exp?: number;
  departmentId?: number;
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  // Cache ngắn để không query DB mỗi request; đủ nhanh để cấp/thu quyền có
  // hiệu lực gần như ngay lập tức mà không cần user đăng nhập lại.
  private readonly flagsCache = new Map<
    number,
    { expiresAt: number; flags: FreshAccessFlags | null }
  >();
  private readonly flagsTtlMs = 5000;

  constructor(
    private configService: ConfigService,
    private userService: UserService,
  ) {
    const secret = configService.get<string>('JWT_SECRET');

    if (!secret) {
      throw new Error('JWT_SECRET environment variable is not defined');
    }

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
    });
  }

  private async getFreshFlags(userId: number): Promise<FreshAccessFlags | null> {
    if (!Number.isInteger(userId) || userId <= 0) return null;
    const cached = this.flagsCache.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.flags;

    let flags: FreshAccessFlags | null = null;
    try {
      flags = await this.userService.getFreshAccessFlags(userId);
    } catch {
      flags = null;
    }
    this.flagsCache.set(userId, {
      expiresAt: Date.now() + this.flagsTtlMs,
      flags,
    });
    return flags;
  }

  async validate(payload: any) {
    const freshFlags = await this.getFreshFlags(payload.sub);
    return {
      id: payload.sub,
      username: payload.username,
      fullName: payload.fullName,
      email: payload.email,
      status: payload.status,
      isBlock: payload.isBlock,
      employeeCode: payload.employeeCode,
      nickName: payload.nickName,
      zaloLinkStatus: payload.zaloLinkStatus,
      zaloName: payload.zaloName,
      avatarZalo: payload.avatarZalo,
      isAdmin: payload.isAdmin || false, // Flag admin từ token
      isCustomerKpiAdmin:
        freshFlags?.isCustomerKpiAdmin ?? payload.isCustomerKpiAdmin ?? false,
      isSaleAdmin: freshFlags?.isSaleAdmin ?? payload.isSaleAdmin ?? false,
      isTelesale: freshFlags?.isTelesale ?? payload.isTelesale ?? false,
      roles: payload.roles || [],
      departments: payload.departments || [],
      permissions: payload.permissions || [],
      lastLogin: payload.lastLogin,
    };
  }
}
