import type { FastifyInstance } from 'fastify';
import type { GeminiGateway, GenerateRequest, ModelInfo, SynthesizedAudio, SynthesizeRequest } from '../src/ai/gateway.js';
import { encodeWav } from '../src/tts/pcm.js';
import { loadConfig } from '../src/config.js';
import { createRepositories, type Repositories } from '../src/db/index.js';
import { openDatabase } from '../src/db/connection.js';
import { buildApp, type BuildAppOptions } from '../src/server.js';

export const FAKE_KEY = 'chave-de-teste-1234567890';

export const SAMPLE_MODELS: ModelInfo[] = [
  { id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
  { id: 'gemini-4-helium', displayName: 'Gemini 4 Helium' },
  { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
  { id: 'gemini-4-image', displayName: 'Gemini 4 Image' },
  { id: 'gemini-3.8-flash-tts', displayName: 'Gemini 3.8 Flash TTS' },
];

export interface MockGateway extends GeminiGateway {
  /** Todas as requisições de geração recebidas, em ordem. */
  requests: GenerateRequest[];
  /** Todas as requisições de contagem de tokens recebidas, em ordem. */
  countRequests: Parameters<GeminiGateway['countTokens']>[0][];
  /** Enfileira respostas (texto bruto) para as próximas chamadas de `streamGenerate`. */
  queue(...replies: string[]): void;
  /** Todas as requisições de síntese de voz recebidas, em ordem. */
  synthRequests: SynthesizeRequest[];
}

export interface MockGatewayOptions {
  listModels?: () => Promise<ModelInfo[]>;
  /** Tamanho das fatias em que o texto é "streamado". */
  chunkSize?: number;
  /** Se definido, `streamGenerate` lança este erro após emitir o primeiro fragmento. */
  failWith?: Error;
  /** Contagem de tokens fictícia (padrão: ~1 token a cada 4 caracteres). */
  countTokens?: (req: Parameters<GeminiGateway['countTokens']>[0]) => number;
  countTokensFails?: boolean;
  /** Substitui a síntese de voz simulada (padrão: WAV 24 kHz com ~10 ms de tom por caractere). */
  synthesize?: (req: SynthesizeRequest, call: number) => Promise<SynthesizedAudio>;
}

/** WAV 24 kHz mono com duração proporcional ao texto (10 ms por caractere): barato e determinístico. */
export function fakeWav(text: string): SynthesizedAudio {
  const samples = new Int16Array(Math.max(240, text.length * 240));
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(Math.sin(i / 12) * 6000);
  return { data: encodeWav({ samples, sampleRate: 24000 }), mimeType: 'audio/wav' };
}

export function mockGateway(opts: MockGatewayOptions = {}): MockGateway {
  const replies: string[] = [];
  const requests: GenerateRequest[] = [];
  const countRequests: MockGateway['countRequests'] = [];
  const synthRequests: SynthesizeRequest[] = [];
  return {
    requests,
    countRequests,
    synthRequests,
    queue: (...r) => replies.push(...r),
    listModels: opts.listModels ?? (async () => SAMPLE_MODELS),
    async *streamGenerate(req) {
      requests.push(req);
      const reply = replies.shift();
      if (reply === undefined) throw new Error('mockGateway: nenhuma resposta enfileirada');
      const size = opts.chunkSize ?? 7;
      for (let i = 0; i < reply.length; i += size) {
        yield reply.slice(i, i + size);
        if (opts.failWith && i === 0) throw opts.failWith;
      }
    },
    async countTokens(req) {
      countRequests.push(req);
      if (opts.countTokensFails) throw new Error('countTokens indisponível');
      return opts.countTokens ? opts.countTokens(req) : Math.ceil(((req.systemInstruction ?? '') + req.userText).length / 4);
    },
    async synthesize(req) {
      synthRequests.push(req);
      return opts.synthesize ? opts.synthesize(req, synthRequests.length) : fakeWav(req.text);
    },
  };
}

/** JSON de resposta do Narrador. */
export function narratorJson(
  text: string,
  trigger: { activate: boolean; npc_names?: string[]; npc_name?: string; player_name?: string } = { activate: false },
): string {
  const normalized =
    trigger.activate && !trigger.npc_names && trigger.npc_name
      ? {
          activate: true,
          npc_names: [trigger.npc_name],
          ...(trigger.player_name ? { player_name: trigger.player_name } : {}),
        }
      : trigger;
  return JSON.stringify({ narrative_text: text, dialogue_trigger: normalized });
}

/** JSON de resposta da geração de cérebro do NPC (`buildNpcBrainRequest`). */
export function brainJson(dynamicSystemPrompt: string): string {
  return JSON.stringify({ dynamic_system_prompt: dynamicSystemPrompt });
}

/** JSON de resposta do NPC no Modo Diálogo. */
export function npcJson(reply: string, endConversation = false): string {
  return JSON.stringify({ reply, end_conversation: endConversation });
}

export interface SseEvent {
  event: string;
  data: any;
}

/** Converte o corpo de uma resposta SSE em eventos. */
export function parseSse(body: string): SseEvent[] {
  return body
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith('event:'))
    .map((frame) => {
      const [eventLine, dataLine] = frame.split('\n');
      return { event: eventLine!.slice(6).trim(), data: JSON.parse(dataLine!.slice(5).trim()) };
    });
}

export interface TestApp {
  app: FastifyInstance;
  repos: Repositories;
  gateway: MockGateway;
}

/** App com SQLite em memória e Gemini mockado. */
export async function makeApp(
  gateway: MockGateway = mockGateway(),
  extra: Pick<BuildAppOptions, 'audio'> = {},
): Promise<TestApp> {
  const repos = createRepositories(openDatabase(':memory:'));
  const app = await buildApp(loadConfig({ PUBLIC_DIR: '/inexistente' }), {
    repos,
    gatewayFactory: () => gateway,
    // Sem espera real entre as tentativas de síntese nos testes.
    audio: { retryDelaysMs: [0, 0], maxRequestsPerMinute: 10_000, ...extra.audio },
  });
  return { app, repos, gateway };
}

/** Configura uma chave de API fictícia diretamente no banco. */
export function withKey(t: TestApp): TestApp {
  t.repos.settings.set('gemini_api_key', FAKE_KEY);
  return t;
}
