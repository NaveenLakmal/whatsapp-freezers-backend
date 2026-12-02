import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import {
  ChatChannel,
  ConversationSender,
  ConversationStatus,
} from '@prisma/client';
import type { proto } from '@whiskeysockets/baileys';
import { AiService } from '../modules/ai/ai.service';
import { ConversationLockService } from '../modules/ai/conversation-lock.service';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppService } from './whatsapp.service';

export interface IncomingWhatsAppTextEvent {
  jid: string;
  baileysId: string;
  text: string;
  timestampSec: number;
  messageKey: proto.IMessageKey;
  quotedStanzaId?: string;
}

export interface IncomingSelfChatTextEvent extends IncomingWhatsAppTextEvent {
  canonicalJid: string;
}

@Injectable()
export class WhatsAppConversationService {
  private readonly logger = new Logger(WhatsAppConversationService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly aiService: AiService,
    private readonly conversationLock: ConversationLockService,
    private readonly whatsapp: WhatsAppService,
    private readonly events: EventEmitter2,
  ) {}

  @OnEvent('whatsapp.text.received')
  async handleIncomingTextEvent(
    payload: IncomingWhatsAppTextEvent,
  ): Promise<void> {
    const enabled = this.config.get<boolean>('whatsapp.aiAutoReply') ?? false;
    if (!enabled) return;

    await this.handleAiTurn({
      conversationJid: payload.jid,
      replyTargetJid: payload.jid,
      baileysId: payload.baileysId,
      text: payload.text,
      timestampSec: payload.timestampSec,
      messageKey: payload.messageKey,
      allowReadReceipt: true,
    });
  }

  @OnEvent('whatsapp.self.text.received')
  async handleSelfChatTextEvent(
    payload: IncomingSelfChatTextEvent,
  ): Promise<void> {
    const text = payload.text.trim();
    if (!text || !payload.baileysId || !payload.jid) return;

    if (this.isStaleMessage(payload.timestampSec)) {
      this.logger.debug(
        `Skipping stale self-chat message [baileysId=${payload.baileysId}]`,
      );
      return;
    }

    try {
      if (await this.isMessageAlreadyRecorded(payload.baileysId)) {
        this.logger.debug(
          `Skipping already-recorded self-chat message [baileysId=${payload.baileysId}]`,
        );
        return;
      }

      // If Naveen quoted/replied to a mirrored portfolio visitor message,
      // route his manual reply back into that specific portfolio conversation.
      if (payload.quotedStanzaId) {
        const routed = await this.tryRouteQuotedReplyToPortfolio(
          payload.quotedStanzaId,
          payload.baileysId,
          text,
        );
        if (routed) {
          return;
        }
      }

      const selfChatAiEnabled =
        this.config.get<boolean>('whatsapp.selfChatAiReply') ?? true;
      if (!selfChatAiEnabled) return;

      await this.handleAiTurn({
        conversationJid: payload.canonicalJid || payload.jid,
        replyTargetJid: payload.jid,
        baileysId: payload.baileysId,
        text,
        timestampSec: payload.timestampSec,
        messageKey: payload.messageKey,
        allowReadReceipt: false,
      });
    } catch (err) {
      this.logger.error(
        `WhatsApp self-chat handling failed [baileysId=${payload.baileysId}]: ${(err as Error).message}`,
      );
    }
  }

  private async tryRouteQuotedReplyToPortfolio(
    quotedStanzaId: string,
    baileysId: string,
    text: string,
  ): Promise<boolean> {
    const quotedTarget = await this.prisma.conversationMessage.findUnique({
      where: { syncedWaMessageId: quotedStanzaId },
      include: { conversation: true },
    });

    if (
      !quotedTarget ||
      quotedTarget.conversation.channel !== ChatChannel.portfolio ||
      quotedTarget.conversation.status !== ConversationStatus.active
    ) {
      return false;
    }

    const conversationId = quotedTarget.conversationId;

    await this.conversationLock.runSerialized(conversationId, async () => {
      if (await this.isMessageAlreadyRecorded(baileysId)) {
        return;
      }

      const savedReply = await this.prisma.$transaction(async (tx) => {
        const created = await tx.conversationMessage.create({
          data: {
            conversationId,
            sender: ConversationSender.bot,
            message: text,
            externalMessageId: baileysId,
            syncedWaMessageId: baileysId,
            syncedAt: new Date(),
          },
        });

        await tx.conversation.update({
          where: { id: conversationId },
          data: { updatedAt: new Date() },
        });

        return created;
      });

      this.events.emit('portfolio.message.created', {
        conversationId,
        message: {
          id: savedReply.id,
          conversationId: savedReply.conversationId,
          sender: savedReply.sender,
          message: savedReply.message,
          clientMessageId: savedReply.clientMessageId,
          createdAt: savedReply.createdAt.toISOString(),
        },
      });

      this.logger.log(
        `Routed WhatsApp self-chat reply back to portfolio [conversationId=${conversationId} baileysId=${baileysId}]`,
      );
    });

    return true;
  }

