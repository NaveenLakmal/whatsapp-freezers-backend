jest.mock('../../whatsapp/whatsapp.service', () => ({
  WhatsAppService: class {},
}));

import { EventEmitter } from 'node:events';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WhatsAppService } from '../../whatsapp/whatsapp.service';
import { CallingService } from './calling.service';
import { FIXED_CALL_RECIPIENT_NUMBER } from './calling.types';

class MockActiveCall extends EventEmitter {
  callId = 'CALL-123';
  pushAudio = jest.fn();
  flushAudio = jest.fn();
  mute = jest.fn();
  end = jest.fn(() => {
    this.emit('ended', 'hangup');
  });
}

describe('CallingService', () => {
  const createDeps = (
    opts: {
      readyToSend?: boolean;
      selfPnJid?: string;
      activeCall?: MockActiveCall;
    } = {},
  ) => {
    const activeCall = opts.activeCall ?? new MockActiveCall();
    const mockCallingClient = {
      call: jest.fn().mockResolvedValue(activeCall),
      isReady: jest.fn().mockReturnValue(true),
    };

    const whatsapp = {
      isReadyToSend: jest.fn().mockReturnValue(opts.readyToSend ?? true),
      getSelfJidCandidates: jest.fn().mockReturnValue({
        pnJid: opts.selfPnJid ?? '94757573760@s.whatsapp.net',
        lidJid: '222922576769110@lid',
      }),
      getCallingClient: jest.fn().mockResolvedValue(mockCallingClient),
    } as unknown as WhatsAppService;

    const config = {
      get: (key: string) => {
        if (key === 'calling.enabled') return true;
        if (key === 'calling.maxDurationMs') return 60_000;
        if (key === 'calling.ringTimeoutMs') return 30_000;
        return undefined;
      },
    } as unknown as ConfigService;

    const emitSpy = jest.fn();
    const events = {
      emit: emitSpy,
    } as unknown as EventEmitter2;

    const service = new CallingService(whatsapp, config, events);
    activeService = service;
    return {
      service,
      whatsapp,
      mockCallingClient,
      activeCall,
      events,
      emitSpy,
    };
  };

  let activeService: CallingService | null = null;

  afterEach(() => {
    activeService?.onModuleDestroy();
    activeService = null;
    jest.useRealTimers();
  });

  it('rejects attempts to override the fixed recipient number', async () => {
    const { service, mockCallingClient } = createDeps();

    const res = await service.startCall('sock-1', 'visitor-1', '94771234567');
    expect(res.ok).toBe(false);
    expect(res.code).toBe('FORBIDDEN_RECIPIENT');
    expect(mockCallingClient.call).not.toHaveBeenCalled();
  });

  it('always places outgoing calls to the fixed recipient 94789418306', async () => {
    const { service, mockCallingClient } = createDeps();

    const res = await service.startCall('sock-1', 'visitor-1');
    expect(res.ok).toBe(true);
    expect(res.callId).toBe('CALL-123');
    expect(mockCallingClient.call).toHaveBeenCalledWith(
      FIXED_CALL_RECIPIENT_NUMBER,
      expect.objectContaining({ audioSource: 'silence' }),
    );
  });

  it('enforces a single active call and rejects unauthorized controllers', async () => {
    const { service, activeCall } = createDeps();

    const first = await service.startCall('sock-1', 'visitor-1');
    expect(first.ok).toBe(true);

    const second = await service.startCall('sock-2', 'visitor-2');
    expect(second.ok).toBe(false);
    expect(second.code).toBe('CALL_BUSY');

    const unauthMute = service.setMuted('sock-2', 'visitor-2', true);
    expect(unauthMute.ok).toBe(false);

    const unauthHangup = service.hangup('sock-2', 'visitor-2');
    expect(unauthHangup.ok).toBe(false);
    expect(activeCall.end).not.toHaveBeenCalled();
  });

  it('routes valid binary PCM audio between owner socket and active call', async () => {
    const { service, activeCall, emitSpy } = createDeps();

    await service.startCall('sock-1', 'visitor-1');
    activeCall.emit('connected');

    // Invalid JSON array payload rejected
    const badJson = service.pushOutgoingAudio(
      'sock-1',
      'visitor-1',
      [0.1, 0.2],
    );
    expect(badJson.ok).toBe(false);
    expect(badJson.code).toBe('INVALID_AUDIO_PACKET');

    // Unaligned byte offset Buffer handled safely
    const rawPool = Buffer.alloc(17);
    const floatChunk = new Float32Array([0.25, -0.5, 0.75]);
    Buffer.from(floatChunk.buffer).copy(rawPool, 1);
    const unalignedSlice = rawPool.subarray(1, 13);

    const okAudio = service.pushOutgoingAudio(
      'sock-1',
      'visitor-1',
      unalignedSlice,
    );
    expect(okAudio.ok).toBe(true);
    expect(activeCall.pushAudio).toHaveBeenCalledTimes(1);
    const pushed = activeCall.pushAudio.mock.calls[0][0] as Float32Array;
    expect(pushed).toBeInstanceOf(Float32Array);
    expect(pushed.length).toBe(3);
    expect(pushed[0]).toBeCloseTo(0.25, 5);
    expect(pushed[1]).toBeCloseTo(-0.5, 5);

    // Muting stops uplink pushes and flushes feeder
    service.setMuted('sock-1', 'visitor-1', true);
    expect(activeCall.mute).toHaveBeenCalledWith(true);
    expect(activeCall.flushAudio).toHaveBeenCalledTimes(1);
    service.pushOutgoingAudio('sock-1', 'visitor-1', unalignedSlice);
    expect(activeCall.pushAudio).toHaveBeenCalledTimes(1);

    // Incoming audio from WhatsApp emits solely to ownerSocketId
    activeCall.emit('audio', new Float32Array([0.1, -0.2]));
    expect(emitSpy).toHaveBeenCalledWith(
      'calling.audio.in',
      expect.objectContaining({
        ownerSocketId: 'sock-1',
        callId: 'CALL-123',
        audio: expect.any(Buffer),
      }),
    );
  });

  it('terminates active call safely when owner socket disconnects', async () => {
    const { service, activeCall } = createDeps();

    await service.startCall('sock-1', 'visitor-1');
    activeCall.emit('connected');

    service.handleSocketDisconnect('sock-1');
    expect(activeCall.end).toHaveBeenCalledTimes(1);
    expect(service.getActiveCallSummary()).toEqual({ active: false });
  });

  it('notifies caller immediately when callee rejects while ringing and permits subsequent calls', async () => {
    const call1 = new MockActiveCall();
    call1.callId = 'CALL-1';
    const call2 = new MockActiveCall();
    call2.callId = 'CALL-2';

    const { service, mockCallingClient, emitSpy } = createDeps({
      activeCall: call1,
    });
    mockCallingClient.call
      .mockResolvedValueOnce(call1)
      .mockResolvedValueOnce(call2);

    await service.startCall('sock-1', 'visitor-1');
    call1.emit('ringing');

    // Receiver rejects before answering
    call1.emit('ended', 'rejected');

    expect(service.getActiveCallSummary()).toEqual({ active: false });
    expect(emitSpy).toHaveBeenCalledWith(
      'calling.status',
      expect.objectContaining({
        ownerSocketId: 'sock-1',
        status: expect.objectContaining({
          callId: 'CALL-1',
          state: 'ended',
          reason: 'rejected',
          error: 'Call was declined by recipient.',
        }),
      }),
    );

    // Consecutive call on the same WebSocket works immediately
    const secondRes = await service.startCall('sock-1', 'visitor-1');
    expect(secondRes.ok).toBe(true);
    expect(secondRes.callId).toBe('CALL-2');
    expect(service.getActiveCallSummary()).toEqual({
      active: true,
      callId: 'CALL-2',
      state: 'calling',
    });
  });

  it('cleans up session when receiver ends an answered call and supports consecutive calls', async () => {
    const call1 = new MockActiveCall();
    call1.callId = 'CALL-ANSWERED-1';
    const call2 = new MockActiveCall();
    call2.callId = 'CALL-ANSWERED-2';

    const { service, mockCallingClient, emitSpy } = createDeps({
      activeCall: call1,
    });
    mockCallingClient.call
      .mockResolvedValueOnce(call1)
      .mockResolvedValueOnce(call2);

    await service.startCall('sock-1', 'visitor-1');
    call1.emit('ringing');
    call1.emit('connected');
    call1.emit('ended', 'ended');

    expect(call1.flushAudio).toHaveBeenCalledTimes(1);
    expect(service.getActiveCallSummary()).toEqual({ active: false });
    expect(emitSpy).toHaveBeenCalledWith(
      'calling.status',
      expect.objectContaining({
        ownerSocketId: 'sock-1',
        status: expect.objectContaining({
          callId: 'CALL-ANSWERED-1',
          state: 'ended',
          reason: 'ended',
        }),
      }),
    );

    const next = await service.startCall('sock-1', 'visitor-1');
    expect(next.ok).toBe(true);
    expect(next.callId).toBe('CALL-ANSWERED-2');
  });

  it('preserves timeout reason when ringTimeoutTimer triggers activeCall.end()', async () => {
    jest.useFakeTimers();
    const { service, activeCall, emitSpy } = createDeps();

    await service.startCall('sock-1', 'visitor-1');
    activeCall.emit('ringing');

    jest.advanceTimersByTime(30_000);

    expect(activeCall.end).toHaveBeenCalledTimes(1);
    expect(service.getActiveCallSummary()).toEqual({ active: false });
    expect(emitSpy).toHaveBeenCalledWith(
      'calling.status',
      expect.objectContaining({
        status: expect.objectContaining({
          callId: 'CALL-123',
          state: 'ended',
          reason: 'timeout',
          error: 'No answer from recipient.',
        }),
      }),
    );
  });

  it('makes repeated hangup calls idempotent while ending', async () => {
    const { service, activeCall, emitSpy } = createDeps();
    activeCall.end = jest.fn(); // Defer emitting 'ended'

    await service.startCall('sock-1', 'visitor-1');
    activeCall.emit('ringing');

    const first = service.hangup('sock-1', 'visitor-1');
    const second = service.hangup('sock-1', 'visitor-1');

    expect(first).toEqual({
      ok: true,
      callId: 'CALL-123',
      state: 'ending',
    });
    expect(second).toEqual({
      ok: true,
      callId: 'CALL-123',
      state: 'ending',
    });
    expect(activeCall.end).toHaveBeenCalledTimes(1);

    const endingEmits = emitSpy.mock.calls.filter(
      ([ev, payload]) =>
        ev === 'calling.status' && payload?.status?.state === 'ending',
    );
    expect(endingEmits).toHaveLength(1);
  });

  it('does not emit failed status if hangup cancelled startCall before call() resolved or rejected', async () => {
    const { service, mockCallingClient, emitSpy } = createDeps();
    let rejectCall!: (err: Error) => void;
    mockCallingClient.call.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectCall = reject;
        }),
    );

    const startPromise = service.startCall('sock-1', 'visitor-1');
    // Flush microtasks so startCall enters mockCallingClient.call()
    await Promise.resolve();
    await Promise.resolve();

    const hangupRes = service.hangup('sock-1', 'visitor-1');
    expect(hangupRes).toEqual({ ok: true, state: 'ended' });

    rejectCall(new Error('network abort'));
    const startRes = await startPromise;
    expect(startRes.ok).toBe(false);

    const failedEmits = emitSpy.mock.calls.filter(
      ([ev, payload]) =>
        ev === 'calling.status' && payload?.status?.state === 'failed',
    );
    expect(failedEmits).toHaveLength(0);
  });
});
