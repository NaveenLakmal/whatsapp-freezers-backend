jest.mock('@whiskeysockets/baileys', () => ({
  __esModule: true,
  default: jest.fn(),
  DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  downloadMediaMessage: jest.fn(),
  fetchLatestBaileysVersion: jest.fn(),
  fetchLatestWaWebVersion: jest.fn(),
  generateMessageIDV2: jest.fn(() => 'GEN-ID-1'),
  isJidBroadcast: (jid: string) => jid.endsWith('@broadcast'),
  isJidGroup: (jid: string) => jid.endsWith('@g.us'),
  isJidNewsletter: (jid: string) => jid.endsWith('@newsletter'),
  jidNormalizedUser: (jid: string) => {
    if (!jid) return '';
    return jid.replace(/:\d+(?=@)/, '');
  },
  useMultiFileAuthState: jest.fn(),
  proto: { WebMessageInfo: { Status: { DELIVERY_ACK: 3, READ: 4, ERROR: 0 } } },
}));

import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { WAMessage } from '@whiskeysockets/baileys';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppService } from './whatsapp.service';

describe('WhatsAppService - Self-Chat & DeviceSentMessage Handling', () => {
  const createService = (selfJidOverride = '') => {
    const config = {
      get: (key: string) => {
        if (key === 'whatsapp.authStateDir') return './auth_state';
        if (key === 'media.uploadDir') return './uploads';
        if (key === 'media.saveViewOnceMedia') return true;
        if (key === 'whatsapp.selfJid') return selfJidOverride;
        return undefined;
      },
    } as unknown as ConfigService;

    const prisma = {} as PrismaService;
    const events = { emit: jest.fn() } as unknown as EventEmitter2;

    const service = new WhatsAppService(config, prisma, events);
    (service as unknown as { sock: unknown }).sock = {
      user: {
        id: '94757573760:2@s.whatsapp.net',
        lid: '222922576769110:2@lid',
      },
    };
    return service;
  };

  it('normalizes self-chat PN and LID JIDs and matches both as self JIDs', () => {
    const service = createService();

    expect(service.getSelfChatTargetJid()).toBe('94757573760@s.whatsapp.net');
    expect(service.getCanonicalSelfJid()).toBe('94757573760@s.whatsapp.net');
    expect(service.isSelfJid('94757573760@s.whatsapp.net')).toBe(true);
    expect(service.isSelfJid('94757573760:0@s.whatsapp.net')).toBe(true);
    expect(service.isSelfJid('222922576769110@lid')).toBe(true);
    expect(service.isSelfJid('94771234567@s.whatsapp.net')).toBe(false);
  });

  it('unwraps deviceSentMessage and extracts text and quoted stanzaId', () => {
    const service = createService();

    const msg = {
      key: {
        id: 'DSM-1',
        remoteJid: '222922576769110@lid',
        fromMe: true,
      },
      message: {
        deviceSentMessage: {
          destinationJid: '222922576769110@lid',
          message: {
            extendedTextMessage: {
              text: 'Replying to portfolio visitor',
              contextInfo: {
                stanzaId: 'WA-VISITOR-123',
              },
            },
          },
        },
      },
    } as unknown as WAMessage;

    const extracted = (
      service as unknown as {
        extractMessageContent: (m: WAMessage) => {
          messageType: string;
          body?: string;
          quotedStanzaId?: string;
        };
      }
    ).extractMessageContent(msg);

    expect(extracted.messageType).toBe('TEXT');
    expect(extracted.body).toBe('Replying to portfolio visitor');
    expect(extracted.quotedStanzaId).toBe('WA-VISITOR-123');
  });
});
