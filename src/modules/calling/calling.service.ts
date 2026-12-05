import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import type { ActiveCall } from 'whatsapp-call-bridge';
import { WhatsAppService } from '../../whatsapp/whatsapp.service';
import {
  CallActionResult,
  CallLifecycleState,
  CallStatusPayload,
  FIXED_CALL_RECIPIENT_NUMBER,
  MAX_AUDIO_CHUNK_BYTES,
} from './calling.types';

const WASM_CALL_STATE = {
  Idle: 0,
  Calling: 1,
  PreacceptReceived: 2,
  AcceptReceived: 5,
  Active: 6,
  Ending: 13,
} as const;

interface ActiveCallSession {
  callId: string;
  ownerSocketId: string;
  ownerVisitorId: string;
  state: CallLifecycleState;
  muted: boolean;
  startedAt: number;
  connectedAt?: number;
  activeCall: ActiveCall | null;
  ringTimeoutTimer: ReturnType<typeof setTimeout> | null;
  cancelledBeforeStart: boolean;
  endReasonOverride?: string;
  cleanupCallListeners?: () => void;
}

@Injectable()
export class CallingService implements OnModuleDestroy {
  private readonly logger = new Logger(CallingService.name);
  private activeSession: ActiveCallSession | null = null;

  constructor(
    private readonly whatsapp: WhatsAppService,
    private readonly config: ConfigService,
    private readonly events: EventEmitter2,
  ) {}

  onModuleDestroy(): void {
    const session = this.activeSession;
    if (!session) return;
    this.terminateSession(
      session,
      'failed',
      'shutdown',
      'Server is restarting.',
    );
  }

  @OnEvent('whatsapp.socket.close')
  handleWhatsAppSocketClose(): void {
    const session = this.activeSession;
    if (!session) return;
    this.terminateSession(
      session,
      'failed',
      'whatsapp_disconnected',
      'WhatsApp connection was lost during the call.',
    );
  }

  getActiveCallSummary(): {
    active: boolean;
    callId?: string;
    state?: CallLifecycleState;
  } {
    if (!this.activeSession) {
      return { active: false };
    }
    return {
      active: true,
      callId: this.activeSession.callId,
      state: this.activeSession.state,
    };
  }