  private async handleAiTurn(params: {
    conversationJid: string;
    replyTargetJid: string;
    baileysId: string;
    text: string;
    timestampSec: number;
    messageKey: proto.IMessageKey;
    allowReadReceipt: boolean;
  }): Promise<void> {
    const text = params.text.trim();
    if (!text || !params.baileysId || !params.conversationJid) return;

    if (this.isStaleMessage(params.timestampSec)) {
      this.logger.debug(
        `Skipping stale WhatsApp message for AI auto-reply [baileysId=${params.baileysId} jid=${params.conversationJid}]`,
      );
      return;
    }

    try {
      const conversation = await this.findOrCreateWhatsAppConversation(
        params.conversationJid,
      );

      await this.conversationLock.runSerialized(conversation.id, async () => {
        if (await this.isMessageAlreadyRecorded(params.baileysId)) {
          this.logger.debug(
            `Skipping duplicate WhatsApp message [baileysId=${params.baileysId}]`,
          );
          return;
        }

        const autoRead =
          this.config.get<boolean>('whatsapp.aiAutoRead') ?? true;
        if (params.allowReadReceipt && autoRead) {
          await this.whatsapp.markMessageKeyAsRead(params.messageKey);
        }

        const userMsg = await this.prisma.$transaction(async (tx) => {
          const created = await tx.conversationMessage.create({
            data: {
              conversationId: conversation.id,
              sender: ConversationSender.user,
              message: text,
              externalMessageId: params.baileysId,
            },
          });

          await tx.conversation.update({
            where: { id: conversation.id },
            data: { updatedAt: new Date() },
          });

          return created;
        });

        const historyLimit = this.config.get<number>('ai.historyLimit') ?? 20;

        const priorHistory = await this.prisma.conversationMessage.findMany({
          where: {
            conversationId: conversation.id,
            id: { not: userMsg.id },
            createdAt: { lte: userMsg.createdAt },
          },
          orderBy: { createdAt: 'desc' },
          take: historyLimit,
        });
        priorHistory.reverse();

        const useTyping =
          this.config.get<boolean>('whatsapp.aiTypingIndicator') ?? true;

        let replyText: string;
        try {
          if (useTyping) {
            await this.whatsapp.sendTypingState(params.replyTargetJid, true);
          }

          replyText = await this.aiService.generateReply({
            channel: 'whatsapp',
            conversationId: conversation.id,
            currentMessage: userMsg.message,
            history: priorHistory.map((row) => ({
              sender: row.sender,
              message: row.message,
              createdAt: row.createdAt,
            })),
          });
        } finally {
          if (useTyping) {
            await this.whatsapp.sendTypingState(params.replyTargetJid, false);
          }
        }

        const sentWaMsg = await this.whatsapp.sendTextMessage(
          params.replyTargetJid,
          replyText,
        );

        await this.prisma.$transaction(async (tx) => {
          await tx.conversationMessage.create({
            data: {
              conversationId: conversation.id,
              sender: ConversationSender.bot,
              message: replyText,
              externalMessageId: sentWaMsg?.key?.id ?? null,
            },
          });

          await tx.conversation.update({
            where: { id: conversation.id },
            data: { updatedAt: new Date() },
          });
        });

        this.logger.log(
          `Sent WhatsApp AI reply [conversationId=${conversation.id} jid=${params.replyTargetJid}]`,
        );
      });
    } catch (err) {
      this.logger.error(
        `WhatsApp AI auto-reply failed [jid=${params.conversationJid} baileysId=${params.baileysId}]: ${(err as Error).message}`,
      );
    }
  }

  private isStaleMessage(timestampSec: number): boolean {
    const maxAgeSeconds =
      this.config.get<number>('whatsapp.aiMaxMessageAgeSeconds') ?? 300;
    const nowSec = Math.floor(Date.now() / 1000);
    return nowSec - timestampSec > maxAgeSeconds;
  }

  private async isMessageAlreadyRecorded(baileysId: string): Promise<boolean> {
    const existing = await this.prisma.conversationMessage.findFirst({
      where: {
        OR: [
          { externalMessageId: baileysId },
          { syncedWaMessageId: baileysId },
        ],
      },
      select: { id: true },
    });
    return Boolean(existing);
  }

  async findOrCreateWhatsAppConversation(jid: string) {
    const existing = await this.prisma.conversation.findUnique({
      where: {
        channel_externalUserId: {
          channel: ChatChannel.whatsapp,
          externalUserId: jid,
        },
      },
    });
    if (existing) return existing;

    try {
      return await this.prisma.conversation.create({
        data: {
          visitorId: null,
          channel: ChatChannel.whatsapp,
          externalUserId: jid,
          status: ConversationStatus.active,
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        const retryFind = await this.prisma.conversation.findUnique({
          where: {
            channel_externalUserId: {
              channel: ChatChannel.whatsapp,
              externalUserId: jid,
            },
          },
        });
        if (retryFind) return retryFind;
      }
      throw err;
    }
  }
}
