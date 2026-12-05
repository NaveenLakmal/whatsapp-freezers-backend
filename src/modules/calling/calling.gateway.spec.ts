jest.mock('../../whatsapp/whatsapp.service', () => ({
  WhatsAppService: class {},
}));

import { ConfigService } from '@nestjs/config';
import type { Socket } from 'socket.io';
import { PortfolioChatService } from '../portfolio-chat/portfolio-chat.service';
import { CallingGateway } from './calling.gateway';
import { CallingService } from './calling.service';

describe('CallingGateway', () => {
  const config = {
    get: (key: string) =>
      key === 'portfolioChat.sessionCookieName'
        ? 'portfolio_chat_session'
        : undefined,
  } as unknown as ConfigService;

  const createMockSocket = (cookieHeader?: string) => {
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const disconnectFn = jest.fn();
    const socket = {
      id: 'call-sock-1',
      handshake: {
        headers: {
          cookie: cookieHeader,
        },
      },
      data: {} as Record<string, unknown>,
      emit: jest.fn((event: string, payload: unknown) => {
        emitted.push({ event, payload });
      }),
      disconnect: disconnectFn,
    };
    return { socket: socket as unknown as Socket, emitted, disconnectFn };
  };

  it('rejects unauthenticated connections without a valid session cookie', async () => {
    const mockChat = {
      validateSessionToken: jest.fn(),
    } as unknown as PortfolioChatService;
    const mockCalling = {
      handleSocketDisconnect: jest.fn(),
    } as unknown as CallingService;

    const gateway = new CallingGateway(config, mockChat, mockCalling);
    const { socket, emitted, disconnectFn } = createMockSocket(undefined);

    await gateway.handleConnection(socket);

    expect(disconnectFn).toHaveBeenCalledWith(true);
    expect(emitted.some((e) => e.event === 'auth-error')).toBe(true);
  });

  it('authenticates valid session cookie and routes call events only to owner socket', async () => {
    const mockChat = {
      validateSessionToken: jest.fn().mockResolvedValue({
        sessionId: 'sess-1',
        visitorId: 'visitor-1',
        expiresAt: new Date(Date.now() + 60_000),
      }),
    } as unknown as PortfolioChatService;

    const startCallFn = jest.fn().mockResolvedValue({
      ok: true,
      callId: 'CALL-1',
      state: 'calling',
    });
    const pushOutgoingAudioFn = jest.fn().mockReturnValue({ ok: true });
    const setMutedFn = jest
      .fn()
      .mockReturnValue({ ok: true, callId: 'CALL-1', muted: true });
    const hangupFn = jest
      .fn()
      .mockReturnValue({ ok: true, callId: 'CALL-1', state: 'ending' });
    const handleSocketDisconnectFn = jest.fn();

    const mockCalling = {
      startCall: startCallFn,
      pushOutgoingAudio: pushOutgoingAudioFn,
      setMuted: setMutedFn,
      hangup: hangupFn,
      handleSocketDisconnect: handleSocketDisconnectFn,
    } as unknown as CallingService;

    const gateway = new CallingGateway(config, mockChat, mockCalling);
    const roomEmit = jest.fn();
    const toSpy = jest.fn().mockReturnValue({ emit: roomEmit });
    gateway.server = { to: toSpy } as unknown as CallingGateway['server'];

    const { socket } = createMockSocket('portfolio_chat_session=valid-token');
    await gateway.handleConnection(socket);
    expect(socket.data.visitorId).toBe('visitor-1');

    const startRes = await gateway.handleCallStart(socket, {});
    expect(startRes.ok).toBe(true);
    expect(startCallFn).toHaveBeenCalledWith(
      'call-sock-1',
      'visitor-1',
      undefined,
    );

    const audioBuf = Buffer.alloc(16);
    gateway.handleAudioOut(socket, audioBuf);
    expect(pushOutgoingAudioFn).toHaveBeenCalledWith(
      'call-sock-1',
      'visitor-1',
      audioBuf,
    );

    gateway.handleMute(socket, { muted: true });
    expect(setMutedFn).toHaveBeenCalledWith('call-sock-1', 'visitor-1', true);

    gateway.handleCallingAudioIn({
      ownerSocketId: 'call-sock-1',
      callId: 'CALL-1',
      audio: audioBuf,
    });
    expect(toSpy).toHaveBeenCalledWith('call-sock-1');
    expect(roomEmit).toHaveBeenCalledWith('call:audio-in', audioBuf);

    gateway.handleHangup(socket);
    expect(hangupFn).toHaveBeenCalledWith('call-sock-1', 'visitor-1', 'hangup');

    gateway.handleDisconnect(socket);
    expect(handleSocketDisconnectFn).toHaveBeenCalledWith('call-sock-1');
  });
});
