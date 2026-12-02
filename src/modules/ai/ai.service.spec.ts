import { ConfigService } from '@nestjs/config';
import { AiContextService } from './ai-context.service';
import { AiGenerationError, AiService, GenAiClientLike } from './ai.service';

describe('AiService', () => {
  const createConfig = (overrides: Record<string, unknown> = {}) =>
    ({
      get: (key: string) => {
        const defaults: Record<string, unknown> = {
          'ai.geminiApiKey': 'test-key',
          'ai.geminiModel': 'gemini-3.5-flash-lite',
          'ai.geminiFallbackModel': 'gemini-3.8-flash',
          'ai.timeoutMs': 2000,
          'ai.maxOutputTokens': 500,
          'ai.historyLimit': 4,
          'ai.maxRetries': 1,
          'ai.systemPromptExtra': '',
        };
        return key in overrides ? overrides[key] : defaults[key];
      },
    }) as unknown as ConfigService;

  it('bounds conversation history and merges consecutive same-role turns cleanly', () => {
    const config = createConfig({ 'ai.historyLimit': 3 });
    const service = new AiService(config, new AiContextService(config));

    const contents = service.buildContents(
      [
        { sender: 'bot', message: 'Orphan leading model turn' },
        { sender: 'visitor', message: 'Old message 1' },
        { sender: 'visitor', message: 'Old message 2' },
        { sender: 'bot', message: 'Reply 2' },
        { sender: 'visitor', message: 'Follow-up before retry' },
      ],
      'Current message',
      3,
    );

    // Slice last 3 history items: [Old message 2 (user), Reply 2 (model), Follow-up (user)]
    // Plus Current message (user) -> consecutive user turns merge into one trailing user turn.
    expect(contents).toEqual([
      { role: 'user', parts: [{ text: 'Old message 2' }] },
      { role: 'model', parts: [{ text: 'Reply 2' }] },
      {
        role: 'user',
        parts: [{ text: 'Follow-up before retry\n\nCurrent message' }],
      },
    ]);
  });

  it('retries transient 503 error and falls back to secondary model if primary stays 503', async () => {
    const config = createConfig({ 'ai.maxRetries': 1 });
    const service = new AiService(config, new AiContextService(config));

    const calledModels: string[] = [];
    const mockClient: GenAiClientLike = {
      models: {
        generateContent: jest.fn().mockImplementation(async ({ model }) => {
          calledModels.push(model);
          if (model === 'gemini-3.5-flash-lite') {
            const err = new Error('High demand') as Error & { status: number };
            err.status = 503;
            throw err;
          }
          return { text: 'Fallback model answer' };
        }),
      },
    };
    service.setClientForTesting(mockClient);

    const reply = await service.generateReply({
      channel: 'portfolio',
      conversationId: 'conv-1',
      currentMessage: 'Tell me about your projects',
      history: [],
    });

    expect(reply).toBe('Fallback model answer');
    expect(calledModels).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
    ]);
  });

  it('does not retry non-retryable 400 errors', async () => {
    const config = createConfig({ 'ai.maxRetries': 2 });
    const service = new AiService(config, new AiContextService(config));

    const generateContent = jest.fn().mockImplementation(async () => {
      const err = new Error('Bad request') as Error & { status: number };
      err.status = 400;
      throw err;
    });
    service.setClientForTesting({ models: { generateContent } });

    await expect(
      service.generateReply({
        channel: 'whatsapp',
        conversationId: 'conv-2',
        currentMessage: 'Hi',
        history: [],
      }),
    ).rejects.toThrow(AiGenerationError);

    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('rejects empty Gemini responses safely without crashing', async () => {
    const config = createConfig();
    const service = new AiService(config, new AiContextService(config));

    service.setClientForTesting({
      models: {
        generateContent: jest.fn().mockResolvedValue({
          text: '   ',
          candidates: [{ finishReason: 'SAFETY' }],
        }),
      },
    });

    await expect(
      service.generateReply({
        channel: 'portfolio',
        conversationId: 'conv-3',
        currentMessage: 'Hello',
        history: [],
      }),
    ).rejects.toMatchObject({
      code: 'EMPTY_RESPONSE',
      retryable: false,
    });
  });

  it('fails cleanly when GEMINI_API_KEY is missing', async () => {
    const config = createConfig({ 'ai.geminiApiKey': '' });
    const service = new AiService(config, new AiContextService(config));

    await expect(
      service.generateReply({
        channel: 'portfolio',
        conversationId: 'conv-4',
        currentMessage: 'Hello',
        history: [],
      }),
    ).rejects.toMatchObject({
      code: 'MISSING_API_KEY',
      retryable: false,
    });
  });
});