  async startCall(
    ownerSocketId: string,
    ownerVisitorId: string,
    requestedRecipient?: unknown,
  ): Promise<CallActionResult> {
    if (typeof requestedRecipient === 'string' && requestedRecipient.trim()) {
      const normalized = requestedRecipient.replace(/\D/g, '');
      if (normalized && normalized !== FIXED_CALL_RECIPIENT_NUMBER) {
        this.logger.warn(
          `Blocked call attempt to unauthorized recipient from visitorId=${ownerVisitorId}`,
        );
        return {
          ok: false,
          code: 'FORBIDDEN_RECIPIENT',
          error: 'Only outgoing calls to Naveen Lakmal are permitted.',
        };
      }
    }

    const enabled = this.config.get<boolean>('calling.enabled') ?? true;
    if (!enabled) {
      return {
        ok: false,
        code: 'CALLING_DISABLED',
        error: 'Voice calling is currently disabled.',
      };
    }

    if (this.activeSession) {
      this.emitStatusToSocket(ownerSocketId, {
        state: 'failed',
        reason: 'busy',
        error:
          'Another call is currently in progress. Please try again shortly.',
      });
      return {
        ok: false,
        code: 'CALL_BUSY',
        error:
          'Another call is currently in progress. Please try again shortly.',
      };
    }

    if (!this.whatsapp.isReadyToSend()) {
      const msg =
        'WhatsApp is currently disconnected. Please try again shortly.';
      this.emitStatusToSocket(ownerSocketId, {
        state: 'failed',
        reason: 'whatsapp_disconnected',
        error: msg,
      });
      return {
        ok: false,
        code: 'WHATSAPP_DISCONNECTED',
        error: msg,
      };
    }

    const selfCandidates = this.whatsapp.getSelfJidCandidates();
    const selfDigits = selfCandidates.pnJid?.replace(/@.*$/, '') ?? '';
    if (selfDigits === FIXED_CALL_RECIPIENT_NUMBER) {
      const msg =
        'Cannot place a WhatsApp call to the same linked WhatsApp account.';
      this.emitStatusToSocket(ownerSocketId, {
        state: 'failed',
        reason: 'self_call_unsupported',
        error: msg,
      });
      return {
        ok: false,
        code: 'SELF_CALL_UNSUPPORTED',
        error: msg,
      };
    }

    const pendingCallId = `pending-${Date.now()}`;
    const session: ActiveCallSession = {
      callId: pendingCallId,
      ownerSocketId,
      ownerVisitorId,
      state: 'initializing',
      muted: false,
      startedAt: Date.now(),
      activeCall: null,
      ringTimeoutTimer: null,
      cancelledBeforeStart: false,
    };
    this.activeSession = session;
    this.emitSessionStatus(session, 'initializing');

    try {
      const callingClient = await this.whatsapp.getCallingClient();

      if (this.activeSession !== session || session.cancelledBeforeStart) {
        return { ok: true, state: 'ended' };
      }

      this.emitSessionStatus(session, 'calling');

      const maxDurationMs =
        this.config.get<number>('calling.maxDurationMs') ?? 15 * 60 * 1000;
      const ringTimeoutMs =
        this.config.get<number>('calling.ringTimeoutMs') ?? 45 * 1000;

      const activeCall = await callingClient.call(FIXED_CALL_RECIPIENT_NUMBER, {
        audioSource: 'silence',
        durationMs: maxDurationMs,
      });

      if (this.activeSession !== session || session.cancelledBeforeStart) {
        try {
          activeCall.end();
        } catch {
          // Ignore hangup errors for cancelled call.
        }
        return { ok: true, state: 'ended' };
      }

      session.activeCall = activeCall;
      session.callId = activeCall.callId;
      this.attachActiveCallListeners(session, activeCall);

      if ((activeCall as { ended?: boolean }).ended === true) {
        const endReason =
          (activeCall as { endReason?: string | null }).endReason ?? 'ended';
        this.terminateFromCallEvent(session, endReason);
        return {
          ok: true,
          callId: session.callId,
          state: 'ended',
        };
      }

      session.ringTimeoutTimer = setTimeout(() => {
        if (
          this.activeSession === session &&
          session.state !== 'connected' &&
          session.state !== 'ending' &&
          session.state !== 'ended' &&
          session.state !== 'failed'
        ) {
          this.logger.warn(
            `Call ring timeout reached [callId=${session.callId}]`,
          );
          session.endReasonOverride = 'timeout';
          session.state = 'ending';
          this.emitSessionStatus(session, 'ending', { reason: 'timeout' });
          try {
            activeCall.end();
          } catch {
            this.terminateSession(
              session,
              'ended',
              'timeout',
              'No answer from recipient.',
              false,
            );
          }
        }
      }, ringTimeoutMs);
      session.ringTimeoutTimer.unref?.();

      if (activeCall.state === WASM_CALL_STATE.PreacceptReceived) {
        this.emitSessionStatus(session, 'ringing');
      } else if (activeCall.state === WASM_CALL_STATE.AcceptReceived) {
        this.emitSessionStatus(session, 'connecting');
      } else if (activeCall.state === WASM_CALL_STATE.Active) {
        if (session.ringTimeoutTimer) {
          clearTimeout(session.ringTimeoutTimer);
          session.ringTimeoutTimer = null;
        }
        if (!session.connectedAt) {
          session.connectedAt = Date.now();
        }
        this.emitSessionStatus(session, 'connected', {
          connectedAt: new Date(session.connectedAt).toISOString(),
        });
      } else if (this.activeSession === session) {
        this.emitSessionStatus(session, session.state);
      }
      this.logger.log(
        `Outgoing call started [callId=${session.callId} visitorId=${ownerVisitorId}]`,
      );

      return {
        ok: true,
        callId: session.callId,
        state: session.state,
      };
    } catch (err) {
      const rawMessage =
        err instanceof Error ? err.message : 'Unable to start WhatsApp call.';
      const friendlyMessage = this.mapCallErrorMessage(rawMessage);
      this.logger.error(
        `Failed to start outgoing call [visitorId=${ownerVisitorId}]: ${rawMessage}`,
      );

      if (this.activeSession === session) {
        this.cleanupSessionResources(session);
        this.activeSession = null;
      }

      if (!session.cancelledBeforeStart) {
        session.state = 'failed';
        this.emitStatusToSocket(ownerSocketId, {
          callId: session.callId.startsWith('pending-')
            ? undefined
            : session.callId,
          state: 'failed',
          reason: 'init_failed',
          error: friendlyMessage,
        });
      }

      return {
        ok: false,
        code: 'CALL_START_FAILED',
        error: friendlyMessage,
      };
    }
  }

