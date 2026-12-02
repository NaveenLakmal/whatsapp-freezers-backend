import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { parseCookies } from '../../common/cookie.util';
import { PortfolioChatService } from './portfolio-chat.service';

export interface AuthenticatedPortfolioSession {
  sessionId: string;
  visitorId: string;
  expiresAt: Date;
}

export type PortfolioRequest = Request & {
  portfolioSession?: AuthenticatedPortfolioSession;
};

/**
 * PortfolioSessionGuard validates the HttpOnly session cookie against
 * hashed tokens stored in VisitorSession. Visitor IDs are never accepted as
 * authentication credentials.
 */
@Injectable()
export class PortfolioSessionGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    private readonly portfolioChat: PortfolioChatService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<PortfolioRequest>();
    const cookieName =
      this.config.get<string>('portfolioChat.sessionCookieName') ??
      'portfolio_chat_session';

    const cookies = parseCookies(req.headers.cookie);
    const rawToken = cookies[cookieName];

    if (!rawToken) {
      throw new UnauthorizedException('Visitor session cookie is missing.');
    }

    const session = await this.portfolioChat.validateSessionToken(rawToken);
    if (!session) {
      throw new UnauthorizedException('Visitor session is invalid or expired.');
    }

    req.portfolioSession = session;
    return true;
  }
}
