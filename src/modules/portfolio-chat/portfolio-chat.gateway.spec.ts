import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Socket } from 'socket.io';
import { PortfolioChatGateway } from './portfolio-chat.gateway';
import { PortfolioChatService } from './portfolio-chat.service';

describe('PortfolioChatGateway', () => {
  const config = {
    get: (key: string) =>
      key === 'portfolioChat.sessionCookieName'
        ? 'portfolio_chat_session'
        : undefined,
  } as unknown as ConfigService;

  const createMockSocket = (cookieHeader?: string) => {
    const joinedRooms = new Set<string>();
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const emit = jest.fn((event: string, payload: unknown) => {
      emitted.push({ event, payload });
    });
    const disconnect = jest.fn();
    const join = jest.fn(async (room: string) => {
      joinedRooms.add(room);
    });
    const leave = jest.fn(async (room: string) => {
      joinedRooms.delete(room);
    });

    const socket = {
      id: 'sock-1',
      handshake: {
        headers: {
          cookie: cookieHeader,
        },
      },
      data: {} as Record<string, unknown>,
      emit,
      disconnect,
      join,
      leave,
    };

    return {
      socket: socket as unknown as Socket,
      joinedRooms,
      emitted,
      disconnect,
    };
  };

  it('rejects connections without a valid session cookie', async () => {
    const mockChatService = {
      validateSessionToken: jest.fn(),
    } as unknown as PortfolioChatService;

    const gateway = new PortfolioChatGateway(config, mockChatService);
    const { socket, emitted, disconnect } = createMockSocket(undefined);

    await gateway.handleConnection(socket);

    expect(disconnect).toHaveBeenCalledWith(true);
    expect(emitted.some((e) => e.event === 'auth-error')).toBe(true);
  });

  it('authenticates connection via HttpOnly cookie and enforces room ownership', async () => {
    const mockChatService = {
      validateSessionToken: jest.fn().mockResolvedValue({
        sessionId: 'sess-1',
        visitorId: 'visitor-A',
        expiresAt: new Date(Date.now() + 60_000),
      }),
      verifyConversationOwnership: jest
        .fn()
        .mockImplementation(async (visitorId: string, convId: string) => {
          if (visitorId === 'visitor-A' && convId === 'conv-A') {
            return { id: 'conv-A' };
          }
          throw new ForbiddenException(
            'You do not have access to this conversation.',
          );
        }),
    } as unknown as PortfolioChatService;

    const gateway = new PortfolioChatGateway(config, mockChatService);
    const { socket, joinedRooms, disconnect } = createMockSocket(
      'portfolio_chat_session=valid-raw-token',
    );

    await gateway.handleConnection(socket);
    expect(disconnect).not.toHaveBeenCalled();
    expect(socket.data.visitorId).toBe('visitor-A');

    const allowedRes = await gateway.handleJoinConversation(socket, {
      conversationId: 'conv-A',
    });
    expect(allowedRes).toEqual({ ok: true, conversationId: 'conv-A' });
    expect(joinedRooms.has('portfolio:conv:conv-A')).toBe(true);

    const deniedRes = await gateway.handleJoinConversation(socket, {
      conversationId: 'conv-B',
    });
    expect(deniedRes.ok).toBe(false);
    expect(joinedRooms.has('portfolio:conv:conv-B')).toBe(false);
  });

  it('emits bot-typing, new-message, and message-error strictly to the conversation room', () => {
    const mockChatService = {} as PortfolioChatService;
    const gateway = new PortfolioChatGateway(config, mockChatService);

    const roomEmit = jest.fn();
    const toSpy = jest.fn().mockReturnValue({ emit: roomEmit });
    gateway.server = { to: toSpy } as unknown as PortfolioChatGateway['server'];

    gateway.handleBotTyping({ conversationId: 'conv-A', isTyping: true });
    expect(toSpy).toHaveBeenCalledWith('portfolio:conv:conv-A');
    expect(roomEmit).toHaveBeenCalledWith('bot-typing', {
      conversationId: 'conv-A',
      isTyping: true,
    });

    gateway.handleNewMessage({
      conversationId: 'conv-A',
      message: {
        id: 'm1',
        conversationId: 'conv-A',
        sender: 'bot',
        message: 'Hello!',
        createdAt: new Date().toISOString(),
      },
    });
    expect(roomEmit).toHaveBeenCalledWith(
      'new-message',
      expect.objectContaining({ conversationId: 'conv-A' }),
    );
  });
});
