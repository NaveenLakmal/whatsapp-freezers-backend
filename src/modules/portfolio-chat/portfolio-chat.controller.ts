import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import {
  buildClearCookieOptions,
  buildSessionCookieOptions,
  parseCookies,
} from '../../common/cookie.util';
import { RateLimit, RateLimitGuard } from '../../common/rate-limit.guard';
import { GetPortfolioMessagesDto } from './dto/get-portfolio-messages.dto';
import { SendPortfolioMessageDto } from './dto/send-portfolio-message.dto';
import { PortfolioChatService } from './portfolio-chat.service';
import {
  PortfolioSessionGuard,
  type PortfolioRequest,
} from './portfolio-session.guard';

@Controller('portfolio-chat')
export class PortfolioChatController {
  constructor(
    private readonly portfolioChat: PortfolioChatService,
    private readonly config: ConfigService,
  ) {}

  private getCookieName(): string {
    return (
      this.config.get<string>('portfolioChat.sessionCookieName') ??
      'portfolio_chat_session'
    );
  }

  @Post('session')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimitGuard)
  @RateLimit({
    scope: 'ip',
    maxConfigKey: 'portfolioChat.sessionRateLimitMax',
    defaultMax: 30,
    windowConfigKey: 'portfolioChat.rateLimitWindowMs',
    defaultWindowMs: 60_000,
  })
  async createOrRestoreSession(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const cookieName = this.getCookieName();
    const cookies = parseCookies(req.headers.cookie);
    const existingToken = cookies[cookieName];

    const result = await this.portfolioChat.initOrRestoreSession(existingToken);

    if (result.rawTokenToSet) {
      res.cookie(
        cookieName,
        result.rawTokenToSet,
        buildSessionCookieOptions(this.config, result.cookieMaxAgeMs),
      );
    }

    return {
      visitorId: result.visitorId,
      conversationId: result.conversationId,
      expiresAt: result.expiresAt,
      restored: result.restored,
    };
  }

  @Post('session/refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PortfolioSessionGuard)
  async refreshSession(
    @Req() req: PortfolioRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.portfolioChat.refreshSession(
      req.portfolioSession!,
    );

    if (result.rawTokenToSet) {
      res.cookie(
        this.getCookieName(),
        result.rawTokenToSet,
        buildSessionCookieOptions(this.config, result.cookieMaxAgeMs),
      );
    }

    return {
      visitorId: result.visitorId,
      conversationId: result.conversationId,
      expiresAt: result.expiresAt,
    };
  }

  @Delete('session')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PortfolioSessionGuard)
  async endSession(
    @Req() req: PortfolioRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.portfolioChat.revokeSession(req.portfolioSession!.sessionId);
    res.clearCookie(this.getCookieName(), buildClearCookieOptions(this.config));
    return { success: true };
  }

  @Get('messages')
  @UseGuards(PortfolioSessionGuard)
  async getMessages(
    @Req() req: PortfolioRequest,
    @Query() query: GetPortfolioMessagesDto,
  ) {
    return this.portfolioChat.getMessages(
      req.portfolioSession!.visitorId,
      query.conversationId,
      query.limit ?? 100,
    );
  }

  @Post('messages')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(PortfolioSessionGuard, RateLimitGuard)
  @RateLimit({
    scope: 'session',
    maxConfigKey: 'portfolioChat.rateLimitMaxMessages',
    defaultMax: 20,
    windowConfigKey: 'portfolioChat.rateLimitWindowMs',
    defaultWindowMs: 60_000,
  })
  async sendMessage(
    @Req() req: PortfolioRequest,
    @Body() dto: SendPortfolioMessageDto,
  ) {
    return this.portfolioChat.sendMessage(req.portfolioSession!.visitorId, dto);
  }
}
