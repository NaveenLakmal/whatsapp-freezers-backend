import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import type { WAMessage } from '@whiskeysockets/baileys';
import { ConversationLockService } from '../modules/ai/conversation-lock.service';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppService } from './whatsapp.service';

export interface PortfolioVisitorSyncEvent {
  conversationId: string;
  messageId: string;
  text: string;
}

export interface PortfolioBotSyncEvent {
  conversationId: string;
  messageId: string;
  visitorMessageId: string;
  text: string;
}

const SELF_CHAT_LOCK_KEY = 'whatsapp:self-chat-sync';
const MAX_QUOTED_CACHE_SIZE = 500;

@Injectable()
export class PortfolioWhatsAppSyncService {
  private readonly logger = new Logger(PortfolioWhatsAppSyncService.name);
  private readonly mirroredWaMessages = new Map<string, WAMessage>();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly conversationLock: ConversationLockService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  @OnEvent('portfolio.sync.visitor')
  async handleVisitorMessageSync(
    payload: PortfolioVisitorSyncEvent,
  ): Promise<void> {
    await this.syncMessage({
      conversationId: payload.conversationId,
      messageId: payload.messageId,
      direction: 'visitor',
      text: payload.text,
    });
  }

  @OnEvent('portfolio.sync.bot')
  async handleBotMessageSync(payload: PortfolioBotSyncEvent): Promise<void> {
    await this.syncMessage({
      conversationId: payload.conversationId,
      messageId: payload.messageId,
      visitorMessageId: payload.visitorMessageId,
      direction: 'bot',
      text: payload.text,
    });
  }

  async syncMessage(params: {
    conversationId: string;
    messageId: string;
    visitorMessageId?: string;
    direction: 'visitor' | 'bot';
    text: string;
  }): Promise<void> {
    const enabled = this.config.get<boolean>('whatsapp.selfChatSync') ?? true;
    if (!enabled) return;

    try {
      await this.conversationLock.runSerialized(
        SELF_CHAT_LOCK_KEY,
        async () => {
          if (!this.whatsapp.isReadyToSend()) {
            this.logger.warn(
              `Skipping self-chat sync: WhatsApp socket is not open [messageId=${params.messageId}]`,
            );
            return;
          }

          const selfJid = this.whatsapp.getSelfChatTargetJid();
          if (!selfJid) {
            this.logger.warn(
              `Skipping self-chat sync: unable to resolve own WhatsApp JID [messageId=${params.messageId}]`,
            );
            return;
          }

          const existing = await this.prisma.conversationMessage.findUnique({
            where: { id: params.messageId },
            select: { id: true, syncedWaMessageId: true },
          });

          if (!existing || existing.syncedWaMessageId) {
            return;
          }

          const shortConvId = params.conversationId.slice(0, 8);
          const formattedText =
            params.direction === 'visitor'
              ? `💬 *Portfolio Visitor* [#${shortConvId}]\n${params.text}`
              : `🤖 *AI Assistant* [#${shortConvId}]\n${params.text}`;

          const quoted =
            params.direction === 'bot' && params.visitorMessageId
              ? this.mirroredWaMessages.get(params.visitorMessageId)
              : undefined;

          const persistOverride =
            params.direction === 'visitor'
              ? {
                  fromMe: false,
                  senderJid: `portfolio:${params.conversationId}:visitor`,
                }
              : {
                  fromMe: true,
                  senderJid: `portfolio:${params.conversationId}:bot`,
                };

          const sent = await this.whatsapp.sendTextMessage(
            selfJid,
            formattedText,
            {
              quoted,
              persistOverride,
            },
          );

          const waMessageId = sent?.key?.id;
          if (sent && params.direction === 'visitor') {
            this.cacheMirroredWaMessage(params.messageId, sent);
          }

          if (waMessageId) {
            await this.prisma.conversationMessage.update({
              where: { id: params.messageId },
              data: {
                syncedWaMessageId: waMessageId,
                syncedAt: new Date(),
              },
            });
          }

          this.logger.log(
            `Synced portfolio ${params.direction} message to WhatsApp self-chat [conversationId=${params.conversationId} waId=${waMessageId ?? 'none'}]`,
          );
        },
      );
    } catch (err) {
      this.logger.error(
        `Failed to sync portfolio message to WhatsApp self-chat [messageId=${params.messageId}]: ${(err as Error).message}`,
      );
    }
  }

  private cacheMirroredWaMessage(messageId: string, msg: WAMessage): void {
    if (this.mirroredWaMessages.size >= MAX_QUOTED_CACHE_SIZE) {
      const oldest = this.mirroredWaMessages.keys().next().value;
      if (oldest) {
        this.mirroredWaMessages.delete(oldest);
      }
    }
    this.mirroredWaMessages.set(messageId, msg);
  }
}