  pushOutgoingAudio(
    socketId: string,
    visitorId: string,
    rawPayload: unknown,
  ): CallActionResult {
    const session = this.activeSession;
    if (
      !session ||
      session.ownerSocketId !== socketId ||
      session.ownerVisitorId !== visitorId
    ) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_OR_NO_CALL',
        error: 'Not authorized to send audio for the active call.',
      };
    }

    if (!session.activeCall || session.state !== 'connected') {
      return { ok: true };
    }

    const pcm = this.parseBinaryPcmPacket(rawPayload);
    if (!pcm) {
      return {
        ok: false,
        code: 'INVALID_AUDIO_PACKET',
        error: 'Invalid binary PCM audio packet.',
      };
    }

    if (session.muted) {
      return { ok: true, muted: true };
    }

    session.activeCall.pushAudio(pcm);
    return { ok: true };
  }

  setMuted(
    socketId: string,
    visitorId: string,
    muted: boolean,
  ): CallActionResult {
    const session = this.activeSession;
    if (
      !session ||
      session.ownerSocketId !== socketId ||
      session.ownerVisitorId !== visitorId
    ) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_OR_NO_CALL',
        error: 'No active call owned by this client.',
      };
    }

    session.muted = Boolean(muted);
    if (session.activeCall) {
      session.activeCall.mute(session.muted);
      if (session.muted) {
        session.activeCall.flushAudio();
      }
    }

    this.emitSessionStatus(session, session.state, { muted: session.muted });
    return {
      ok: true,
      callId: session.callId,
      state: session.state,
      muted: session.muted,
    };
  }

  hangup(
    socketId: string,
    visitorId: string,
    reason = 'hangup',
  ): CallActionResult {
    const session = this.activeSession;
    if (
      !session ||
      session.ownerSocketId !== socketId ||
      session.ownerVisitorId !== visitorId
    ) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_OR_NO_CALL',
        error: 'No active call owned by this client.',
      };
    }

    return this.terminateSessionByOwner(session, reason);
  }

  handleSocketDisconnect(socketId: string): void {
    const session = this.activeSession;
    if (!session || session.ownerSocketId !== socketId) {
      return;
    }

    this.logger.log(
      `Calling client socket disconnected; terminating active call [callId=${session.callId}]`,
    );
    this.terminateSessionByOwner(session, 'client_disconnect');
  }

  private terminateSessionByOwner(
    session: ActiveCallSession,
    reason: string,
  ): CallActionResult {
    if (!session.activeCall) {
      session.cancelledBeforeStart = true;
      session.state = 'ended';
      this.cleanupSessionResources(session);
      if (this.activeSession === session) {
        this.activeSession = null;
      }
      this.emitStatusToSocket(session.ownerSocketId, {
        state: 'ended',
        reason,
      });
      return { ok: true, state: 'ended' };
    }

    if (
      session.state === 'ending' ||
      session.state === 'ended' ||
      session.state === 'failed'
    ) {
      return { ok: true, callId: session.callId, state: session.state };
    }

    if (session.ringTimeoutTimer) {
      clearTimeout(session.ringTimeoutTimer);
      session.ringTimeoutTimer = null;
    }

    session.endReasonOverride = reason;
    session.state = 'ending';
    this.emitSessionStatus(session, 'ending', { reason });

    try {
      session.activeCall.end();
    } catch {
      this.terminateSession(session, 'ended', reason);
    }

    return { ok: true, callId: session.callId, state: session.state };
  }

  private attachActiveCallListeners(
    session: ActiveCallSession,
    activeCall: ActiveCall,
  ): void {
    const onState = (wasmState: number) => {
      if (this.activeSession !== session) return;
      if (wasmState === WASM_CALL_STATE.Calling) {
        this.emitSessionStatus(session, 'calling');
      } else if (wasmState === WASM_CALL_STATE.PreacceptReceived) {
        this.emitSessionStatus(session, 'ringing');
      } else if (wasmState === WASM_CALL_STATE.AcceptReceived) {
        this.emitSessionStatus(session, 'connecting');
      } else if (wasmState === WASM_CALL_STATE.Active) {
        if (session.ringTimeoutTimer) {
          clearTimeout(session.ringTimeoutTimer);
          session.ringTimeoutTimer = null;
        }
        if (!session.connectedAt) {
          session.connectedAt = Date.now();
        }
        this.emitSessionStatus(session, 'connected', {
          connectedAt: new Date(session.connectedAt).toISOString(),
        });
      }
    };

    const onRinging = () => {
      if (this.activeSession !== session) return;
      if (session.state === 'initializing' || session.state === 'calling') {
        this.emitSessionStatus(session, 'ringing');
      }
    };

    const onConnected = () => {
      if (this.activeSession !== session) return;
      if (session.ringTimeoutTimer) {
        clearTimeout(session.ringTimeoutTimer);
        session.ringTimeoutTimer = null;
      }
      if (!session.connectedAt) {
        session.connectedAt = Date.now();
      }
      this.emitSessionStatus(session, 'connected', {
        connectedAt: new Date(session.connectedAt).toISOString(),
      });
    };

    const onAudio = (pcm: Float32Array) => {
      if (this.activeSession !== session || !pcm || pcm.length === 0) return;
      // Copy out of WASM SharedArrayBuffer immediately before next 16ms tick overwrites it.
      const copy = new Float32Array(pcm.length);
      copy.set(pcm);
      this.events.emit('calling.audio.in', {
        ownerSocketId: session.ownerSocketId,
        callId: session.callId,
        audio: Buffer.from(copy.buffer),
      });
    };

    const onEnded = (reason: string) => {
      if (this.activeSession !== session) return;
      this.logger.log(
        `WhatsApp call ended [callId=${session.callId} reason=${reason}]`,
      );
      this.terminateFromCallEvent(session, reason);
    };

    const onError = (err: Error) => {
      if (this.activeSession !== session) return;
      this.logger.error(
        `WhatsApp call error [callId=${session.callId}]: ${err.message}`,
      );
      this.terminateSession(
        session,
        'failed',
        'voip_error',
        this.mapCallErrorMessage(err.message),
      );
    };

    activeCall.on('state', onState);
    activeCall.on('ringing', onRinging);
    activeCall.on('connected', onConnected);
    activeCall.on('audio', onAudio);
    activeCall.on('ended', onEnded);
    activeCall.on('error', onError);

    session.cleanupCallListeners = () => {
      activeCall.off('state', onState);
      activeCall.off('ringing', onRinging);
      activeCall.off('connected', onConnected);
      activeCall.off('audio', onAudio);
      activeCall.off('ended', onEnded);
      activeCall.off('error', onError);
    };
  }

  private terminateFromCallEvent(
    session: ActiveCallSession,
    reason: string,
  ): void {
    const effectiveReason =
      reason === 'hangup' && session.endReasonOverride
        ? session.endReasonOverride
        : reason;
    if (effectiveReason === 'disconnect' || effectiveReason === 'error') {
      this.terminateSession(
        session,
        'failed',
        effectiveReason,
        effectiveReason === 'disconnect'
          ? 'WhatsApp connection was disconnected.'
          : 'Call terminated due to a VoIP error.',
        false,
      );
      return;
    }

    const errorHint =
      effectiveReason === 'rejected'
        ? 'Call was declined by recipient.'
        : effectiveReason === 'busy'
          ? 'Recipient is busy on another call.'
          : effectiveReason === 'timeout'
            ? 'No answer from recipient.'
            : undefined;
    this.terminateSession(session, 'ended', effectiveReason, errorHint, false);
  }

  private terminateSession(
    session: ActiveCallSession,
    terminalState: 'ended' | 'failed',
    reason: string,
    error?: string,
    callEngineEnd = true,
  ): void {
    if (session.state === 'ended' || session.state === 'failed') {
      return;
    }
    session.state = terminalState;
    const activeCall = session.activeCall;
    this.cleanupSessionResources(session);
    if (this.activeSession === session) {
      this.activeSession = null;
    }

    if (activeCall) {
      try {
        activeCall.flushAudio();
        if (callEngineEnd) {
          activeCall.end();
        }
      } catch {
        // Ignore cleanup end errors.
      }
    }

    this.emitStatusToSocket(session.ownerSocketId, {
      callId: session.callId.startsWith('pending-')
        ? undefined
        : session.callId,
      state: terminalState,
      reason,
      ...(error ? { error } : {}),
    });
  }

  private cleanupSessionResources(session: ActiveCallSession): void {
    if (session.ringTimeoutTimer) {
      clearTimeout(session.ringTimeoutTimer);
      session.ringTimeoutTimer = null;
    }
    session.cleanupCallListeners?.();
    session.cleanupCallListeners = undefined;
  }

  private emitSessionStatus(
    session: ActiveCallSession,
    state: CallLifecycleState,
    extra: Partial<CallStatusPayload> = {},
  ): void {
    if (session.state === 'ended' || session.state === 'failed') {
      return;
    }
    session.state = state;
    this.emitStatusToSocket(session.ownerSocketId, {
      callId: session.callId.startsWith('pending-')
        ? undefined
        : session.callId,
      state,
      muted: session.muted,
      ...(session.connectedAt
        ? { connectedAt: new Date(session.connectedAt).toISOString() }
        : {}),
      ...extra,
    });
  }

  private emitStatusToSocket(
    ownerSocketId: string,
    payload: Omit<CallStatusPayload, 'timestamp'>,
  ): void {
    this.events.emit('calling.status', {
      ownerSocketId,
      status: {
        ...payload,
        timestamp: new Date().toISOString(),
      },
    });
  }

  private parseBinaryPcmPacket(rawPayload: unknown): Float32Array | null {
    let bytes: Uint8Array;
    if (Buffer.isBuffer(rawPayload)) {
      bytes = rawPayload;
    } else if (rawPayload instanceof ArrayBuffer) {
      bytes = new Uint8Array(rawPayload);
    } else if (ArrayBuffer.isView(rawPayload)) {
      bytes = new Uint8Array(
        rawPayload.buffer,
        rawPayload.byteOffset,
        rawPayload.byteLength,
      );
    } else {
      return null;
    }

    if (
      bytes.byteLength === 0 ||
      bytes.byteLength > MAX_AUDIO_CHUNK_BYTES ||
      bytes.byteLength % 4 !== 0
    ) {
      return null;
    }

    // Copy into a 4-byte-aligned ArrayBuffer so Buffer pool offsets never cause RangeError.
    const alignedBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(alignedBuffer).set(bytes);
    const samples = new Float32Array(alignedBuffer);

    for (let i = 0; i < samples.length; i++) {
      const val = samples[i];
      if (!Number.isFinite(val)) {
        samples[i] = 0;
      } else if (val > 1) {
        samples[i] = 1;
      } else if (val < -1) {
        samples[i] = -1;
      }
    }

    return samples;
  }

  private mapCallErrorMessage(rawMessage: string): string {
    const lower = rawMessage.toLowerCase();
    if (lower.includes('not connected') || lower.includes('disconnected')) {
      return 'WhatsApp is currently disconnected. Please try again shortly.';
    }
    if (lower.includes('already active')) {
      return 'Another call is currently in progress.';
    }
    if (lower.includes('could not resolve lid')) {
      return 'Recipient WhatsApp account could not be reached.';
    }
    if (lower.includes('wasm') || lower.includes('voip')) {
      return 'Voice calling engine could not be initialized.';
    }
    return rawMessage || 'Unable to complete the WhatsApp call.';
  }
}
