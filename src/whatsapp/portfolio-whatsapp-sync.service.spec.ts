jest.mock('./whatsapp.service', () => ({
  WhatsAppService: jest.fn(),
}));

import { ConfigService } from '@nestjs/config';
import { ConversationLockService } from '../modules/ai/conversation-lock.service';
import { PrismaService } from '../prisma/prisma.service';
import { PortfolioWhatsAppSyncService } from './portfolio-whatsapp-sync.service';
import { WhatsAppService } from './whatsapp.service';

describe('PortfolioWhatsAppSyncService', () => {
  const createConfig = (enabled = true) =>
    ({
      get: (key: string) => {
        if (key === 'whatsapp.selfChatSync') return enabled;
        return undefined;
      },
    }) as unknown as ConfigService;

  it('syncs visitor and bot messages in chronological order with direction overrides and quoted threading', async () => {
    const updateMock = jest.fn().mockResolvedValue({});
    const mockPrisma = {
      conversationMessage: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'msg-row',
          syncedWaMessageId: null,
        }),
        update: updateMock,
      },
    } as unknown as PrismaService;

    const visitorWaMsg = { key: { id: 'wa-visitor-1' } };
    const botWaMsg = { key: { id: 'wa-bot-1' } };
    const sendTextMessage = jest
      .fn()
      .mockResolvedValueOnce(visitorWaMsg)
      .mockResolvedValueOnce(botWaMsg);

    const mockWa = {
      isReadyToSend: jest.fn().mockReturnValue(true),
      getSelfChatTargetJid: jest
        .fn()
        .mockReturnValue('94757573760@s.whatsapp.net'),
      sendTextMessage,
    } as unknown as WhatsAppService;

    const sync = new PortfolioWhatsAppSyncService(
      createConfig(true),
      mockPrisma,
      new ConversationLockService(),
      mockWa,
    );

    await sync.handleVisitorMessageSync({
      conversationId: 'caf99a68-2f96-4d20-83c3-f34c6eaff71b',
      messageId: 'p-visitor-1',
      text: 'Hello Naveen!',
    });

    await sync.handleBotMessageSync({
      conversationId: 'caf99a68-2f96-4d20-83c3-f34c6eaff71b',
      messageId: 'p-bot-1',
      visitorMessageId: 'p-visitor-1',
      text: 'Hi! How can I help you?',
    });

    expect(sendTextMessage).toHaveBeenCalledTimes(2);
    expect(sendTextMessage).toHaveBeenNthCalledWith(
      1,
      '94757573760@s.whatsapp.net',
      '💬 *Portfolio Visitor* [#caf99a68]\nHello Naveen!',
      {
        quoted: undefined,
        persistOverride: {
          fromMe: false,
          senderJid: 'portfolio:caf99a68-2f96-4d20-83c3-f34c6eaff71b:visitor',
        },
      },
    );
    expect(sendTextMessage).toHaveBeenNthCalledWith(
      2,
      '94757573760@s.whatsapp.net',
      '🤖 *AI Assistant* [#caf99a68]\nHi! How can I help you?',
      {
        quoted: visitorWaMsg,
        persistOverride: {
          fromMe: true,
          senderJid: 'portfolio:caf99a68-2f96-4d20-83c3-f34c6eaff71b:bot',
        },
      },
    );

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p-visitor-1' },
        data: expect.objectContaining({ syncedWaMessageId: 'wa-visitor-1' }),
      }),
    );
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p-bot-1' },
        data: expect.objectContaining({ syncedWaMessageId: 'wa-bot-1' }),
      }),
    );
  });

  it('skips cleanly if WhatsApp socket is not connected without throwing', async () => {
    const mockPrisma = {} as PrismaService;
    const sendTextMessage = jest.fn();
    const mockWa = {
      isReadyToSend: jest.fn().mockReturnValue(false),
      sendTextMessage,
    } as unknown as WhatsAppService;

    const sync = new PortfolioWhatsAppSyncService(
      createConfig(true),
      mockPrisma,
      new ConversationLockService(),
      mockWa,
    );

    await expect(
      sync.handleVisitorMessageSync({
        conversationId: 'conv-1',
        messageId: 'm-1',
        text: 'Hello',
      }),
    ).resolves.toBeUndefined();

    expect(sendTextMessage).not.toHaveBeenCalled();
  });
});
