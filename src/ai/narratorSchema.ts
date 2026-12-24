import { formatParticipantsNames } from '../db/repositories/dialogues.js';

/** Esquema de saída estruturada do Narrador (docs/narrador.md#saída-estruturada). */
export const NARRATOR_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    narrative_text: {
      type: 'string',
      description:
        'A expansão literária em prosa do turno atual, sempre dividida em parágrafos e falas separados por quebras de linha duplas (\\n\\n) — nunca em um único bloco contínuo.',
    },
    dialogue_trigger: {
      type: 'object',
      properties: {
        activate: { type: 'boolean' },
        player_name: {
          type: 'string',
          description:
            'Como o protagonista (o jogador) é chamado nesta conversa: o nome próprio do personagem, ou um título/apelido curto se ainda não tiver nome (ex.: "Kira", "O Forasteiro"). Aparece como rótulo das falas do jogador.',
        },
        npc_names: {
          type: 'array',
          description:
            'Lista dos nomes dos personagens (NPCs) que participarão da conversa direta com o jogador, em ordem de turno (ex.: ["Elena Vance"] ou ["Elena Vance", "Guarda Real"]).',
          items: { type: 'string' },
        },
      },
      required: ['activate'],
    },
  },
  required: ['narrative_text', 'dialogue_trigger'],
  // O texto narrativo precisa vir primeiro para o streaming incremental começar de imediato.
  propertyOrdering: ['narrative_text', 'dialogue_trigger'],
} as const;

export interface DialogueParticipantBrief {
  npc_name: string;
  dynamic_system_prompt: string;
}

export interface DialogueTrigger {
  activate: boolean;
  npc_name?: string;
  /** Nomes individuais dos NPCs que participarão da conversa, em ordem de turno. */
  npc_names?: string[];
  /** Nome do protagonista na conversa (opcional: sem ele, o rótulo é "Protagonista"). */
  player_name?: string;
  dynamic_system_prompt?: string;
  /** Lista de NPCs participantes com seus cérebros gerados. */
  participants?: DialogueParticipantBrief[];
}

export interface NarratorResult {
  narrative_text: string;
  /** Sempre normalizado: `activate: true` só se ao menos um nome de NPC (`npc_names`) vier preenchido. */
  dialogue_trigger: DialogueTrigger;
}

export class NarratorResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NarratorResponseError';
  }
}

/** Valida e normaliza o JSON final devolvido pelo Narrador. */
export function parseNarratorResult(raw: string): NarratorResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new NarratorResponseError('O Narrador devolveu uma resposta que não é um JSON válido.');
  }
  if (typeof data !== 'object' || data === null) {
    throw new NarratorResponseError('A resposta do Narrador não é um objeto JSON.');
  }
  const obj = data as Record<string, unknown>;
  const narrative = obj.narrative_text;
  if (typeof narrative !== 'string' || narrative.trim().length === 0) {
    throw new NarratorResponseError('O Narrador não devolveu texto narrativo.');
  }

  const trigger = obj.dialogue_trigger as Record<string, unknown> | undefined;
  const npcNames: string[] = [];
  if (Array.isArray(trigger?.npc_names)) {
    for (const item of trigger.npc_names) {
      const cleaned = cleanSpeakerName(item);
      if (cleaned && !npcNames.includes(cleaned)) npcNames.push(cleaned);
    }
  }
  if (npcNames.length === 0 && typeof trigger?.npc_name === 'string') {
    const single = cleanSpeakerName(trigger.npc_name);
    if (single) npcNames.push(single);
  }
  const activate = trigger?.activate === true && npcNames.length > 0;
  const name = formatParticipantsNames(npcNames);
  const playerName = cleanSpeakerName(trigger?.player_name);

  return {
    narrative_text: narrative,
    dialogue_trigger: activate
      ? {
          activate: true,
          npc_name: name,
          npc_names: npcNames,
          ...(playerName ? { player_name: playerName } : {}),
        }
      : { activate: false },
  };
}

/** Rótulo de quem fala: uma linha, sem marcações de Markdown nem `:`, com no máximo 60 caracteres. */
export function cleanSpeakerName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.replace(/[*_`#>:\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return name.length > 0 ? name : undefined;
}
