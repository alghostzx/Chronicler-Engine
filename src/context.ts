import type { GatewayFactory, GatewayProvider } from './ai/gateway.js';
import type { ModelService } from './ai/models.js';
import type { TokenCounter } from './ai/tokens.js';
import type { Repositories } from './db/index.js';
import type { AudioService } from './tts/service.js';
import type { SessionEventHub } from './routes/sessionEvents.js';
import type { TurnRunner } from './routes/turnRunner.js';

/** Dependências compartilhadas pelas rotas. */
export interface AppContext {
  repos: Repositories;
  gatewayProvider: GatewayProvider;
  /** Cria um gateway para uma chave arbitrária (usado para validar uma chave nova). */
  gatewayFactory: GatewayFactory;
  models: ModelService;
  tokens: TokenCounter;
  /** Narração por voz das páginas (jobs em segundo plano + MP3 no SQLite). */
  audio: AudioService;
  /** Executor de turnos do Narrador e travas de concorrência. */
  turns: TurnRunner;
  /** Hub SSE de eventos de estado por sessão (espelhamento em tempo real servidor → clientes). */
  events: SessionEventHub;
}

/** Erro de domínio com status HTTP associado. */
export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}
