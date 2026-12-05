import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import makeWASocket, {
  ConnectionState,
  DisconnectReason,
  WAMessage,
  WASocket,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  jidNormalizedUser,
  proto,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import { BaileysAuthStore } from './baileys-auth.store';
import type { WhatsAppClient } from 'whatsapp-call-bridge';

// String enums matching the values stored in the DB (see schema.prisma comments)
const MessageType = {
  TEXT: 'TEXT',
  IMAGE: 'IMAGE',
  VIDEO: 'VIDEO',
  AUDIO: 'AUDIO',
  DOCUMENT: 'DOCUMENT',
  STICKER: 'STICKER',
  LOCATION: 'LOCATION',
  CONTACT: 'CONTACT',
  UNKNOWN: 'UNKNOWN',
} as const;
type MessageType = (typeof MessageType)[keyof typeof MessageType];

const MessageStatus = {
  PENDING: 'PENDING',
  SENT: 'SENT',
  DELIVERED: 'DELIVERED',
  READ: 'READ',
  FAILED: 'FAILED',
} as const;
type MessageStatus = (typeof MessageStatus)[keyof typeof MessageStatus];

// Name source priority constants — controls which source may overwrite which.
// Priority order (highest → lowest): phone_contact (4) > group_subject (3) > whatsapp_pushname (2) > jid_fallback (1)
export const NameSource = {
  PHONE_CONTACT: 'phone_contact',
  GROUP_SUBJECT: 'group_subject',
  WHATSAPP_PUSHNAME: 'whatsapp_pushname',
  JID_FALLBACK: 'jid_fallback',
  // Backwards-compatible aliases
  CONTACT: 'phone_contact',
  PUSH_NAME: 'whatsapp_pushname',
} as const;
export type NameSource = (typeof NameSource)[keyof typeof NameSource];

// Numeric priority map — higher wins.
export const NAME_SOURCE_PRIORITY: Record<string, number> = {
  [NameSource.PHONE_CONTACT]: 4,
  [NameSource.GROUP_SUBJECT]: 3,
  [NameSource.WHATSAPP_PUSHNAME]: 2,
  [NameSource.JID_FALLBACK]: 1,
  // Legacy aliases
  contact: 4,
  pushName: 2,
};

// ---------------------------------------------------------------------------
// Connection status type — shared with the rest of the application
// ---------------------------------------------------------------------------
export type ConnectionStatus = 'connecting' | 'open' | 'close' | 'qr';

export interface ConnectionInfo {
  status: ConnectionStatus;
  /** Base64-encoded QR code PNG (only present when status === 'qr') */
  qr?: string;
  /** ISO timestamp of the last status change */
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// WhatsAppService
// ---------------------------------------------------------------------------
/**
 * WhatsAppService
 *
 * Core integration with the Baileys multi-device library.
 * Manages the WebSocket connection to WhatsApp, handles lifecycle events,
 * persists messages to the database, and exposes methods for sending messages.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * PRESENCE POLICY — CRITICAL
 * ─────────────────────────────────────────────────────────────────────────────
 * This service is intentionally designed to NEVER trigger WhatsApp presence
 * updates ("last seen", "online", "composing", "recording").
 *
 * Functions that are deliberately NOT called:
 *   - sock.sendPresenceUpdate()  ← NEVER called anywhere in this file
 *   - sock.presenceSubscribe()   ← NEVER called anywhere in this file
 *
 * The socket is initialized with:
 *   - markOnlineOnConnect: false  ← prevents auto "online" on connection
 *
 * Read receipts are also NOT sent automatically. The markChatAsRead()
 * method exists as an explicit, opt-in action only.
 *
 * Do NOT add calls to sendPresenceUpdate() or presenceSubscribe() in the
 * future without a full understanding of the privacy implications.
 * ─────────────────────────────────────────────────────────────────────────────
 */
@Injectable()
export class WhatsAppService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsAppService.name);

  private sock: WASocket | null = null;
  private authStore: BaileysAuthStore;
  private connectionInfo: ConnectionInfo = {
    status: 'close',
    updatedAt: new Date().toISOString(),
  };

  /** Exponential backoff state for auto-reconnect */
  private reconnectAttempts = 0;
  private readonly MAX_RECONNECT_DELAY_MS = 60_000; // 1 minute cap
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** Background interval timer to periodically re-assert unavailable presence */
  private unavailablePresenceTimer: ReturnType<typeof setInterval> | null =
    null;

  /** Whether the service is shutting down (prevents reconnect loops) */
  private isShuttingDown = false;

  /** Guards against concurrent connect() calls */
  private isConnecting = false;

  /** Tracks message IDs sent by our backend to prevent self-chat echo loops */
  private readonly backendSentMessageIds = new Set<string>();
  private readonly backendSentOverrides = new Map<
    string,
    { fromMe?: boolean; senderJid?: string }
  >();
  private readonly MAX_TRACKED_SENT_IDS = 5000;

  private readonly authStateDir: string;
  private readonly mediaUploadDir: string;
  private readonly saveViewOnceMedia: boolean;
  private callingClient: WhatsAppClient | null = null;
  private callingClientInitPromise: Promise<WhatsAppClient | null> | null =
    null;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
  ) {
    this.authStateDir =
      this.config.get<string>('whatsapp.authStateDir') ?? './auth_state';
    this.mediaUploadDir =
      this.config.get<string>('media.uploadDir') ?? './uploads';
    this.saveViewOnceMedia =
      this.config.get<boolean>('media.saveViewOnceMedia') ?? true;
    this.authStore = new BaileysAuthStore(this.authStateDir);
    this.ensureMediaDir();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ─────────────────────────────────────────────────────────────────────────

  async onModuleInit(): Promise<void> {
    await this.connect();
  }

  async onModuleDestroy(): Promise<void> {
    this.isShuttingDown = true;
    this.stopUnavailablePresenceInterval();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.events.emit('whatsapp.socket.close');
    try {
      this.callingClient?.disconnect();
    } catch {
      // Ignore calling client teardown errors on shutdown.
    }
    this.callingClient = null;
    this.sock?.end(undefined);
    this.logger.log('WhatsApp socket closed.');
  }

  /**
   * Gracefully reconnects the Baileys WebSocket without clearing auth state.
   * This causes Baileys to replay recent messages through persistMessage,
   * so any messages previously stored as UNKNOWN can be upgraded to their
   * correct type (e.g. IMAGE for view-once) if the fix is now in place.
   */
  async reconnect(): Promise<void> {
    this.logger.log('Manual reconnect requested — cycling Baileys socket...');
    // Gracefully end the current socket; the connection-state handler will
    // call scheduleReconnect() which calls connect() again automatically.
    if (this.sock) {
      this.sock.end(new Error('manual-reconnect'));
    } else {
      await this.connect();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Connection
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Initializes the Baileys WebSocket connection to WhatsApp.
   * Registers all event listeners and handles credential persistence.
   */
  async connect(): Promise<void> {
    if (this.isConnecting || this.isShuttingDown) {
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.isConnecting = true;
    try {
      const hasExistingSession = this.authStore.hasCredentials();
      this.logger.log(
        hasExistingSession
          ? 'Existing WhatsApp session found — restoring connection...'
          : 'No existing WhatsApp session — connecting to generate QR code...',
      );

      const { state, saveCreds } = await this.authStore.getAuthState();
      const {
        version: liveVersion,
        isLatest,
        error,
      } = await fetchLatestWaWebVersion();
      let version = liveVersion;
      if (!isLatest) {
        this.logger.warn(
          `Failed to fetch live WhatsApp Web version (${(error as Error)?.message ?? 'unknown error'}); falling back to fetchLatestBaileysVersion().`,
        );
        ({ version } = await fetchLatestBaileysVersion());
      }

      this.logger.log(
        `Connecting with WhatsApp Web version: ${version.join('.')}`,
      );

      this.sock = makeWASocket({
        version,
        auth: state,

        // ── PRESENCE POLICY ──────────────────────────────────────────────────
        // markOnlineOnConnect: false — prevents Baileys from calling
        // sendPresenceUpdate('available') immediately on connection open.
        // ─────────────────────────────────────────────────────────────────────
        markOnlineOnConnect: false,

        // Disable link preview generation (not needed, reduces bandwidth)
        generateHighQualityLinkPreview: false,

        // Suppress verbose Baileys internal logs in production
        logger: this.createBaileysLogger(),

        // Do not print QR to terminal — we serve it via the REST API instead
        printQRInTerminal: false,
      });

      // ── Credential persistence ───────────────────────────────────────────
      this.sock.ev.on('creds.update', saveCreds);

      // ── Connection lifecycle ─────────────────────────────────────────────
      this.sock.ev.on('connection.update', (update) => {
        void this.handleConnectionUpdate(update);
      });

      // ── Incoming & outgoing messages ─────────────────────────────────────
      this.sock.ev.on('messages.upsert', (upsert) => {
        void this.handleMessagesUpsert(upsert);
      });

      // ── Message status updates (delivered, read receipts from others) ────
      this.sock.ev.on('messages.update', (updates) => {
        void this.handleMessageStatusUpdates(updates);
      });

      // ── Chat metadata (names, unread counts, etc.) ───────────────────────
      this.sock.ev.on('chats.upsert', (chats) => {
        void this.handleChatsUpsert(chats);
      });

      this.sock.ev.on('chats.update', (updates) => {
        void this.handleChatsUpdate(updates);
      });

      // ── BUG 1: Contact name resolution ───────────────────────────────────
      // Listen for contact sync events from Baileys. These carry the user's
      // own saved address-book names — the highest-trust name source.
      this.sock.ev.on('contacts.upsert', (contacts) => {
        void this.handleContactsUpsert(contacts);
      });

      this.sock.ev.on('contacts.update', (updates) => {
        void this.handleContactsUpdate(updates);
      });

      // ── Initial History Sync ──────────────────────────────────────────────
      // When companion session connects/syncs, Baileys emits messaging-history.set
      // containing contacts, chats, and recent messages.
      (this.sock.ev as any).on(
        'messaging-history.set',
        ({ contacts, chats }: any) => {
          if (contacts && Array.isArray(contacts) && contacts.length > 0) {
            this.logger.log(
              `Received messaging-history.set with ${contacts.length} contacts.`,
            );
            void this.handleContactsUpsert(contacts);
          }
          if (chats && Array.isArray(chats) && chats.length > 0) {
            void this.handleChatsUpsert(chats);
          }
        },
      );

      // ── BUG 1: Group name resolution ─────────────────────────────────────
      // Group subjects (names) come from these events and are stored in the
      // Contact table under nameSource='group_subject'.
      this.sock.ev.on('groups.upsert', (groups) => {
        void this.handleGroupsUpsert(groups);
      });

      this.sock.ev.on('groups.update', (updates) => {
        void this.handleGroupsUpdate(updates);
      });
    } finally {
      this.isConnecting = false;
    }
  }

  /**
   * Handles WhatsApp connection state changes.
   */
  private async handleConnectionUpdate(
    update: Partial<ConnectionState>,
  ): Promise<void> {
    const { connection, lastDisconnect, qr } = update;

    // QR code is available — user needs to scan with phone
    if (qr) {
      this.logger.log('QR code generated — scan with WhatsApp on your phone.');
      const qrBase64 = await this.qrToBase64(qr);
      this.setConnectionInfo({ status: 'qr', qr: qrBase64 });
    }

    if (connection === 'connecting') {
      this.logger.log('Connecting to WhatsApp...');
      this.setConnectionInfo({ status: 'connecting' });
    }

    if (connection === 'open') {
      this.logger.log('✅ WhatsApp connection established.');
      this.reconnectAttempts = 0; // reset backoff on successful connect
      this.setConnectionInfo({ status: 'open' });

      // ── PRESENCE FIX: Tell WhatsApp servers this session is UNAVAILABLE ──
      // By default, WhatsApp server treats an open companion socket as active
      // ("Online"). We must explicitly send <presence type="unavailable"/> so
      // WhatsApp knows this session is in background mode. Your status will
      // ONLY show "Online" when you actively open WhatsApp on your phone.
      this.startUnavailablePresenceInterval();
      void this.initializeCallingClient();
    }

    if (connection === 'close') {
      this.stopUnavailablePresenceInterval();
      this.events.emit('whatsapp.socket.close');
      try {
        this.callingClient?.detachSocket();
      } catch {
        // Ignore VoIP socket detach errors on close.
      }

      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const reason =
        DisconnectReason[
          statusCode as unknown as keyof typeof DisconnectReason
        ] ?? 'Unknown';

      this.logger.warn(
        `Connection closed. Status: ${statusCode}, Reason: ${reason}`,
      );
      this.setConnectionInfo({ status: 'close' });

      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;

      if (isLoggedOut) {
        this.logger.warn(
          'Logged out from WhatsApp. Auth state cleared. Restarting connection to generate a new QR code...',
        );
        this.authStore.clearAuthState();
        this.reconnectAttempts = 0;
        if (!this.isShuttingDown) {
          // Restart connection after 1.5s so Baileys generates a fresh QR code
          this.reconnectTimer = setTimeout(() => {
            void this.connect();
          }, 1500);
        }
      } else if (isRestartRequired && !this.isShuttingDown) {
        this.logger.log(
          'WhatsApp requested a socket restart (e.g. after QR pairing) — reconnecting...',
        );
        this.reconnectAttempts = 0;
        this.reconnectTimer = setTimeout(() => {
          void this.connect();
        }, 500);
      } else if (!this.isShuttingDown) {
        // Any other disconnect reason — auto-reconnect with exponential backoff
        this.scheduleReconnect();
      }
    }
  }

  /**
   * Schedules an auto-reconnect attempt with exponential backoff.
   */
  private scheduleReconnect(): void {
    this.reconnectAttempts++;
    const delay = Math.min(
      1000 * 2 ** this.reconnectAttempts,
      this.MAX_RECONNECT_DELAY_MS,
    );
    this.logger.log(
      `Scheduling reconnect attempt #${this.reconnectAttempts} in ${delay / 1000}s...`,
    );

    this.reconnectTimer = setTimeout(async () => {
      this.logger.log(`Reconnect attempt #${this.reconnectAttempts}`);
      await this.connect();
    }, delay);
  }

  /**
   * Explicitly informs WhatsApp servers that this backend companion session is
   * in the background / UNAVAILABLE.
   *
   * WHY THIS IS REQUIRED:
   * By default, when a companion device (WhatsApp Web / Baileys) opens a WebSocket
   * connection, WhatsApp servers assume the companion device is active in the
   * foreground (i.e. "Online") unless the client explicitly sends `<presence type="unavailable"/>`.
   *
   * By sending 'unavailable', WhatsApp marks this companion session as inactive / background,
   * meaning your WhatsApp status will ONLY show "Online" when you actively open WhatsApp
   * on your primary phone.
   */
  private async sendUnavailablePresence(): Promise<void> {
    if (!this.sock) return;
    try {
      const me = (this.sock.authState?.creds as any)?.me;
      const name = me?.name || 'WhatsApp';
      if (typeof (this.sock as any).sendNode === 'function') {
        await (this.sock as any).sendNode({
          tag: 'presence',
          attrs: {
            name: name.replace(/@/g, ''),
            type: 'unavailable',
          },
        });
        this.logger.debug('Presence set to unavailable (background mode).');
      }
    } catch (err) {
      this.logger.warn(
        `Failed to send unavailable presence: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Starts a periodic timer to re-assert 'unavailable' presence every 2 minutes.
   */
  private startUnavailablePresenceInterval(): void {
    this.stopUnavailablePresenceInterval();
    void this.sendUnavailablePresence();
    this.unavailablePresenceTimer = setInterval(
      () => {
        void this.sendUnavailablePresence();
      },
      2 * 60 * 1000,
    );
  }

  /**
   * Stops the periodic unavailable presence timer.
   */
  private stopUnavailablePresenceInterval(): void {
    if (this.unavailablePresenceTimer) {
      clearInterval(this.unavailablePresenceTimer);
      this.unavailablePresenceTimer = null;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Message Handling
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Handles the 'messages.upsert' event fired by Baileys when new messages
   * arrive (incoming) or are sent (outgoing, after server acknowledgement).
   */
  private async handleMessagesUpsert(upsert: {
    messages: WAMessage[];
    type: string;
  }): Promise<void> {
    // Only process 'notify' type — these are actual new messages
    if (upsert.type !== 'notify') return;

    for (const msg of upsert.messages) {
      try {
        await this.persistMessage(msg);
      } catch (err) {
        // Log error without message content for privacy in production
        this.logger.error(
          `Failed to persist message [id=${msg.key.id}]: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Persists a WhatsApp message to the database and emits a WebSocket event.
   *
   * ── BUG 2 FIX: Chat grouping key ─────────────────────────────────────────
   * The CHAT a message belongs to is ALWAYS determined by msg.key.remoteJid.
   * - For group messages: remoteJid is the group JID (ending in @g.us)
   * - For 1:1 messages:  remoteJid is the contact JID (@s.whatsapp.net)
   *
   * msg.key.participant is ONLY used to record WHO sent the message within
   * a group (stored as senderJid). It is NEVER used as the chatId.
   * ─────────────────────────────────────────────────────────────────────────
   */
  private async persistMessage(msg: WAMessage): Promise<void> {
    const jid = msg.key.remoteJid;
    if (!jid) return;

    // Skip broadcast/status/newsletter messages
    if (isJidBroadcast(jid)) return;
    if (jid === 'status@broadcast') return;
    if (isJidNewsletter(jid) || jid.endsWith('@newsletter')) return;

    // ── ISSUE 3: Skip group messages entirely ────────────────────────────────
    // Group JIDs end in @g.us. We only handle 1:1 private chats.
    if (isJidGroup(jid)) return;

    const baileysId = msg.key.id ?? '';
    const rawFromMe = msg.key.fromMe ?? false;
    const sentOverride = baileysId
      ? this.backendSentOverrides.get(baileysId)
      : undefined;
    const isBackendSent = baileysId
      ? this.backendSentMessageIds.has(baileysId)
      : false;
    const fromMe = sentOverride?.fromMe ?? rawFromMe;
    const timestamp = String(
      typeof msg.messageTimestamp === 'number'
        ? msg.messageTimestamp
        : ((msg.messageTimestamp as any)?.toNumber?.() ??
            Math.floor(Date.now() / 1000)),
    );

    // ── BUG 2: senderJid — WHO sent the message (not used as chatId) ──────
    // For group messages: msg.key.participant holds the sender's JID
    // For 1:1 messages:  participant is undefined; sender is remoteJid itself
    const senderJid =
      sentOverride?.senderJid ?? (fromMe ? 'me' : (msg.key.participant ?? jid));

    // Upsert the chat record — always keyed by remoteJid (jid), never by participant
    await this.upsertChat(jid, {
      ...msg,
      key: { ...msg.key, fromMe },
    });

    // ── BUG 1: Capture pushName as a low-priority fallback display name ───
    // pushName is sent by the remote party and is UNTRUSTED — it must never
    // overwrite a name that came from the user's own contact list.
    if (msg.pushName && !fromMe) {
      // For group messages, update the sender's contact entry (not the group)
      const contactJid = msg.key.participant ?? jid;
      await this.upsertContactPushName(contactJid, msg.pushName);
    }

    // Extract message content (also handles view-once and deviceSentMessage unwrapping)
    const {
      messageType,
      body,
      mediaUrl,
      mimetype,
      fileName,
      wasViewOnce,
      quotedStanzaId,
    } = this.extractMessageContent(msg);

    // Download and store media if present.
    // For view-once messages: download immediately without waiting for the
    // app to "open" it through WhatsApp's normal flow. This ensures the media
    // is permanently saved regardless of WhatsApp's ephemeral mechanism.
    let mediaLocalPath: string | undefined;
    const shouldDownloadMedia =
      messageType !== MessageType.TEXT &&
      messageType !== MessageType.UNKNOWN &&
      msg.message;

    if (shouldDownloadMedia) {
      if (!wasViewOnce || this.saveViewOnceMedia) {
        // For view-once, use the unwrapped message object so downloadMediaMessage
        // can locate the correct media keys inside the wrapper.
        mediaLocalPath = await this.downloadAndStoreMedia(
          msg,
          messageType,
          mimetype,
        );
      }
    }

    // Upsert to avoid duplicates on reconnect replays.
    // The update block also re-applies content fields so that messages that
    // were previously stored as UNKNOWN (e.g. before a bug fix) get corrected
    // automatically when Baileys replays them on the next reconnect.
    // We only overwrite messageType if we have a better classification than UNKNOWN.
    const saved = await this.prisma.message.upsert({
      where: { baileysId },
      create: {
        baileysId,
        chatId: jid,
        remoteJid: jid,
        fromMe,
        messageType,
        body: body ?? null,
        mediaUrl: mediaUrl ?? null,
        mediaLocalPath: mediaLocalPath ?? null,
        mimetype: mimetype ?? null,
        fileName: fileName ?? null,
        timestamp,
        status: MessageStatus.SENT,
        senderJid,
        wasViewOnce,
      },
      update: {
        status: MessageStatus.SENT,
        ...(sentOverride
          ? { fromMe, senderJid }
          : !isBackendSent
            ? { senderJid }
            : {}),
        // Upgrade UNKNOWN → correct type when Baileys replays the message
        ...(messageType !== MessageType.UNKNOWN && {
          messageType,
          body: body ?? null,
          mediaUrl: mediaUrl ?? null,
          mimetype: mimetype ?? null,
          fileName: fileName ?? null,
          wasViewOnce,
        }),
        // Always update mediaLocalPath if we just downloaded the media
        ...(mediaLocalPath && { mediaLocalPath }),
      },
    });

    // ── PRESENCE: We do NOT call sendPresenceUpdate() or readMessages() ──
    // Read receipts are never sent automatically. The Flutter app can
    // trigger read receipts via POST /chats/:jid/read if desired.
    // ─────────────────────────────────────────────────────────────────────

    // ── Bug 2 fix: resolve local media path → HTTP URL for socket event ──────
    // The backend stores media at a local path (e.g. /app/uploads/uuid.jpg).
    // Convert it to /media/uuid.jpg so the Flutter app can fetch it via
    // GET /media/:filename without needing server filesystem access.
    const socketMediaUrl: string | null =
      saved.mediaUrl ??
      (saved.mediaLocalPath
        ? `/media/${path.basename(saved.mediaLocalPath)}`
        : null);

    // Emit real-time event to connected clients
    this.events.emit('message.new', {
      id: saved.id,
      baileysId: saved.baileysId,
      chatId: saved.chatId,
      remoteJid: saved.remoteJid,
      fromMe: saved.fromMe,
      messageType: saved.messageType,
      body: saved.body,
      mediaUrl: socketMediaUrl,
      mediaLocalPath: saved.mediaLocalPath,
      mimetype: saved.mimetype,
      fileName: saved.fileName,
      timestamp: saved.timestamp.toString(),
      status: saved.status,
      senderJid: saved.senderJid,
      wasViewOnce: saved.wasViewOnce,
    });

    // Never trigger AI or reply-routing on messages sent by our own backend.
    if (isBackendSent) {
      return;
    }

    // Forward incoming 1:1 text messages to AI / self-chat reply handlers.
    if (
      messageType === MessageType.TEXT &&
      body &&
      body.trim().length > 0 &&
      baileysId
    ) {
      const parsedTs = Number.parseInt(timestamp, 10);
      const timestampSec = Number.isFinite(parsedTs)
        ? parsedTs
        : Math.floor(Date.now() / 1000);

      if (!rawFromMe) {
        this.events.emit('whatsapp.text.received', {
          jid,
          baileysId,
          text: body.trim(),
          timestampSec,
          messageKey: msg.key,
          quotedStanzaId,
        });
      } else if (this.isSelfJid(jid)) {
        this.events.emit('whatsapp.self.text.received', {
          jid,
          canonicalJid: this.getCanonicalSelfJid() ?? jidNormalizedUser(jid),
          baileysId,
          text: body.trim(),
          timestampSec,
          messageKey: msg.key,
          quotedStanzaId,
        });
      }
    }
  }

  /**
   * Handles message status updates (delivered/read receipts from recipients).
   */
  private async handleMessageStatusUpdates(
    updates: proto.IWebMessageInfo[],
  ): Promise<void> {
    for (const update of updates) {
      const baileysId = update.key?.id;
      const statusNum = update.status;
      if (!baileysId || statusNum == null) continue;

      let status: MessageStatus | null = null;
      if (statusNum === proto.WebMessageInfo.Status.DELIVERY_ACK) {
        status = MessageStatus.DELIVERED;
      } else if (statusNum === proto.WebMessageInfo.Status.READ) {
        status = MessageStatus.READ;
      } else if (statusNum === proto.WebMessageInfo.Status.ERROR) {
        status = MessageStatus.FAILED;
      }

      if (!status) continue;

      try {
        await this.prisma.message.updateMany({
          where: { baileysId },
          data: { status },
        });

        this.events.emit('message.status', { baileysId, status });
      } catch {
        this.logger.error(`Failed to update message status [id=${baileysId}]`);
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Chat Sync
  // ─────────────────────────────────────────────────────────────────────────

  private async handleChatsUpsert(chats: any[]): Promise<void> {
    for (const chat of chats) {
      try {
        await this.prisma.chat.upsert({
          where: { id: chat.id },
          create: {
            id: chat.id,
            name: chat.name ?? null,
            unreadCount: chat.unreadCount ?? 0,
          },
          update: {
            name: chat.name ?? undefined,
            unreadCount: chat.unreadCount ?? undefined,
          },
        });
      } catch {
        this.logger.error(`Failed to upsert chat [jid=${chat.id}]`);
      }
    }
  }

  private async handleChatsUpdate(updates: any[]): Promise<void> {
    for (const update of updates) {
      try {
        await this.prisma.chat.update({
          where: { id: update.id },
          data: {
            name: update.name ?? undefined,
            unreadCount: update.unreadCount ?? undefined,
          },
        });
      } catch {
        // Chat may not exist yet — ignore
      }
    }
  }

  private async upsertChat(jid: string, msg: WAMessage): Promise<void> {
    const ts =
      typeof msg.messageTimestamp === 'number'
        ? msg.messageTimestamp
        : ((msg.messageTimestamp as any)?.toNumber?.() ??
          Math.floor(Date.now() / 1000));
    const lastMessageAt = new Date(ts * 1000);

    // ── ISSUE 1: Detect whether this is a brand-new chat ────────────────────
    // We check for an existing row BEFORE the upsert so we can emit a
    // 'chat.upsert' socket event for new chats. This lets Flutter's
    // ChatsNotifier append a newly-seen contact without a pull-to-refresh.
    const existing = await this.prisma.chat.findUnique({ where: { id: jid } });

    await this.prisma.chat.upsert({
      where: { id: jid },
      create: {
        id: jid,
        name: null,
        unreadCount: msg.key.fromMe ? 0 : 1,
        lastMessageAt,
      },
      update: {
        lastMessageAt,
        unreadCount: msg.key.fromMe ? undefined : { increment: 1 },
      },
    });

    // Emit a real-time event so Flutter can add this chat to its list immediately
    if (!existing) {
      this.events.emit('chat.upsert', {
        id: jid,
        jid,
        unreadCount: msg.key.fromMe ? 0 : 1,
        lastMessageAt: lastMessageAt.toISOString(),
      });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // BUG 1: Contact Name Resolution
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Handles 'contacts.upsert' — contact sync from Baileys.
   *
   * Baileys Contact field breakdown:
   *   - contact.name         : Phone's address-book saved name (HIGHEST TRUST, nameSource = 'phone_contact').
   *   - contact.notify       : Contact's self-chosen WhatsApp display name / pushName (nameSource = 'whatsapp_pushname').
   *   - contact.verifiedName : Verified WhatsApp Business name (nameSource = 'whatsapp_pushname').
   *   - contact.imgUrl       : Profile avatar URL.
   *
   * Crucially: contact.notify MUST NOT be treated as a phone-saved name!
   */
  private async handleContactsUpsert(contacts: any[]): Promise<void> {
    for (const contact of contacts) {
      if (!contact.id) continue;
      try {
        // 1. Phone address book name (highest trust)
        const hasPhoneName =
          typeof contact.name === 'string' && contact.name.trim().length > 0;

        if (hasPhoneName) {
          await this.upsertContact(
            contact.id,
            contact.name.trim(),
            NameSource.PHONE_CONTACT,
            contact.imgUrl ?? null,
          );
        } else if (contact.imgUrl) {
          // If only image was provided, update avatar without touching name
          await this.prisma.contact.upsert({
            where: { jid: contact.id },
            create: {
              jid: contact.id,
              imgUrl: contact.imgUrl,
            },
            update: {
              imgUrl: contact.imgUrl,
            },
          });
        }

        // 2. Self-chosen display name (pushName / notify)
        const pushNameValue =
          typeof contact.notify === 'string' && contact.notify.trim().length > 0
            ? contact.notify.trim()
            : typeof contact.verifiedName === 'string' &&
                contact.verifiedName.trim().length > 0
              ? contact.verifiedName.trim()
              : null;

        if (pushNameValue) {
          await this.upsertContactPushName(contact.id, pushNameValue);
        }
      } catch (err) {
        this.logger.error(
          `Failed to upsert contact [jid=${contact.id}]: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Handles 'contacts.update' — partial updates to existing contacts.
   */
  private async handleContactsUpdate(updates: any[]): Promise<void> {
    for (const update of updates) {
      if (!update.id) continue;
      try {
        // Update phone address-book name if explicitly provided
        if (typeof update.name === 'string' && update.name.trim().length > 0) {
          await this.upsertContact(
            update.id,
            update.name.trim(),
            NameSource.PHONE_CONTACT,
            update.imgUrl ?? undefined,
          );
        }

        // Update self-chosen WhatsApp display name (notify)
        if (
          typeof update.notify === 'string' &&
          update.notify.trim().length > 0
        ) {
          await this.upsertContactPushName(update.id, update.notify.trim());
        }

        // Update image URL if provided without a name change
        if (update.imgUrl !== undefined && !update.name) {
          await this.prisma.contact.upsert({
            where: { jid: update.id },
            create: {
              jid: update.id,
              imgUrl: update.imgUrl,
            },
            update: {
              imgUrl: update.imgUrl,
            },
          });
        }
      } catch (err) {
        this.logger.error(
          `Failed to update contact [jid=${update.id}]: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Handles 'groups.upsert' — new group metadata (including the group subject/name).
   * nameSource = 'group_subject' — lower priority than 'phone_contact' but higher than 'whatsapp_pushname'.
   */
  private async handleGroupsUpsert(groups: any[]): Promise<void> {
    for (const group of groups) {
      if (!group.id) continue;
      try {
        const name: string | null = group.subject ?? null;
        await this.upsertContact(group.id, name, NameSource.GROUP_SUBJECT);
      } catch (err) {
        this.logger.error(
          `Failed to upsert group contact [jid=${group.id}]: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Handles 'groups.update' — updates to existing group metadata.
   */
  private async handleGroupsUpdate(updates: any[]): Promise<void> {
    for (const update of updates) {
      if (!update.id) continue;
      try {
        if (update.subject) {
          await this.upsertContact(
            update.id,
            update.subject,
            NameSource.GROUP_SUBJECT,
          );
        }
      } catch (err) {
        this.logger.error(
          `Failed to update group contact [jid=${update.id}]: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Upserts a pushName from an incoming message or pushnames sync into the Contact table.
   *
   * pushName is UNTRUSTED — it is provided by the remote sender and can be spoofed.
   * It is stored in the pushName / notify fields.
   * It will NEVER overwrite the 'name' field or downgrade 'nameSource' if a higher-priority
   * source ('phone_contact' or 'group_subject') is already recorded.
   */
  private async upsertContactPushName(
    jid: string,
    pushName: string,
  ): Promise<void> {
    try {
      const existing = await this.prisma.contact.findUnique({
        where: { jid },
        select: { nameSource: true, name: true },
      });

      const existingPriority = existing?.nameSource
        ? (NAME_SOURCE_PRIORITY[existing.nameSource] ?? 0)
        : 0;
      const pushNamePriority =
        NAME_SOURCE_PRIORITY[NameSource.WHATSAPP_PUSHNAME];

      // If existing contact already has a higher priority name (e.g. phone_contact or group_subject),
      // store pushName in pushName/notify column for reference, but NEVER overwrite the 'name' or 'nameSource' column.
      if (existing && existingPriority > pushNamePriority) {
        await this.prisma.contact.update({
          where: { jid },
          data: {
            pushName,
            notify: pushName,
          },
        });
        return;
      }

      await this.prisma.contact.upsert({
        where: { jid },
        create: {
          jid,
          pushName,
          notify: pushName,
          nameSource: NameSource.WHATSAPP_PUSHNAME,
        },
        update: {
          pushName,
          notify: pushName,
          // Only update nameSource if we are equal or higher priority
          nameSource: NameSource.WHATSAPP_PUSHNAME,
        },
      });
    } catch (err) {
      this.logger.error(
        `Failed to upsert pushName for [jid=${jid}]: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Core contact upsert — respects name source priority.
   * A name from a higher-priority source will never be overwritten by a
   * lower-priority source.
   */
  private async upsertContact(
    jid: string,
    name: string | null,
    source: NameSource,
    imgUrl?: string | null,
  ): Promise<void> {
    const incomingPriority = NAME_SOURCE_PRIORITY[source] ?? 0;

    const existing = await this.prisma.contact.findUnique({
      where: { jid },
      select: { nameSource: true, name: true },
    });

    const existingPriority = existing?.nameSource
      ? (NAME_SOURCE_PRIORITY[existing.nameSource] ?? 0)
      : 0;

    const shouldUpdateName =
      name !== null && incomingPriority >= existingPriority;

    await this.prisma.contact.upsert({
      where: { jid },
      create: {
        jid,
        name: name,
        nameSource: name ? source : null,
        imgUrl: imgUrl ?? null,
      },
      update: {
        ...(shouldUpdateName ? { name, nameSource: source } : {}),
        ...(imgUrl !== undefined ? { imgUrl } : {}),
      },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Message Content Extraction
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Extracts message type, body, and media metadata from a WAMessage.
   *
   * ── VIEW-ONCE HANDLING ────────────────────────────────────────────────────
   * View-once messages are wrapped in one of three container types:
   *   - viewOnceMessage          (original)
   *   - viewOnceMessageV2        (updated protocol)
   *   - viewOnceMessageV2Extension (extended variant)
   *
   * We unwrap the container to get the inner imageMessage or videoMessage,
   * then set wasViewOnce = true so callers know to handle it specially.
   *
   * ⚠️  PRIVACY NOTE: By capturing view-once media, this code bypasses the
   * sender's expectation that the media disappears after one view. This
   * feature should only be used with a full understanding of the privacy
   * implications for whoever sent the media. The SAVE_VIEW_ONCE_MEDIA=false
   * config flag can be used to disable persistent storage of view-once media.
   * ─────────────────────────────────────────────────────────────────────────
   */
  private extractMessageContent(msg: WAMessage): {
    messageType: MessageType;
    body?: string;
    mediaUrl?: string;
    mimetype?: string;
    fileName?: string;
    wasViewOnce: boolean;
    quotedStanzaId?: string;
  } {
    let m = msg.message;
    if (!m) return { messageType: MessageType.UNKNOWN, wasViewOnce: false };

    let wasViewOnce = false;

    // Unwrap container wrappers (deviceSentMessage, ephemeralMessage, view-once, etc.)
    for (let depth = 0; depth < 6 && m; depth++) {
      const current = m as any;
      if (current.deviceSentMessage?.message) {
        m = current.deviceSentMessage.message;
        continue;
      }
      if (current.ephemeralMessage?.message) {
        m = current.ephemeralMessage.message;
        continue;
      }
      if (current.documentWithCaptionMessage?.message) {
        m = current.documentWithCaptionMessage.message;
        continue;
      }
      if (current.editedMessage?.message) {
        m = current.editedMessage.message;
        continue;
      }

      const viewOnceInner =
        current.viewOnceMessage?.message ??
        current.viewOnceMessageV2?.message ??
        current.viewOnceMessageV2Extension?.message ??
        null;

      if (viewOnceInner) {
        wasViewOnce = true;
        m = viewOnceInner;
        this.logger.log(
          `Detected view-once (wrapper) [id=${msg.key.id}] — ${this.saveViewOnceMedia ? 'capturing media' : 'media capture disabled by config'}`,
        );
        continue;
      }

      break;
    }

    // Guard: if the unwrapped inner message is somehow empty, bail out early
    if (!m) return { messageType: MessageType.UNKNOWN, wasViewOnce };
    // ─────────────────────────────────────────────────────────────────────

    const quotedStanzaId =
      m.extendedTextMessage?.contextInfo?.stanzaId ??
      m.imageMessage?.contextInfo?.stanzaId ??
      m.videoMessage?.contextInfo?.stanzaId ??
      m.documentMessage?.contextInfo?.stanzaId ??
      undefined;

    if (m.conversation || m.extendedTextMessage) {
      return {
        messageType: MessageType.TEXT,
        body: m.conversation ?? m.extendedTextMessage?.text ?? undefined,
        wasViewOnce,
        quotedStanzaId,
      };
    }
    if (m.imageMessage) {
      // Newer WhatsApp clients set viewOnce directly on imageMessage (no wrapper)
      if (!wasViewOnce && (m.imageMessage as any).viewOnce) {
        wasViewOnce = true;
        this.logger.log(
          `Detected view-once (direct flag on imageMessage) [id=${msg.key.id}]`,
        );
      }
      return {
        messageType: MessageType.IMAGE,
        body: m.imageMessage.caption ?? undefined,
        mimetype: m.imageMessage.mimetype ?? undefined,
        wasViewOnce,
      };
    }
    if (m.videoMessage) {
      // Also check direct viewOnce flag on videoMessage
      if (!wasViewOnce && (m.videoMessage as any).viewOnce) {
        wasViewOnce = true;
        this.logger.log(
          `Detected view-once video (direct flag) [id=${msg.key.id}]`,
        );
      }
      return {
        messageType: MessageType.VIDEO,
        body: m.videoMessage.caption ?? undefined,
        mimetype: m.videoMessage.mimetype ?? undefined,
        wasViewOnce,
      };
    }
    if (m.audioMessage) {
      return {
        messageType: MessageType.AUDIO,
        mimetype: m.audioMessage.mimetype ?? undefined,
        wasViewOnce,
      };
    }
    if (m.documentMessage) {
      return {
        messageType: MessageType.DOCUMENT,
        body: m.documentMessage.caption ?? undefined,
        mimetype: m.documentMessage.mimetype ?? undefined,
        fileName: m.documentMessage.fileName ?? undefined,
        wasViewOnce,
      };
    }
    if (m.stickerMessage) {
      return {
        messageType: MessageType.STICKER,
        mimetype: m.stickerMessage.mimetype ?? undefined,
        wasViewOnce,
      };
    }
    if (m.locationMessage) {
      return {
        messageType: MessageType.LOCATION,
        body: `${m.locationMessage.degreesLatitude},${m.locationMessage.degreesLongitude}`,
        wasViewOnce,
      };
    }

    // Log the unknown proto fields to help diagnose unhandled message types
    const knownFields = Object.keys(m).filter(
      (k) => (m as any)[k] != null && k !== '$type',
    );
    if (knownFields.length > 0) {
      this.logger.warn(
        `Unknown message type [id=${msg.key.id}], proto fields present: [${knownFields.join(', ')}]`,
      );
    }

    return { messageType: MessageType.UNKNOWN, wasViewOnce };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Media Downloading
  // ─────────────────────────────────────────────────────────────────────────

  private async downloadAndStoreMedia(
    msg: WAMessage,
    type: MessageType,
    mimetype?: string,
  ): Promise<string | undefined> {
    try {
      const buffer = await downloadMediaMessage(
        msg,
        'buffer',
        {},
        {
          logger: this.createBaileysLogger(),
          reuploadRequest: this.sock!.updateMediaMessage.bind(this.sock),
        },
      );

      if (!buffer || !Buffer.isBuffer(buffer)) return undefined;

      const ext = this.mimetypeToExtension(mimetype ?? '', type);
      const filename = `${crypto.randomUUID()}${ext}`;
      const filePath = path.join(this.mediaUploadDir, filename);
      fs.writeFileSync(filePath, buffer);

      // Store media file metadata
      await this.prisma.mediaFile.create({
        data: {
          filename,
          mimetype: mimetype ?? 'application/octet-stream',
          size: buffer.length,
          localPath: filePath,
        },
      });

      return filePath;
    } catch (err) {
      this.logger.error(
        `Failed to download media for message: ${(err as Error).message}`,
      );
      return undefined;
    }
  }

  private mimetypeToExtension(mimetype: string, type: MessageType): string {
    if (mimetype.includes('jpeg') || mimetype.includes('jpg')) return '.jpg';
    if (mimetype.includes('png')) return '.png';
    if (mimetype.includes('webp')) return '.webp';
    if (mimetype.includes('mp4')) return '.mp4';
    if (mimetype.includes('ogg')) return '.ogg';
    if (mimetype.includes('mp3')) return '.mp3';
    if (mimetype.includes('pdf')) return '.pdf';
    const defaults: Record<string, string> = {
      [MessageType.IMAGE]: '.jpg',
      [MessageType.VIDEO]: '.mp4',
      [MessageType.AUDIO]: '.ogg',
      [MessageType.DOCUMENT]: '.bin',
      [MessageType.STICKER]: '.webp',
    };
    return defaults[type] ?? '.bin';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Public API — Sending Messages
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Sends a plain text message.
   *
   * PRESENCE NOTE: sendPresenceUpdate('composing') is intentionally NOT
   * called before or after sending. The typing indicator will NOT appear.
   */
  async sendTextMessage(
    jid: string,
    text: string,
    options?: {
      quoted?: WAMessage;
      persistOverride?: { fromMe?: boolean; senderJid?: string };
    },
  ): Promise<WAMessage | undefined> {
    this.ensureConnected();

    const messageId = generateMessageIDV2(this.sock?.user?.id);
    this.registerBackendSentId(messageId, options?.persistOverride);

    const result = await this.sock!.sendMessage(
      jid,
      { text },
      {
        messageId,
        ...(options?.quoted ? { quoted: options.quoted } : {}),
      },
    );

    if (result) {
      await this.persistMessage(result);
    }
    return result;
  }

  getSelfJidCandidates(): { pnJid: string | null; lidJid: string | null } {
    const me = this.sock?.user ?? this.sock?.authState?.creds?.me;

    const pnJid = me?.id ? jidNormalizedUser(me.id) : null;
    const lidJid = me?.lid ? jidNormalizedUser(me.lid) : null;
    return { pnJid, lidJid };
  }

  getSelfChatTargetJid(): string | null {
    const configured = this.config.get<string>('whatsapp.selfJid')?.trim();
    if (configured) {
      return jidNormalizedUser(configured);
    }
    const { pnJid, lidJid } = this.getSelfJidCandidates();
    return pnJid ?? lidJid;
  }

  getCanonicalSelfJid(): string | null {
    const { pnJid, lidJid } = this.getSelfJidCandidates();
    if (pnJid) return pnJid;
    if (lidJid) return lidJid;
    const configured = this.config.get<string>('whatsapp.selfJid')?.trim();
    return configured ? jidNormalizedUser(configured) : null;
  }

  isSelfJid(jid: string): boolean {
    const normalized = jidNormalizedUser(jid);
    const { pnJid, lidJid } = this.getSelfJidCandidates();
    const configured = this.config.get<string>('whatsapp.selfJid')?.trim();
    const configuredNormalized = configured
      ? jidNormalizedUser(configured)
      : null;

    return (
      (pnJid !== null && normalized === pnJid) ||
      (lidJid !== null && normalized === lidJid) ||
      (configuredNormalized !== null && normalized === configuredNormalized)
    );
  }

  isReadyToSend(): boolean {
    return Boolean(this.sock && this.connectionInfo.status === 'open');
  }

  /**
   * Returns the attached VoIP calling client bound to the active Baileys socket.
   * Reuses the existing authenticated WhatsApp connection without creating a
   * duplicate socket or exposing session credentials.
   */
  async getCallingClient(): Promise<WhatsAppClient> {
    this.ensureConnected();

    if (this.callingClient?.isReady()) {
      return this.callingClient;
    }

    const client = await this.initializeCallingClient();
    if (!client || !client.isReady()) {
      throw new Error(
        'WhatsApp VoIP calling engine is not ready. Please try again shortly.',
      );
    }
    return client;
  }

  private async initializeCallingClient(): Promise<WhatsAppClient | null> {
    const enabled = this.config.get<boolean>('calling.enabled') ?? true;
    if (!enabled || !this.sock || this.connectionInfo.status !== 'open') {
      return null;
    }

    if (this.callingClient?.isReady()) {
      return this.callingClient;
    }

    if (this.callingClientInitPromise) {
      return this.callingClientInitPromise;
    }

    const sockSnapshot = this.sock;
    let initPromise: Promise<WhatsAppClient | null> | null = null;
    initPromise = (async () => {
      try {
        const { WhatsAppClient: BridgeClient } =
          await import('whatsapp-call-bridge');
        if (!this.callingClient) {
          const bufferSeconds =
            this.config.get<number>('calling.feederBufferSeconds') ?? 0.6;
          this.callingClient = new BridgeClient({
            authDir: this.authStateDir,
            feederOptions: { bufferSeconds },
          });
        }
        await this.callingClient.attachSocket(sockSnapshot);
        this.logger.log('📞 WhatsApp VoIP calling engine attached and ready.');
        return this.callingClient;
      } catch (err) {
        this.logger.warn(
          `Failed to initialize WhatsApp VoIP calling engine: ${(err as Error).message}`,
        );
        return null;
      } finally {
        if (this.callingClientInitPromise === initPromise) {
          this.callingClientInitPromise = null;
        }
      }
    })();

    this.callingClientInitPromise = initPromise;
    return initPromise;
  }

  private registerBackendSentId(
    id: string,
    override?: { fromMe?: boolean; senderJid?: string },
  ): void {
    if (!id) return;
    if (this.backendSentMessageIds.size >= this.MAX_TRACKED_SENT_IDS) {
      const oldest = this.backendSentMessageIds.values().next().value;
      if (oldest) {
        this.backendSentMessageIds.delete(oldest);
        this.backendSentOverrides.delete(oldest);
      }
    }
    this.backendSentMessageIds.add(id);
    if (override) {
      this.backendSentOverrides.set(id, override);
    }
  }

  /**
   * Sends an image message with an optional caption.
   *
   * PRESENCE NOTE: sendPresenceUpdate() is intentionally NOT called.
   */
  async sendImageMessage(
    jid: string,
    image: Buffer | { url: string },
    caption?: string,
  ): Promise<WAMessage | undefined> {
    this.ensureConnected();

    // ── PRESENCE: composing update intentionally NOT sent ─────────────────
    // ─────────────────────────────────────────────────────────────────────

    const result = await this.sock!.sendMessage(jid, {
      image: image,
      caption: caption ?? '',
    });

    if (result) {
      await this.persistMessage(result);
    }
    return result;
  }

  /**
   * Sends a generic media message (video, audio, document).
   *
   * PRESENCE NOTE: sendPresenceUpdate() is intentionally NOT called.
   */
  async sendMediaMessage(
    jid: string,
    options: {
      type: 'video' | 'audio' | 'document';
      media: Buffer | { url: string };
      caption?: string;
      mimetype?: string;
      fileName?: string;
    },
  ): Promise<WAMessage | undefined> {
    this.ensureConnected();

    // ── PRESENCE: composing/recording update intentionally NOT sent ────────
    // For audio/voice messages, the standard pattern would call
    // sendPresenceUpdate('recording', jid). We skip this entirely.
    // ─────────────────────────────────────────────────────────────────────

    const payload: any = {
      [options.type]: options.media,
      caption: options.caption,
      mimetype: options.mimetype,
      fileName: options.fileName,
    };

    const result = await this.sock!.sendMessage(jid, payload);
    if (result) {
      await this.persistMessage(result);
    }
    return result;
  }

  /**
   * Marks all messages in a chat as read.
   *
   * ⚠️  IMPORTANT: This sends read receipts to the sender.
   * This method is intentionally NOT called automatically — it is only
   * invoked when the Flutter app explicitly calls POST /chats/:jid/read.
   *
   * PRESENCE NOTE: sendPresenceUpdate('available') is intentionally NOT
   * called before or after this operation.
   */
  async markChatAsRead(jid: string): Promise<void> {
    this.ensureConnected();

    const messages = await this.prisma.message.findMany({
      where: {
        chatId: jid,
        fromMe: false,
        NOT: { status: MessageStatus.READ },
      },
      select: { baileysId: true },
    });

    if (messages.length === 0) return;

    const keys = messages.map((m) => ({
      remoteJid: jid,
      id: m.baileysId,
      fromMe: false,
    }));

    // ── PRESENCE: We do NOT call sendPresenceUpdate('available') here ──────
    // ─────────────────────────────────────────────────────────────────────

    await this.sock!.readMessages(keys);

    // Update local DB
    await this.prisma.message.updateMany({
      where: { chatId: jid, fromMe: false },
      data: { status: MessageStatus.READ },
    });

    await this.prisma.chat.update({
      where: { id: jid },
      data: { unreadCount: 0 },
    });
  }

  /**
   * Sends a typing ('composing') or 'paused' presence indicator for 1:1 replies.
   */
  async sendTypingState(jid: string, isTyping: boolean): Promise<void> {
    if (!this.sock || this.connectionInfo.status !== 'open') return;
    try {
      await this.sock.sendPresenceUpdate(
        isTyping ? 'composing' : 'paused',
        jid,
      );
    } catch (err) {
      this.logger.debug(
        `Failed to update typing state [jid=${jid}]: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Sends a read receipt for a specific incoming message key.
   */
  async markMessageKeyAsRead(key: proto.IMessageKey): Promise<void> {
    if (!this.sock || this.connectionInfo.status !== 'open') return;
    if (!key.id || !key.remoteJid) return;
    try {
      await this.sock.readMessages([key]);
    } catch (err) {
      this.logger.debug(
        `Failed to send read receipt [id=${key.id}]: ${(err as Error).message}`,
      );
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Public API — Status / QR
  // ─────────────────────────────────────────────────────────────────────────

  getConnectionInfo(): ConnectionInfo {
    if (
      this.connectionInfo.status === 'close' &&
      !this.isShuttingDown &&
      !this.isConnecting &&
      !this.reconnectTimer
    ) {
      void this.connect();
    }
    return { ...this.connectionInfo };
  }

  /**
   * Triggers a logout, clears auth state, and schedules a new QR generation.
   */
  async logout(): Promise<void> {
    if (this.sock) {
      await this.sock.logout();
    }
    this.authStore.clearAuthState();
    this.setConnectionInfo({ status: 'close' });
    // Reconnect to generate a fresh QR code
    setTimeout(() => void this.connect(), 1000);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Utilities
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Formats a JID into a human-readable fallback (last resort when no
   * contact name or pushName is available).
   * Examples:
   *   "94789418306@s.whatsapp.net" → "94789418306"
   *   "120363012345678901@g.us"    → "120363012345678901@g.us" (kept as-is)
   */
  static formatJidFallback(jid: string): string {
    if (isJidGroup(jid)) return jid;
    return jid.replace(/@s\.whatsapp\.net$/, '').replace(/@.*$/, '');
  }

  private setConnectionInfo(info: Partial<ConnectionInfo>): void {
    const next: ConnectionInfo = {
      ...this.connectionInfo,
      ...info,
      updatedAt: new Date().toISOString(),
    };
    if (info.status && info.status !== 'qr') {
      delete next.qr;
    }
    this.connectionInfo = next;
    this.events.emit('connection.status', this.connectionInfo);
  }

  private ensureConnected(): void {
    if (!this.sock || this.connectionInfo.status !== 'open') {
      throw new Error('WhatsApp is not connected. Check /connection/status.');
    }
  }

  private ensureMediaDir(): void {
    if (!fs.existsSync(this.mediaUploadDir)) {
      fs.mkdirSync(this.mediaUploadDir, { recursive: true });
    }
  }

  /**
   * Converts a raw Baileys QR string to a base64-encoded PNG.
   * Uses the `qrcode` library (installed as a dependency).
   */
  private async qrToBase64(qrString: string): Promise<string> {
    // Dynamic import to avoid circular dependency issues at startup
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const QRCode = require('qrcode') as typeof import('qrcode');
    return QRCode.toDataURL(qrString);
  }

  /**
   * Creates a minimal logger compatible with Baileys' Pino-based interface.
   * Suppresses debug/trace in production.
   */
  private createBaileysLogger(): any {
    const isDebug = this.config.get<string>('nodeEnv') !== 'production';
    return {
      level: isDebug ? 'warn' : 'silent',
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: (data: any, msg?: string) =>
        this.logger.warn(msg ?? JSON.stringify(data)),
      error: (data: any, msg?: string) =>
        this.logger.error(msg ?? JSON.stringify(data)),
      fatal: (data: any, msg?: string) =>
        this.logger.fatal?.(msg ?? JSON.stringify(data)),
      child: () => this.createBaileysLogger(),
    };
  }
}
