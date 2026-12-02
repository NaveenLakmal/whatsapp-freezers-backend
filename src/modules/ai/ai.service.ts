import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Content, GoogleGenAI } from '@google/genai';
import { AiChannel, AiContextService } from './ai-context.service';

export type ConversationParticipant = 'visitor' | 'user' | 'bot';

export interface AiHistoryMessage {
  sender: ConversationParticipant;
  message: string;
  createdAt?: Date;
}

export interface GenerateReplyInput {
  channel: AiChannel;
  conversationId: string;
  currentMessage: string;
  history: AiHistoryMessage[];
  systemInstruction?: string;
}

export class AiGenerationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'AiGenerationError';
  }
}

export interface GenAiClientLike {
  models: {
    generateContent(params: {
      model: string;
      contents: Content[];
      config?: Record<string, unknown>;
    }): Promise<{
      text?: string;
      candidates?: Array<{ finishReason?: string }>;
    }>;
  };
}

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private client: GenAiClientLike | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly contextService: AiContextService,
  ) {}

  /**
   * Allows replacing the GenAI client in tests without touching production wiring.
   */
  setClientForTesting(client: GenAiClientLike): void {
    this.client = client;
  }

  async generateReply(input: GenerateReplyInput): Promise<string> {
    const trimmedCurrent = input.currentMessage.trim();
    if (!trimmedCurrent) {
      throw new AiGenerationError(
        'EMPTY_INPUT',
        'Cannot generate a reply for an empty message.',
        false,
      );
    }

    const client = this.getOrCreateClient();
    const primaryModel =
      this.config.get<string>('ai.geminiModel') || 'gemini-3.5-flash-lite';
    const fallbackModel =
      this.config.get<string>('ai.geminiFallbackModel')?.trim() || '';
    const timeoutMs = this.config.get<number>('ai.timeoutMs') ?? 25_000;
    const maxOutputTokens =
      this.config.get<number>('ai.maxOutputTokens') ?? 800;
    const historyLimit = this.config.get<number>('ai.historyLimit') ?? 20;
    const maxRetries = this.config.get<number>('ai.maxRetries') ?? 1;

    const systemInstruction =
      input.systemInstruction ??
      this.contextService.buildSystemInstruction(input.channel);

    const contents = this.buildContents(
      input.history,
      trimmedCurrent,
      historyLimit,
    );

    const candidateModels =
      fallbackModel && fallbackModel !== primaryModel
        ? [primaryModel, fallbackModel]
        : [primaryModel];

    let lastError: unknown;
    for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx++) {
      const model = candidateModels[modelIdx];
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const text = await this.invokeModelWithTimeout(client, {
            model,
            contents,
            systemInstruction,
            maxOutputTokens,
            timeoutMs,
          });
          return text;
        } catch (err) {
          lastError = err;
          const retryable = this.isRetryableError(err);
          if (!retryable) {
            break;
          }
          if (attempt < maxRetries) {
            const backoffMs =
              350 * (attempt + 1) + Math.floor(Math.random() * 150);
            this.logger.warn(
              `Transient AI error [channel=${input.channel} conversationId=${input.conversationId} model=${model} attempt=${attempt + 1}]; retrying in ${backoffMs}ms`,
            );
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
          }
        }
      }

      const retryableForFallback = this.isRetryableError(lastError);
      if (!retryableForFallback || modelIdx >= candidateModels.length - 1) {
        break;
      }
      this.logger.warn(
        `Falling back to secondary Gemini model [channel=${input.channel} conversationId=${input.conversationId} fallback=${candidateModels[modelIdx + 1]}]`,
      );
    }

    if (lastError instanceof AiGenerationError) {
      throw lastError;
    }

    const status = this.extractHttpStatus(lastError);
    const errorMessage =
      lastError instanceof Error ? lastError.message : 'Unknown Gemini error';
    this.logger.error(
      `AI generation failed [channel=${input.channel} conversationId=${input.conversationId} status=${status ?? 'unknown'}]: ${errorMessage}`,
    );

    throw new AiGenerationError(
      'AI_UNAVAILABLE',
      'AI assistant is temporarily unable to respond. Please try again shortly.',
      this.isRetryableError(lastError),
    );
  }

  /**
   * Formats bounded conversation history + current message into valid alternating
   * Gemini Content turns without mutating any caller array.
   */
  buildContents(
    history: AiHistoryMessage[],
    currentMessage: string,
    historyLimit: number,
  ): Content[] {
    const boundedHistory = historyLimit > 0 ? history.slice(-historyLimit) : [];

    const rawTurns: Array<{ role: 'user' | 'model'; text: string }> = [];

    for (const item of boundedHistory) {
      const text = item.message?.trim();
      if (!text) continue;
      rawTurns.push({
        role: item.sender === 'bot' ? 'model' : 'user',
        text,
      });
    }

    rawTurns.push({
      role: 'user',
      text: currentMessage,
    });

    // Drop any leading model turn so Gemini always receives a user turn first.
    while (rawTurns.length > 0 && rawTurns[0].role === 'model') {
      rawTurns.shift();
    }

    // Merge consecutive turns of the same role to preserve strict user/model alternation.
    const merged: Content[] = [];
    for (const turn of rawTurns) {
      const previous = merged[merged.length - 1];
      if (previous && previous.role === turn.role && previous.parts?.[0]) {
        const prevPart = previous.parts[0] as { text?: string };
        prevPart.text = `${prevPart.text ?? ''}\n\n${turn.text}`;
      } else {
        merged.push({
          role: turn.role,
          parts: [{ text: turn.text }],
        });
      }
    }

    return merged;
  }

  private getOrCreateClient(): GenAiClientLike {
    if (this.client) return this.client;

    const apiKey = this.config.get<string>('ai.geminiApiKey')?.trim();
    if (!apiKey) {
      throw new AiGenerationError(
        'MISSING_API_KEY',
        'AI service is not configured.',
        false,
      );
    }

    this.client = new GoogleGenAI({ apiKey });
    return this.client;
  }

  private async invokeModelWithTimeout(
    client: GenAiClientLike,
    params: {
      model: string;
      contents: Content[];
      systemInstruction: string;
      maxOutputTokens: number;
      timeoutMs: number;
    },
  ): Promise<string> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new AiGenerationError(
            'AI_TIMEOUT',
            'AI response timed out. Please try again.',
            true,
          ),
        );
      }, params.timeoutMs);
    });

    try {
      const response = await Promise.race([
        client.models.generateContent({
          model: params.model,
          contents: params.contents,
          config: {
            systemInstruction: params.systemInstruction,
            maxOutputTokens: params.maxOutputTokens,
            temperature: 0.5,
            abortSignal: controller.signal,
            httpOptions: {
              timeout: params.timeoutMs,
            },
          },
        }),
        timeoutPromise,
      ]);

      const text = response?.text?.trim();
      if (!text) {
        const finishReason = response?.candidates?.[0]?.finishReason;
        throw new AiGenerationError(
          'EMPTY_RESPONSE',
          finishReason
            ? `Empty AI response (finishReason=${finishReason}).`
            : 'AI returned an empty response.',
          false,
        );
      }

      return text;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private isRetryableError(err: unknown): boolean {
    if (err instanceof AiGenerationError) {
      return err.retryable;
    }

    const status = this.extractHttpStatus(err);
    if (status !== undefined) {
      return status === 429 || status >= 500;
    }

    if (err instanceof Error) {
      if (err.name === 'AbortError') return true;
      const msg = err.message.toLowerCase();
      return (
        msg.includes('timeout') ||
        msg.includes('timed out') ||
        msg.includes('econnreset') ||
        msg.includes('etimedout') ||
        msg.includes('econnrefused') ||
        msg.includes('fetch failed') ||
        msg.includes('network') ||
        msg.includes('rate limit') ||
        msg.includes('temporarily unavailable')
      );
    }

    return false;
  }

  private extractHttpStatus(err: unknown): number | undefined {
    if (!err || typeof err !== 'object') return undefined;
    const maybe = err as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
    };
    for (const candidate of [maybe.status, maybe.statusCode, maybe.code]) {
      if (
        typeof candidate === 'number' &&
        candidate >= 100 &&
        candidate < 600
      ) {
        return candidate;
      }
    }
    return undefined;
  }
}
