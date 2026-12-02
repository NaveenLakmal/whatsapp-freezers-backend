jest.mock('../src/whatsapp/whatsapp.service', () => ({
  WhatsAppService: class WhatsAppService {},
}));

jest.setTimeout(30_000);

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { ConfiguredIoAdapter } from '../src/common/configured-io.adapter';
import { createCorsOptions } from '../src/common/cors.util';
import { AiService, GenAiClientLike } from '../src/modules/ai/ai.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { WhatsAppConversationService } from '../src/whatsapp/whatsapp-conversation.service';
import { WhatsAppService } from '../src/whatsapp/whatsapp.service';

describe('Multi-User Portfolio Chat & WhatsApp Isolation (E2E)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let aiService: AiService;
  let whatsappConvService: WhatsAppConversationService;

  const createdVisitorIds = new Set<string>();
  const createdWaJids = new Set<string>();
  const sentWhatsAppReplies: Array<{
    jid: string;
    text: string;
    options?: Record<string, unknown>;
  }> = [];
  const SELF_JID = '94757573760@s.whatsapp.net';

  let failNextGeminiCall = false;

  const mockWhatsAppService = {
    onModuleInit: jest.fn().mockResolvedValue(undefined),
    onModuleDestroy: jest.fn().mockResolvedValue(undefined),
    markMessageKeyAsRead: jest.fn().mockResolvedValue(undefined),
    sendTypingState: jest.fn().mockResolvedValue(undefined),
    isReadyToSend: jest.fn().mockReturnValue(true),
    getSelfChatTargetJid: jest.fn().mockReturnValue(SELF_JID),
    getCanonicalSelfJid: jest.fn().mockReturnValue(SELF_JID),
    isSelfJid: jest.fn((jid: string) => jid === SELF_JID),
    sendTextMessage: jest
      .fn()
      .mockImplementation(
        async (
          jid: string,
          text: string,
          options?: Record<string, unknown>,
        ) => {
          const msgId = `mock-bot-${Date.now()}-${Math.random()}`;
          sentWhatsAppReplies.push({ jid, text, options });
          return { key: { id: msgId, remoteJid: jid, fromMe: true } };
        },
      ),
    getConnectionInfo: jest
      .fn()
      .mockReturnValue({ status: 'open', updatedAt: new Date().toISOString() }),
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(WhatsAppService)
      .useValue(mockWhatsAppService)
      .compile();

    const expressApp =
      moduleFixture.createNestApplication<NestExpressApplication>();
    const config = expressApp.get(ConfigService);

    expressApp.set('trust proxy', 1);
    expressApp.enableCors(
      createCorsOptions(
        config.get<string[]>('cors.origins') ?? ['http://localhost:3001'],
        false,
      ),
    );
    expressApp.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    expressApp.useWebSocketAdapter(new ConfiguredIoAdapter(expressApp, config));
    expressApp.setGlobalPrefix('api/v1');

    app = expressApp;
    await app.init();

    prisma = app.get(PrismaService);
    aiService = app.get(AiService);
    whatsappConvService = app.get(WhatsAppConversationService);

    // Deterministic mock GenAI client that echoes channel/history length/current prompt
    // while simulating transient failure when failNextGeminiCall === true.
    const mockGenAi: GenAiClientLike = {
      models: {
        generateContent: jest
          .fn()
          .mockImplementation(async ({ contents, config: genConfig }) => {
            if (failNextGeminiCall) {
              const err = new Error('Simulated Gemini outage') as Error & {
                status: number;
              };
              err.status = 400; // non-retryable so failure test is immediate & deterministic
              throw err;
            }
            const lastTurn = contents[contents.length - 1];
            const lastText =
              (lastTurn?.parts?.[0] as { text?: string })?.text ?? '';
            const sysText = String(genConfig?.systemInstruction ?? '');
            const isWa = sysText.includes('Direct WhatsApp 1:1 conversation');
            return {
              text: `[${isWa ? 'whatsapp' : 'portfolio'} turns=${contents.length}] Reply to: ${lastText}`,
            };
          }),
      },
    };
    aiService.setClientForTesting(mockGenAi);
  });

  afterAll(async () => {
    if (createdVisitorIds.size > 0) {
      await prisma.visitor.deleteMany({
        where: { id: { in: Array.from(createdVisitorIds) } },
      });
    }
    if (createdWaJids.size > 0) {
      await prisma.conversation.deleteMany({
        where: {
          channel: 'whatsapp',
          externalUserId: { in: Array.from(createdWaJids) },
        },
      });
    }
    await app.close();
  });

  it('Test 1 & Test 2: creates anonymous HttpOnly session, handles chat, and restores session & history on return', async () => {
    const browserA = request.agent(app.getHttpServer());

    // Test 1: First visit creates new session and conversation
    const sessionRes = await browserA
      .post('/api/v1/portfolio-chat/session')
      .set('Origin', 'http://localhost:3001')
      .expect(200);

    expect(sessionRes.headers['access-control-allow-origin']).toBe(
      'http://localhost:3001',
    );
    expect(sessionRes.headers['access-control-allow-credentials']).toBe('true');

    const setCookies = sessionRes.headers['set-cookie'] as unknown as string[];
    expect(setCookies.some((c) => c.includes('HttpOnly'))).toBe(true);

    const { visitorId, conversationId, restored } = sessionRes.body;
    expect(visitorId).toBeTruthy();
    expect(conversationId).toBeTruthy();
    expect(restored).toBe(false);
    createdVisitorIds.add(visitorId);

    const sendRes = await browserA
      .post('/api/v1/portfolio-chat/messages')
      .send({
        conversationId,
        message: 'Tell me about React experience',
        clientMessageId: 't1-msg-1',
      })
      .expect(201);

    expect(sendRes.body.visitorMessage.message).toBe(
      'Tell me about React experience',
    );
    expect(sendRes.body.botMessage.message).toContain(
      'Reply to: Tell me about React experience',
    );

    // Test 2: Returning visitor (same cookie jar) reuses session and restores history
    const returnSessionRes = await browserA
      .post('/api/v1/portfolio-chat/session')
      .expect(200);

    expect(returnSessionRes.body.visitorId).toBe(visitorId);
    expect(returnSessionRes.body.conversationId).toBe(conversationId);
    expect(returnSessionRes.body.restored).toBe(true);

    const historyRes = await browserA
      .get(`/api/v1/portfolio-chat/messages?conversationId=${conversationId}`)
      .expect(200);

    expect(historyRes.body.conversationId).toBe(conversationId);
    expect(historyRes.body.messages).toHaveLength(2);
    expect(historyRes.body.messages[0].sender).toBe('visitor');
    expect(historyRes.body.messages[1].sender).toBe('bot');
  });

  it('Test 3, Test 4 & Test 5: isolates multiple simultaneous browsers/visitors & handles concurrent messages safely', async () => {
    const chrome = request.agent(app.getHttpServer());
    const firefox = request.agent(app.getHttpServer());
    const safari = request.agent(app.getHttpServer());

    const [s1, s2, s3] = await Promise.all([
      chrome.post('/api/v1/portfolio-chat/session').expect(200),
      firefox.post('/api/v1/portfolio-chat/session').expect(200),
      safari.post('/api/v1/portfolio-chat/session').expect(200),
    ]);

    createdVisitorIds.add(s1.body.visitorId);
    createdVisitorIds.add(s2.body.visitorId);
    createdVisitorIds.add(s3.body.visitorId);

    // Distinct visitors and conversations across browsers
    expect(
      new Set([s1.body.visitorId, s2.body.visitorId, s3.body.visitorId]).size,
    ).toBe(3);
    expect(
      new Set([
        s1.body.conversationId,
        s2.body.conversationId,
        s3.body.conversationId,
      ]).size,
    ).toBe(3);

    // Concurrent messages across 3 visitors + rapid 2nd message in Chrome
    const [r1, r2, r3] = await Promise.all([
      chrome.post('/api/v1/portfolio-chat/messages').send({
        conversationId: s1.body.conversationId,
        message: 'Ask about React',
        clientMessageId: 'conc-a1',
      }),
      firefox.post('/api/v1/portfolio-chat/messages').send({
        conversationId: s2.body.conversationId,
        message: 'Ask about NestJS',
        clientMessageId: 'conc-b1',
      }),
      safari.post('/api/v1/portfolio-chat/messages').send({
        conversationId: s3.body.conversationId,
        message: 'Ask about Medica HMS',
        clientMessageId: 'conc-c1',
      }),
    ]);

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(201);

    expect(r1.body.botMessage.message).toContain('Ask about React');
    expect(r2.body.botMessage.message).toContain('Ask about NestJS');
    expect(r3.body.botMessage.message).toContain('Ask about Medica HMS');

    // Follow-up in Chrome sees ONLY Chrome's history (turns=3: user1, model1, user2)
    const followUp = await chrome
      .post('/api/v1/portfolio-chat/messages')
      .send({
        conversationId: s1.body.conversationId,
        message: 'Follow up on React',
        clientMessageId: 'conc-a2',
      })
      .expect(201);

    expect(followUp.body.botMessage.message).toContain('turns=3');

    const [h1, h2, h3] = await Promise.all([
      chrome.get('/api/v1/portfolio-chat/messages').expect(200),
      firefox.get('/api/v1/portfolio-chat/messages').expect(200),
      safari.get('/api/v1/portfolio-chat/messages').expect(200),
    ]);

    expect(h1.body.messages).toHaveLength(4);
    expect(h2.body.messages).toHaveLength(2);
    expect(h3.body.messages).toHaveLength(2);
  });

  it('Test 6: runs WhatsApp auto-reply and 3 portfolio visitors simultaneously with zero channel mixing', async () => {
    const waJid = `9477999${Date.now()}@s.whatsapp.net`;
    createdWaJids.add(waJid);

    const v1 = request.agent(app.getHttpServer());
    const v2 = request.agent(app.getHttpServer());
    const v3 = request.agent(app.getHttpServer());

    const [s1, s2, s3] = await Promise.all([
      v1.post('/api/v1/portfolio-chat/session').expect(200),
      v2.post('/api/v1/portfolio-chat/session').expect(200),
      v3.post('/api/v1/portfolio-chat/session').expect(200),
    ]);

    createdVisitorIds.add(s1.body.visitorId);
    createdVisitorIds.add(s2.body.visitorId);
    createdVisitorIds.add(s3.body.visitorId);

    const replyStartCount = sentWhatsAppReplies.length;

    await Promise.all([
      whatsappConvService.handleIncomingTextEvent({
        jid: waJid,
        baileysId: `wa-e2e-${Date.now()}`,
        text: 'Hello from real WhatsApp',
        timestampSec: Math.floor(Date.now() / 1000),
        messageKey: { id: 'wa-key-1', remoteJid: waJid, fromMe: false },
      }),
      v1
        .post('/api/v1/portfolio-chat/messages')
        .send({
          conversationId: s1.body.conversationId,
          message: 'Portfolio V1',
        })
        .expect(201),
      v2
        .post('/api/v1/portfolio-chat/messages')
        .send({
          conversationId: s2.body.conversationId,
          message: 'Portfolio V2',
        })
        .expect(201),
      v3
        .post('/api/v1/portfolio-chat/messages')
        .send({
          conversationId: s3.body.conversationId,
          message: 'Portfolio V3',
        })
        .expect(201),
    ]);

    const waRepliesForRun = sentWhatsAppReplies
      .slice(replyStartCount)
      .filter((r) => r.jid === waJid);
    expect(waRepliesForRun).toHaveLength(1);
    expect(waRepliesForRun[0].text).toContain('[whatsapp');
    expect(waRepliesForRun[0].text).toContain('Hello from real WhatsApp');

    const waConv = await prisma.conversation.findUnique({
      where: {
        channel_externalUserId: { channel: 'whatsapp', externalUserId: waJid },
      },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });
    expect(waConv).toBeTruthy();
    expect(waConv?.visitorId).toBeNull();
    expect(waConv?.messages).toHaveLength(2);
    expect(waConv?.messages[0].message).toBe('Hello from real WhatsApp');
  });

  it('Test 7: rejects cross-visitor conversation access and unauthenticated requests', async () => {
    const visitorA = request.agent(app.getHttpServer());
    const visitorB = request.agent(app.getHttpServer());

    const sessionA = await visitorA
      .post('/api/v1/portfolio-chat/session')
      .expect(200);
    const sessionB = await visitorB
      .post('/api/v1/portfolio-chat/session')
      .expect(200);

    createdVisitorIds.add(sessionA.body.visitorId);
    createdVisitorIds.add(sessionB.body.visitorId);

    // Unauthenticated request (or passing only visitorId without cookie) must fail with 401
    await request(app.getHttpServer())
      .get(
        `/api/v1/portfolio-chat/messages?conversationId=${sessionA.body.conversationId}`,
      )
      .set('x-visitor-id', sessionA.body.visitorId)
      .expect(401);

    // Visitor B trying to read Visitor A's conversation must fail with 403
    await visitorB
      .get(
        `/api/v1/portfolio-chat/messages?conversationId=${sessionA.body.conversationId}`,
      )
      .expect(403);

    // Visitor B trying to post to Visitor A's conversation must fail with 403
    await visitorB
      .post('/api/v1/portfolio-chat/messages')
      .send({
        conversationId: sessionA.body.conversationId,
        message: 'Hijack attempt',
      })
      .expect(403);

    // Session deletion revokes access
    await visitorA.delete('/api/v1/portfolio-chat/session').expect(200);
    await visitorA.get('/api/v1/portfolio-chat/messages').expect(401);
  });

  it('Test 8: handles Gemini failure gracefully without losing visitor message and supports safe idempotent retry', async () => {
    const visitor = request.agent(app.getHttpServer());
    const sessionRes = await visitor
      .post('/api/v1/portfolio-chat/session')
      .expect(200);
    createdVisitorIds.add(sessionRes.body.visitorId);

    const convId = sessionRes.body.conversationId;
    const retryClientId = 'retry-client-msg-1';

    failNextGeminiCall = true;
    const failedRes = await visitor
      .post('/api/v1/portfolio-chat/messages')
      .send({
        conversationId: convId,
        message: 'Will this survive an AI outage?',
        clientMessageId: retryClientId,
      })
      .expect(503);

    expect(failedRes.body.retryable).toBe(true);
    expect(failedRes.body.visitorMessage.message).toBe(
      'Will this survive an AI outage?',
    );
    expect(JSON.stringify(failedRes.body)).not.toContain('GEMINI_API_KEY');

    // Recover Gemini and safely retry using the same clientMessageId
    failNextGeminiCall = false;
    const retryRes = await visitor
      .post('/api/v1/portfolio-chat/messages')
      .send({
        conversationId: convId,
        message: 'Will this survive an AI outage?',
        clientMessageId: retryClientId,
      })
      .expect(201);

    expect(retryRes.body.visitorMessage.id).toBe(
      failedRes.body.visitorMessage.id,
    );
    expect(retryRes.body.botMessage.message).toContain(
      'Will this survive an AI outage?',
    );

    // History must contain exactly 1 visitor message and 1 bot reply (no duplicate visitor message)
    const historyRes = await visitor
      .get(`/api/v1/portfolio-chat/messages?conversationId=${convId}`)
      .expect(200);
    expect(historyRes.body.messages).toHaveLength(2);
  });

  it('Test 9: mirrors portfolio messages to WhatsApp self-chat with direction & routes quoted self-chat replies back to portfolio', async () => {
    const visitor = request.agent(app.getHttpServer());
    const sessionRes = await visitor
      .post('/api/v1/portfolio-chat/session')
      .expect(200);
    createdVisitorIds.add(sessionRes.body.visitorId);

    const convId: string = sessionRes.body.conversationId;
    const startCount = sentWhatsAppReplies.length;

    const msgRes = await visitor
      .post('/api/v1/portfolio-chat/messages')
      .send({
        conversationId: convId,
        message: 'Are you available for freelance work?',
        clientMessageId: 'sync-test-1',
      })
      .expect(201);

    // Wait briefly for asynchronous self-chat queue to flush
    let syncedVisitorMsg: { syncedWaMessageId: string | null } | null = null;
    for (let i = 0; i < 20; i++) {
      syncedVisitorMsg = await prisma.conversationMessage.findUnique({
        where: { id: msgRes.body.visitorMessage.id },
        select: { syncedWaMessageId: true },
      });
      const syncedBotMsg = await prisma.conversationMessage.findUnique({
        where: { id: msgRes.body.botMessage.id },
        select: { syncedWaMessageId: true },
      });
      if (
        syncedVisitorMsg?.syncedWaMessageId &&
        syncedBotMsg?.syncedWaMessageId
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    expect(syncedVisitorMsg?.syncedWaMessageId).toBeTruthy();

    const selfChatSynced = sentWhatsAppReplies
      .slice(startCount)
      .filter((r) => r.jid === SELF_JID);
    expect(selfChatSynced.length).toBeGreaterThanOrEqual(2);
    expect(selfChatSynced[0].text).toContain('Portfolio Visitor');
    expect(selfChatSynced[0].text).toContain(
      'Are you available for freelance work?',
    );
    expect(selfChatSynced[0].options?.persistOverride).toEqual({
      fromMe: false,
      senderJid: `portfolio:${convId}:visitor`,
    });
    expect(selfChatSynced[1].text).toContain('AI Assistant');
    expect(selfChatSynced[1].options?.persistOverride).toEqual({
      fromMe: true,
      senderJid: `portfolio:${convId}:bot`,
    });

    // Simulate Naveen quoting the mirrored visitor message inside his WhatsApp self-chat
    await whatsappConvService.handleSelfChatTextEvent({
      jid: SELF_JID,
      canonicalJid: SELF_JID,
      baileysId: `wa-owner-quote-${Date.now()}`,
      text: 'Yes, reach out anytime via email!',
      timestampSec: Math.floor(Date.now() / 1000),
      messageKey: { id: 'wa-owner-key', remoteJid: SELF_JID, fromMe: true },
      quotedStanzaId: syncedVisitorMsg!.syncedWaMessageId!,
    });

    const updatedHistory = await visitor
      .get(`/api/v1/portfolio-chat/messages?conversationId=${convId}`)
      .expect(200);
    expect(updatedHistory.body.messages).toHaveLength(3);
    expect(updatedHistory.body.messages[2].sender).toBe('bot');
    expect(updatedHistory.body.messages[2].message).toBe(
      'Yes, reach out anytime via email!',
    );
  });
});
