import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ChatChannel,
  ConversationSender,
  ConversationStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AiGenerationError, AiService } from '../ai/ai.service';
import { ConversationLockService } from '../ai/conversation-lock.service';
import { SendPortfolioMessageDto } from './dto/send-portfolio-message.dto';
import type { AuthenticatedPortfolioSession } from './portfolio-session.guard';

export interface SerializedPortfolioMessage {
  id: string;
  conversationId: string;
  sender: 'visitor' | 'user' | 'bot';
  message: string;
  clientMessageId?: string | null;
  createdAt: string;
}

export interface SessionInitResult {
  visitorId: string;
  conversationId: string;
  expiresAt: string;
  restored: boolean;
  rawTokenToSet: string | null;
  cookieMaxAgeMs: number;
}

@Injectable()
export class PortfolioChatService {
  private readonly logger = new Logger(PortfolioChatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly aiService: AiService,
    private readonly conversationLock: ConversationLockService,
    private readonly events: EventEmitter2,
  ) {}

  hashToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
  }

  generateSessionToken(): string {
    return crypto.randomBytes(32).toString('base64url');
  }

  getSessionTtlMs(): number {
    const ttlHours =
      this.config.get<number>('portfolioChat.sessionTtlHours') ?? 168;
    return ttlHours * 60 * 60 * 1000;
  }

  async validateSessionToken(
    rawToken: string,
  ): Promise<AuthenticatedPortfolioSession | null> {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;

    const tokenHash = this.hashToken(trimmed);
    const now = new Date();

    const session = await this.prisma.visitorSession.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        visitorId: true,
        expiresAt: true,
        revokedAt: true,
      },
    });

    if (!session || session.revokedAt !== null || session.expiresAt <= now) {
      return null;
    }

    return {
      sessionId: session.id,
      visitorId: session.visitorId,
      expiresAt: session.expiresAt,
    };
  }

  async initOrRestoreSession(
    existingRawToken?: string,
  ): Promise<SessionInitResult> {
    const ttlMs = this.getSessionTtlMs();

    if (existingRawToken) {
      const existing = await this.validateSessionToken(existingRawToken);
      if (existing) {
        const conversation = await this.prisma.$transaction(async (tx) => {
          await tx.visitor.update({
            where: { id: existing.visitorId },
            data: { lastSeenAt: new Date() },
          });

          const activeConv = await tx.conversation.findFirst({
            where: {
              visitorId: existing.visitorId,
              channel: ChatChannel.portfolio,
              status: ConversationStatus.active,
            },
            orderBy: { createdAt: 'desc' },
          });

          if (activeConv) return activeConv;

          return tx.conversation.create({
            data: {
              visitorId: existing.visitorId,
              channel: ChatChannel.portfolio,
              status: ConversationStatus.active,
            },
          });
        });

        return {
          visitorId: existing.visitorId,
          conversationId: conversation.id,
          expiresAt: existing.expiresAt.toISOString(),
          restored: true,
          rawTokenToSet: null,
          cookieMaxAgeMs: Math.max(
            0,
            existing.expiresAt.getTime() - Date.now(),
          ),
        };
      }
    }

    const rawToken = this.generateSessionToken();
    const tokenHash = this.hashToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    const created = await this.prisma.$transaction(async (tx) => {
      const visitor = await tx.visitor.create({
        data: { lastSeenAt: now },
      });

      await tx.visitorSession.create({
        data: {
          visitorId: visitor.id,
          tokenHash,
          expiresAt,
        },
      });

      const conversation = await tx.conversation.create({
        data: {
          visitorId: visitor.id,
          channel: ChatChannel.portfolio,
          status: ConversationStatus.active,
        },
      });

      return { visitor, conversation };
    });

    this.logger.log(
      `Created anonymous portfolio session [visitorId=${created.visitor.id} conversationId=${created.conversation.id}]`,
    );

    return {
      visitorId: created.visitor.id,
      conversationId: created.conversation.id,
      expiresAt: expiresAt.toISOString(),
      restored: false,
      rawTokenToSet: rawToken,
      cookieMaxAgeMs: ttlMs,
    };
  }

  async refreshSession(
    authSession: AuthenticatedPortfolioSession,
  ): Promise<SessionInitResult> {
    const ttlMs = this.getSessionTtlMs();
    const rawToken = this.generateSessionToken();
    const tokenHash = this.hashToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    const conversation = await this.prisma.$transaction(async (tx) => {
      await tx.visitorSession.update({
        where: { id: authSession.sessionId },
        data: {
          tokenHash,
          expiresAt,
        },
      });

      await tx.visitor.update({
        where: { id: authSession.visitorId },
        data: { lastSeenAt: now },
      });

      const activeConv = await tx.conversation.findFirst({
        where: {
          visitorId: authSession.visitorId,
          channel: ChatChannel.portfolio,
          status: ConversationStatus.active,
        },
        orderBy: { createdAt: 'desc' },
      });

      if (activeConv) return activeConv;

      return tx.conversation.create({
        data: {
          visitorId: authSession.visitorId,
          channel: ChatChannel.portfolio,
          status: ConversationStatus.active,
        },
      });
    });

    return {
      visitorId: authSession.visitorId,
      conversationId: conversation.id,
      expiresAt: expiresAt.toISOString(),
      restored: true,
      rawTokenToSet: rawToken,
      cookieMaxAgeMs: ttlMs,
    };
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.prisma.visitorSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async verifyConversationOwnership(visitorId: string, conversationId: string) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });

    if (
      !conversation ||
      conversation.channel !== ChatChannel.portfolio ||
      conversation.visitorId !== visitorId ||
      conversation.status !== ConversationStatus.active
    ) {
      throw new ForbiddenException(
        'You do not have access to this conversation.',
      );
    }

    return conversation;
  }

  async getMessages(
    visitorId: string,
    conversationId?: string,
    limit = 100,
  ): Promise<{
    conversationId: string;
    messages: SerializedPortfolioMessage[];
  }> {
    let targetConversationId: string;

    if (conversationId) {
      const owned = await this.verifyConversationOwnership(
        visitorId,
        conversationId,
      );
      targetConversationId = owned.id;
    } else {
      const active = await this.prisma.conversation.findFirst({
        where: {
          visitorId,
          channel: ChatChannel.portfolio,
          status: ConversationStatus.active,
        },
        orderBy: { createdAt: 'desc' },
      });

      if (!active) {
        throw new NotFoundException('Active portfolio conversation not found.');
      }
      targetConversationId = active.id;
    }

    const [rows] = await Promise.all([
      this.prisma.conversationMessage.findMany({
        where: { conversationId: targetConversationId },
        orderBy: { createdAt: 'asc' },
        take: limit,
      }),
      this.prisma.visitor.update({
        where: { id: visitorId },
        data: { lastSeenAt: new Date() },
      }),
    ]);

    return {
      conversationId: targetConversationId,
      messages: rows.map((row) => this.serializeMessage(row)),
    };
  }

  async sendMessage(
    visitorId: string,
    dto: SendPortfolioMessageDto,
  ): Promise<{
    conversationId: string;
    visitorMessage: SerializedPortfolioMessage;
    botMessage: SerializedPortfolioMessage;
    deduplicated?: boolean;
  }> {
    const maxLen =
      this.config.get<number>('portfolioChat.maxMessageLength') ?? 2000;
    const trimmed = dto.message.trim();

    if (!trimmed) {
      throw new BadRequestException('Message cannot be empty.');
    }
    if (trimmed.length > maxLen) {
      throw new BadRequestException(
        `Message cannot exceed ${maxLen} characters.`,
      );
    }

    await this.verifyConversationOwnership(visitorId, dto.conversationId);

    return this.conversationLock.runSerialized(dto.conversationId, async () => {
      await this.verifyConversationOwnership(visitorId, dto.conversationId);

      // Idempotency / safe-retry check using optional clientMessageId.
      let visitorMsgRecord = dto.clientMessageId
        ? await this.prisma.conversationMessage.findUnique({
            where: {
              conversationId_clientMessageId: {
                conversationId: dto.conversationId,
                clientMessageId: dto.clientMessageId,
              },
            },
          })
        : null;

      let isNewlyCreatedVisitorMsg = false;
      if (visitorMsgRecord) {
        const nextMessages = await this.prisma.conversationMessage.findMany({
          where: {
            conversationId: dto.conversationId,
            createdAt: { gte: visitorMsgRecord.createdAt },
            id: { not: visitorMsgRecord.id },
          },
          orderBy: { createdAt: 'asc' },
          take: 5,
        });

        // If a bot reply exists before the next visitor message, return cached pair.
        for (const candidate of nextMessages) {
          if (candidate.sender === ConversationSender.visitor) break;
          if (candidate.sender === ConversationSender.bot) {
            return {
              conversationId: dto.conversationId,
              visitorMessage: this.serializeMessage(visitorMsgRecord),
              botMessage: this.serializeMessage(candidate),
              deduplicated: true,
            };
          }
        }
      } else {
        visitorMsgRecord = await this.prisma.$transaction(async (tx) => {
          const created = await tx.conversationMessage.create({
            data: {
              conversationId: dto.conversationId,
              sender: ConversationSender.visitor,
              message: trimmed,
              clientMessageId: dto.clientMessageId ?? null,
            },
          });

          await tx.visitor.update({
            where: { id: visitorId },
            data: { lastSeenAt: new Date() },
          });

          await tx.conversation.update({
            where: { id: dto.conversationId },
            data: { updatedAt: new Date() },
          });

          return created;
        });

        isNewlyCreatedVisitorMsg = true;
        this.events.emit('portfolio.message.created', {
          conversationId: dto.conversationId,
          message: this.serializeMessage(visitorMsgRecord),
        });
      }

      const serializedVisitor = this.serializeMessage(visitorMsgRecord);

      if (isNewlyCreatedVisitorMsg) {
        this.events.emit('portfolio.sync.visitor', {
          conversationId: dto.conversationId,
          messageId: visitorMsgRecord.id,
          text: visitorMsgRecord.message,
        });
      }

      this.events.emit('portfolio.bot.typing', {
        conversationId: dto.conversationId,
        isTyping: true,
      });

      const historyLimit = this.config.get<number>('ai.historyLimit') ?? 20;

      const priorHistoryRows = await this.prisma.conversationMessage.findMany({
        where: {
          conversationId: dto.conversationId,
          id: { not: visitorMsgRecord.id },
          createdAt: { lte: visitorMsgRecord.createdAt },
        },
        orderBy: { createdAt: 'desc' },
        take: historyLimit,
      });
      priorHistoryRows.reverse();

      try {
        const replyText = await this.aiService.generateReply({
          channel: 'portfolio',
          conversationId: dto.conversationId,
          currentMessage: visitorMsgRecord.message,
          history: priorHistoryRows.map((row) => ({
            sender: row.sender,
            message: row.message,
            createdAt: row.createdAt,
          })),
        });

        const botMsgRecord = await this.prisma.$transaction(async (tx) => {
          const created = await tx.conversationMessage.create({
            data: {
              conversationId: dto.conversationId,
              sender: ConversationSender.bot,
              message: replyText,
            },
          });

          await tx.conversation.update({
            where: { id: dto.conversationId },
            data: { updatedAt: new Date() },
          });

          return created;
        });

        const serializedBot = this.serializeMessage(botMsgRecord);

        this.events.emit('portfolio.bot.typing', {
          conversationId: dto.conversationId,
          isTyping: false,
        });

        this.events.emit('portfolio.message.created', {
          conversationId: dto.conversationId,
          message: serializedBot,
        });

        this.events.emit('portfolio.sync.bot', {
          conversationId: dto.conversationId,
          messageId: botMsgRecord.id,
          visitorMessageId: visitorMsgRecord.id,
          text: botMsgRecord.message,
        });

        return {
          conversationId: dto.conversationId,
          visitorMessage: serializedVisitor,
          botMessage: serializedBot,
        };
      } catch (err) {
        this.events.emit('portfolio.bot.typing', {
          conversationId: dto.conversationId,
          isTyping: false,
        });

        const safeMessage =
          err instanceof AiGenerationError
            ? err.message
            : 'AI assistant is temporarily unavailable. Please try again.';

        this.events.emit('portfolio.message.error', {
          conversationId: dto.conversationId,
          error: safeMessage,
          retryable: true,
          visitorMessageId: serializedVisitor.id,
          clientMessageId: serializedVisitor.clientMessageId ?? undefined,
        });

        throw new ServiceUnavailableException({
          statusCode: 503,
          error: 'AI_UNAVAILABLE',
          message: safeMessage,
          retryable: true,
          visitorMessage: serializedVisitor,
        });
      }
    });
  }

  private serializeMessage(row: {
    id: string;
    conversationId: string;
    sender: ConversationSender;
    message: string;
    clientMessageId: string | null;
    createdAt: Date;
  }): SerializedPortfolioMessage {
    return {
      id: row.id,
      conversationId: row.conversationId,
      sender: row.sender,
      message: row.message,
      clientMessageId: row.clientMessageId,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
