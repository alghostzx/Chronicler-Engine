import { RequestCacheControlMode, ThinkingLevel } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { GeminiGatewayImpl, GenerationError } from '../src/ai/gateway.js';

function makeGatewayWithStubAi(aiStub: Record<string, unknown>): GeminiGatewayImpl {
  const gw = new GeminiGatewayImpl('test-key');
  (gw as unknown as { ai: unknown }).ai = aiStub;
  return gw;
}

async function* chunksOf<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

describe('GeminiGatewayImpl', () => {
  it('streamGenerate envia cacheControl OFF quando disableCache=true e omite quando false', async () => {
    const calls: unknown[] = [];
    const gw = makeGatewayWithStubAi({
      models: {
        generateContentStream: vi.fn(async (params: unknown) => {
          calls.push(params);
          return chunksOf([{ text: 'ok', candidates: [{ finishReason: 'STOP' }] }]);
        }),
      },
    });

    const out1: string[] = [];
    for await (const c of gw.streamGenerate({
      model: 'gemini-4-hydrogen',
      systemInstruction: 'Regras.',
      userText: 'Prompt 1',
      disableCache: true,
    })) {
      out1.push(c);
    }
    expect(out1.join('')).toBe('ok');
    expect((calls[0] as { config: { cacheControl?: unknown; thinkingConfig?: unknown } }).config.cacheControl).toEqual({
      mode: RequestCacheControlMode.OFF,
    });
    expect((calls[0] as { config: { thinkingConfig?: unknown } }).config.thinkingConfig).toEqual({
      thinkingLevel: ThinkingLevel.MINIMAL,
    });

    const out2: string[] = [];
    for await (const c of gw.streamGenerate({
      model: 'gemini-4-hydrogen',
      systemInstruction: 'Regras.',
      userText: 'Prompt 2',
      disableCache: false,
      thinkingLevel: 'low',
      responseJsonSchema: { type: 'object' },
    })) {
      out2.push(c);
    }
    expect(out2.join('')).toBe('ok');
    const cfg2 = (calls[1] as { config: Record<string, unknown> }).config;
    expect(cfg2.cacheControl).toBeUndefined();
    expect(cfg2.thinkingConfig).toEqual({ thinkingLevel: ThinkingLevel.LOW });
    expect(cfg2.responseMimeType).toBe('application/json');
    expect(cfg2.responseJsonSchema).toEqual({ type: 'object' });
  });

  it('streamGenerate lança GenerationError quando API retorna blockReason ou finishReason anormal', async () => {
    const gwBlocked = makeGatewayWithStubAi({
      models: {
        generateContentStream: vi.fn(async () =>
          chunksOf([
            {
              promptFeedback: { blockReason: 'SAFETY' },
              get text() {
                throw new Error('blocked');
              },
            },
          ]),
        ),
      },
    });
    await expect(async () => {
      for await (const _ of gwBlocked.streamGenerate({
        model: 'gemini-4-hydrogen',
        systemInstruction: 'r',
        userText: 'u',
      })) {
        // noop
      }
    }).rejects.toThrow(new GenerationError('A solicitação foi bloqueada pela API (SAFETY).'));

    const gwTrunc = makeGatewayWithStubAi({
      models: {
        generateContentStream: vi.fn(async () =>
          chunksOf([{ text: 'cortado', candidates: [{ finishReason: 'MAX_TOKENS' }] }]),
        ),
      },
    });
    await expect(async () => {
      for await (const _ of gwTrunc.streamGenerate({
        model: 'gemini-4-hydrogen',
        systemInstruction: 'r',
        userText: 'u',
      })) {
        // noop
      }
    }).rejects.toThrow(/MAX_TOKENS/);
  });

  it('countTokens concatena systemInstruction com userText e valida totalTokens', async () => {
    const countTokens = vi.fn(async () => ({ totalTokens: 1234 }));
    const gw = makeGatewayWithStubAi({ models: { countTokens } });
    const n = await gw.countTokens({
      model: 'gemini-4-hydrogen',
      systemInstruction: 'Regras',
      userText: 'História',
    });
    expect(n).toBe(1234);
    expect(countTokens).toHaveBeenCalledWith({
      model: 'gemini-4-hydrogen',
      contents: 'Regras\n\nHistória',
    });

    const gwInvalid = makeGatewayWithStubAi({ models: { countTokens: vi.fn(async () => ({})) } });
    await expect(
      gwInvalid.countTokens({ model: 'gemini-4-hydrogen', systemInstruction: '', userText: 'x' }),
    ).rejects.toThrow(/contagem de tokens/);
  });
});
