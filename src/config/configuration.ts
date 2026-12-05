/**
 * Typed configuration factory for @nestjs/config.
 * All environment variables are validated and typed here so the rest of
 * the application can rely on strong types instead of process.env strings.
 */
function parseIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseFloatEnv(value: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return value.trim().toLowerCase() === 'true';
}

function parseCsvEnv(value: string | undefined, fallback: string[]): string[] {
  if (!value || !value.trim()) return fallback;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

const DEFAULT_CORS_ORIGINS = [
  'http://localhost:3001',
  'http://localhost:3000',
  'https://naveenlakmal.me',
  'https://www.naveenlakmal.me',
];

export default () => {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const isProd = nodeEnv === 'production';

  const sameSiteRaw = (
    process.env.PORTFOLIO_COOKIE_SAMESITE?.trim() || (isProd ? 'none' : 'lax')
  ).toLowerCase();
  const cookieSameSite: 'lax' | 'strict' | 'none' =
    sameSiteRaw === 'none' || sameSiteRaw === 'strict' ? sameSiteRaw : 'lax';

  const cookieSecure = parseBoolEnv(
    process.env.PORTFOLIO_COOKIE_SECURE,
    isProd || cookieSameSite === 'none',
  );
  const cookiePartitioned = parseBoolEnv(
    process.env.PORTFOLIO_COOKIE_PARTITIONED,
    cookieSameSite === 'none',
  );

  const corsOrigins = parseCsvEnv(
    process.env.CORS_ORIGINS,
    DEFAULT_CORS_ORIGINS,
  );
  const frontendUrl = process.env.FRONTEND_URL?.trim();
  if (frontendUrl && !corsOrigins.includes(frontendUrl)) {
    corsOrigins.push(frontendUrl);
  }

  return {
    port: parseIntEnv(process.env.PORT, 3000),
    nodeEnv,

    /** Static API key — used by existing admin/client endpoints */
    apiKey: process.env.API_KEY ?? '',

    database: {
      url: process.env.DATABASE_URL ?? 'file:./dev.db',
    },

    whatsapp: {
      /**
       * Directory where Baileys stores multi-file auth state (credentials,
       * keys, etc.). Configurable via BAILEYS_AUTH_DIR or AUTH_STATE_DIR.
       */
      authStateDir:
        process.env.BAILEYS_AUTH_DIR ??
        process.env.AUTH_STATE_DIR ??
        './auth_state',
      aiAutoReply: parseBoolEnv(process.env.WHATSAPP_AI_AUTO_REPLY, false),
      aiTypingIndicator: parseBoolEnv(
        process.env.WHATSAPP_AI_TYPING_INDICATOR,
        true,
      ),
      aiAutoRead: parseBoolEnv(process.env.WHATSAPP_AI_AUTO_READ, true),
      aiMaxMessageAgeSeconds: parseIntEnv(
        process.env.WHATSAPP_AI_MAX_MESSAGE_AGE_SECONDS,
        300,
      ),
      selfChatSync: parseBoolEnv(process.env.WHATSAPP_SELF_CHAT_SYNC, true),
      selfChatAiReply: parseBoolEnv(
        process.env.WHATSAPP_SELF_CHAT_AI_REPLY,
        true,
      ),
      selfJid: process.env.WHATSAPP_SELF_JID?.trim() || '',
    },

    media: {
      /** Local directory for downloaded incoming media files */
      uploadDir: process.env.MEDIA_UPLOAD_DIR ?? './uploads',
      /**
       * When true, view-once media messages are downloaded and stored
       * permanently, bypassing WhatsApp's ephemeral single-view mechanism.
       */
      saveViewOnceMedia: parseBoolEnv(process.env.SAVE_VIEW_ONCE_MEDIA, true),
    },

    ai: {
      geminiApiKey: process.env.GEMINI_API_KEY ?? '',
      geminiModel: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
      geminiFallbackModel: process.env.GEMINI_FALLBACK_MODEL?.trim() || '',
      timeoutMs: parseIntEnv(process.env.GEMINI_TIMEOUT_MS, 25_000),
      maxOutputTokens: parseIntEnv(process.env.GEMINI_MAX_OUTPUT_TOKENS, 800),
      historyLimit: parseIntEnv(process.env.GEMINI_HISTORY_LIMIT, 20),
      maxRetries: Math.min(
        2,
        Math.max(
          0,
          Number.parseInt(process.env.GEMINI_MAX_RETRIES ?? '1', 10) || 0,
        ),
      ),
      systemPromptExtra: process.env.AI_SYSTEM_PROMPT_EXTRA ?? '',
    },

    cors: {
      origins: corsOrigins,
      allowVercelPreviews: parseBoolEnv(
        process.env.CORS_ALLOW_VERCEL_PREVIEWS,
        false,
      ),
    },

    portfolioChat: {
      sessionCookieName:
        process.env.PORTFOLIO_SESSION_COOKIE_NAME?.trim() ||
        'portfolio_chat_session',
      sessionTtlHours: parseIntEnv(
        process.env.PORTFOLIO_SESSION_TTL_HOURS,
        168,
      ),
      cookieSameSite,
      cookieSecure,
      cookiePartitioned,
      cookieDomain: process.env.PORTFOLIO_COOKIE_DOMAIN?.trim() || undefined,
      maxMessageLength: parseIntEnv(
        process.env.PORTFOLIO_CHAT_MAX_MESSAGE_LENGTH,
        2000,
      ),
      rateLimitWindowMs: parseIntEnv(
        process.env.PORTFOLIO_CHAT_RATE_LIMIT_WINDOW_MS,
        60_000,
      ),
      rateLimitMaxMessages: parseIntEnv(
        process.env.PORTFOLIO_CHAT_RATE_LIMIT_MAX_MESSAGES,
        20,
      ),
      sessionRateLimitMax: parseIntEnv(
        process.env.PORTFOLIO_CHAT_SESSION_RATE_LIMIT_MAX,
        30,
      ),
    },

    calling: {
      enabled: parseBoolEnv(process.env.WHATSAPP_CALLING_ENABLED, true),
      maxDurationMs: parseIntEnv(
        process.env.CALL_MAX_DURATION_MS,
        15 * 60 * 1000,
      ),
      ringTimeoutMs: parseIntEnv(process.env.CALL_RING_TIMEOUT_MS, 45 * 1000),
      feederBufferSeconds: parseFloatEnv(
        process.env.CALL_FEEDER_BUFFER_SECONDS,
        0.6,
      ),
    },
  };
};
