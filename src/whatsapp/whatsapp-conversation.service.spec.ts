jest.mock('./whatsapp.service', () => ({
  WhatsAppService: jest.fn(),
}));

import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AiService } from '../modules/ai/ai.service';
import { ConversationLockService } from '../modules/ai/conversation-lock.service';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppConversationService } from './whatsapp-conversation.service';
import { WhatsAppService } from './whatsapp.service';

describe('WhatsAppConversationService', () => {
  const createConfig = (enabled = true, selfChatAiReply = true) =>
    ({
      get: (key: string) => {
        const map: Record<string, unknown> = {
          'whatsapp.aiAutoReply': enabled,
          'whatsapp.selfChatAiReply': selfChatAiReply,
          'whatsapp.aiTypingIndicator': true,
          'whatsapp.aiAutoRead': true,
          'whatsapp.aiMaxMessageAgeSeconds': 300,
          'ai.historyLimit': 20,
        };
        return map[key];
      },
    }) as unknown as ConfigService;

  it('skips AI processing when WHATSAPP_AI_AUTO_REPLY is false', async () => {
    const mockPrisma = {
      conversation: { findUnique: jest.fn() },
    } as unknown as PrismaService;
    const generateReply = jest.fn();
    const sendTextMessage = jest.fn();
    const mockAi = { generateReply } as unknown as AiService;
    const mockWa = { sendTextMessage } as unknown as WhatsAppService;
    const events = { emit: jest.fn() } as unknown as EventEmitter2;

    const service = new WhatsAppConversationService(
      createConfig(false),
      mockPrisma,
      mockAi,
      new ConversationLockService(),
      mockWa,
      events,
    );

    await service.handleIncomingTextEvent({
      jid: '94770000001@s.whatsapp.net',
      baileysId: 'msg-disabled-1',
      text: 'Hello',
      timestampSec: Math.floor(Date.now() / 1000),
      messageKey: {
        id: 'msg-disabled-1',
        remoteJid: '94770000001@s.whatsapp.net',
        fromMe: false,
      },
    });

    expect(generateReply).not.toHaveBeenCalled();
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('skips duplicate incoming WhatsApp message IDs', async () => {
    const mockPrisma = {
      conversation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'wa-conv-1',
          channel: 'whatsapp',
          externalUserId: '94770000001@s.whatsapp.net',
        }),
      },
      conversationMessage: {
        findFirst: jest.fn().mockResolvedValue({ id: 'existing-msg-row' }),
      },
    } as unknown as PrismaService;
    const generateReply = jest.fn();
    const sendTextMessage = jest.fn();
    const mockAi = { generateReply } as unknown as AiService;
    const mockWa = { sendTextMessage } as unknown as WhatsAppService;
    const events = { emit: jest.fn() } as unknown as EventEmitter2;

    const service = new WhatsAppConversationService(
      createConfig(true),
      mockPrisma,
      mockAi,
      new ConversationLockService(),
      mockWa,
      events,
    );

    await service.handleIncomingTextEvent({
      jid: '94770000001@s.whatsapp.net',
      baileysId: 'dup-id-1',
      text: 'Hello again',
      timestampSec: Math.floor(Date.now() / 1000),
      messageKey: {
        id: 'dup-id-1',
        remoteJid: '94770000001@s.whatsapp.net',
        fromMe: false,
      },
    });

    expect(generateReply).not.toHaveBeenCalled();
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('processes incoming text, sends read receipt & typing indicator, calls shared AI, and sends Baileys reply', async () => {
    const createdMsgs: Array<Record<string, unknown>> = [];
    const txMock = {
      conversationMessage: {
        create: jest.fn().mockImplementation(async ({ data }) => {
          const row = {
            id: `db-msg-${createdMsgs.length + 1}`,
            createdAt: new Date(),
            ...data,
          };
          createdMsgs.push(row);
          return row;
        }),
      },
      conversation: {
        update: jest.fn().mockResolvedValue({}),
      },
    };

    const mockPrisma = {
      conversation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'wa-conv-1',
          channel: 'whatsapp',
          externalUserId: '94770000001@s.whatsapp.net',
        }),
      },
      conversationMessage: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(txMock)),
    } as unknown as PrismaService;

    const generateReply = jest.fn().mockResolvedValue('Hi! I am Naveen AI.');
    const markMessageKeyAsRead = jest.fn().mockResolvedValue(undefined);
    const sendTypingState = jest.fn().mockResolvedValue(undefined);
    const sendTextMessage = jest
      .fn()
      .mockResolvedValue({ key: { id: 'sent-wa-1' } });
    const events = { emit: jest.fn() } as unknown as EventEmitter2;

    const mockAi = { generateReply } as unknown as AiService;
    const mockWa = {
      markMessageKeyAsRead,
      sendTypingState,
      sendTextMessage,
    } as unknown as WhatsAppService;

    const service = new WhatsAppConversationService(
      createConfig(true),
      mockPrisma,
      mockAi,
      new ConversationLockService(),
      mockWa,
      events,
    );

    await service.handleIncomingTextEvent({
      jid: '94770000001@s.whatsapp.net',
      baileysId: 'in-wa-1',
      text: 'What projects has Naveen built?',
      timestampSec: Math.floor(Date.now() / 1000),
      messageKey: {
        id: 'in-wa-1',
        remoteJid: '94770000001@s.whatsapp.net',
        fromMe: false,
      },
    });

    expect(markMessageKeyAsRead).toHaveBeenCalledTimes(1);
    expect(sendTypingState).toHaveBeenNthCalledWith(
      1,
      '94770000001@s.whatsapp.net',
      true,
    );
    expect(sendTypingState).toHaveBeenNthCalledWith(
      2,
      '94770000001@s.whatsapp.net',
      false,
    );
    expect(generateReply).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'whatsapp',
        conversationId: 'wa-conv-1',
        currentMessage: 'What projects has Naveen built?',
      }),
    );
    expect(sendTextMessage).toHaveBeenCalledWith(
      '94770000001@s.whatsapp.net',
      'Hi! I am Naveen AI.',
    );
    expect(createdMsgs).toHaveLength(2);
    expect(createdMsgs[0].sender).toBe('user');
    expect(createdMsgs[1].sender).toBe('bot');
    expect(createdMsgs[1].externalMessageId).toBe('sent-wa-1');
  });

  it('routes quoted owner replies from WhatsApp self-chat back into the portfolio visitor conversation', async () => {
    const savedAt = new Date();
    const txMock = {
      conversationMessage: {
        create: jest.fn().mockResolvedValue({
          id: 'owner-reply-row-1',
          conversationId: 'portfolio-conv-99',
          sender: 'bot',
          message: 'Sure, let us talk!',
          clientMessageId: null,
          createdAt: savedAt,
        }),
      },
      conversation: {
        update: jest.fn().mockResolvedValue({}),
      },
    };

    const mockPrisma = {
      conversationMessage: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({
          id: 'mirrored-visitor-row',
          conversationId: 'portfolio-conv-99',
          syncedWaMessageId: 'wa-mirrored-visitor-1',
          conversation: {
            id: 'portfolio-conv-99',
            channel: 'portfolio',
            status: 'active',
          },
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(txMock)),
    } as unknown as PrismaService;

    const generateReply = jest.fn();
    const emit = jest.fn();
    const mockAi = { generateReply } as unknown as AiService;
    const mockWa = {} as unknown as WhatsAppService;
    const events = { emit } as unknown as EventEmitter2;

    const service = new WhatsAppConversationService(
      createConfig(true, true),
      mockPrisma,
      mockAi,
      new ConversationLockService(),
      mockWa,
      events,
    );

    await service.handleSelfChatTextEvent({
      jid: '222922576769110@lid',
      canonicalJid: '94757573760@s.whatsapp.net',
      baileysId: 'wa-owner-reply-1',
      text: 'Sure, let us talk!',
      timestampSec: Math.floor(Date.now() / 1000),
      messageKey: {
        id: 'wa-owner-reply-1',
        remoteJid: '222922576769110@lid',
        fromMe: true,
      },
      quotedStanzaId: 'wa-mirrored-visitor-1',
    });

    expect(generateReply).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('portfolio.message.created', {
      conversationId: 'portfolio-conv-99',
      message: expect.objectContaining({
        id: 'owner-reply-row-1',
        conversationId: 'portfolio-conv-99',
        sender: 'bot',
        message: 'Sure, let us talk!',
      }),
    });
  });

  it('handles direct messages typed in WhatsApp self-chat using canonicalJid and skips read receipts', async () => {
    const txMock = {
      conversationMessage: {
        create: jest.fn().mockResolvedValue({
          id: 'self-msg-1',
          createdAt: new Date(),
        }),
      },
      conversation: {
        update: jest.fn().mockResolvedValue({}),
      },
    };

    const findUniqueConv = jest.fn().mockResolvedValue({
      id: 'wa-self-conv',
      channel: 'whatsapp',
      externalUserId: '94757573760@s.whatsapp.net',
    });

    const mockPrisma = {
      conversation: {
        findUnique: findUniqueConv,
      },
      conversationMessage: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(txMock)),
    } as unknown as PrismaService;

    const generateReply = jest.fn().mockResolvedValue('Self-chat AI answer');
    const markMessageKeyAsRead = jest.fn();
    const sendTypingState = jest.fn().mockResolvedValue(undefined);
    const sendTextMessage = jest
      .fn()
      .mockResolvedValue({ key: { id: 'wa-self-bot-1' } });
    const events = { emit: jest.fn() } as unknown as EventEmitter2;

    const service = new WhatsAppConversationService(
      createConfig(true, true),
      mockPrisma,
      { generateReply } as unknown as AiService,
      new ConversationLockService(),
      {
        markMessageKeyAsRead,
        sendTypingState,
        sendTextMessage,
      } as unknown as WhatsAppService,
      events,
    );

    await service.handleSelfChatTextEvent({
      jid: '222922576769110@lid',
      canonicalJid: '94757573760@s.whatsapp.net',
      baileysId: 'wa-self-in-1',
      text: 'Summarize my skills',
      timestampSec: Math.floor(Date.now() / 1000),
      messageKey: {
        id: 'wa-self-in-1',
        remoteJid: '222922576769110@lid',
        fromMe: true,
      },
    });

    expect(findUniqueConv).toHaveBeenCalledWith({
      where: {
        channel_externalUserId: {
          channel: 'whatsapp',
          externalUserId: '94757573760@s.whatsapp.net',
        },
      },
    });
    expect(markMessageKeyAsRead).not.toHaveBeenCalled();
    expect(sendTextMessage).toHaveBeenCalledWith(
      '222922576769110@lid',
      'Self-chat AI answer',
    );
  });
});
