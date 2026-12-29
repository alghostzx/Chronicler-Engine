import type { ChatTurn, GenerateRequest } from './gateway.js';
import type { DialogueMessage, DialogueParticipant, DialogueSession, Page, Session } from '../db/types.js';
import { buildCorpus, buildStoryPrefix, type ArchiveSummaryRef } from './contextBuilder.js';
import { cleanSpeakerName } from './narratorSchema.js';

/** Rótulo do jogador quando o Narrador não informou como o protagonista é chamado. */
export const DEFAULT_PLAYER_LABEL = 'Protagonista';

/** Esquema de resposta do NPC: a fala, o sinal de fim de conversa e a opção de passar a vez (docs/modo-dialogo.md). */
export const NPC_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    pass_turn: {
      type: 'boolean',
      description:
        'Em conversas com mais de um NPC, defina como true se o seu personagem preferir ficar em silêncio nesta rodada para não interromper uma troca direta entre outros personagens. Caso vá falar, defina como false.',
    },
    reply: {
      type: 'string',
      description:
        'A resposta do NPC na rodada (vazio apenas se pass_turn = true). Escreva as falas em primeira pessoa e, quando houver ações físicas, gestos ou interações com objetos/ambiente, coloque a ação entre chaves {assim} em terceira pessoa no presente (ex.: "Pegue isto. {tira uma lata de suco do bolso e a entrega} Toma aí." ou apenas "{abre a lata, dá um gole e faz uma careta}" se agir em silêncio).',
    },
    end_conversation: {
      type: 'boolean',
      description:
        'true quando a conversa chegar a um fim natural (despedida, assunto resolvido ou esgotado, o personagem precisa ir embora, perda de paciência ou ruptura); caso contrário, false.',
    },
  },
  required: ['reply', 'end_conversation'],
  propertyOrdering: ['pass_turn', 'reply', 'end_conversation'],
} as const;

export const NPC_BRAIN_SCHEMA = {
  type: 'object',
  properties: {
    dynamic_system_prompt: {
      type: 'string',
      description:
        'Briefing objetivo e enxuto de interpretação do NPC em português (em segunda pessoa: "Você é...", 2 a 3 frases diretas por pilar), estruturado nos 6 pilares: 1) Identidade e Voz, 2) Postura e Emoção Atual, 3) Intenção ou Interesse na Cena, 4) Segredos e Linhas Vermelhas, 5) Conhecimento e Opinião sobre os Presentes, 6) Conhecimento e Opinião sobre Assuntos Recentes do Local/Ambiente.',
    },
  },
  required: ['dynamic_system_prompt'],
} as const;

export const NPC_BRAIN_EDIT_SCHEMA = {
  type: 'object',
  properties: {
    dynamic_system_prompt: {
      type: 'string',
      description:
        'O texto atualizado do cérebro (dynamic_system_prompt) do personagem, mantendo intacto tudo o que não precisou mudar.',
    },
  },
  required: ['dynamic_system_prompt'],
} as const;

export interface NpcReply {
  reply: string;
  end_conversation: boolean;
  pass_turn?: boolean;
}

export class NpcResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NpcResponseError';
  }
}

/** Regras fixas somadas ao prompt dinâmico produzido pelo Narrador (docs/modo-dialogo.md#o-npc-e-o-sigilo, "Regras Estritas"). */
const NPC_GUARD_RULES = `

REGRAS DE INTERPRETAÇÃO (sempre válidas):
- Responda sempre como o personagem, sem sair do papel: escreva as FALAS em primeira pessoa e, quando realizar ações físicas, gestos relevantes, movimentação ou interação com objetos/ambiente, escreva a ação entre chaves {assim}, em terceira pessoa no presente (ex.: {tira do bolso uma lata de suco e a entrega}, {abre a lata e dá um gole}).
- Você pode intercalar fala e {ação} livremente no mesmo turno (ex.: fala {ação} fala), usar apenas fala, ou responder APENAS com {ação} (sem fala alguma) quando o personagem preferir agir ou reagir em silêncio.
- Nas ações {entre chaves}, descreva somente a ação ou iniciativa do seu próprio personagem; nunca narre, fale ou decrete a reação, fala ou consequência sofrida pelo protagonista nem pelos outros personagens presentes (deixe que o alvo reaja no turno dele).
- Cadência e bom senso de conversa real: conversa falada não é uma carta. Pessoas reais reagem ao imediato, tratam de uma coisa ou pergunta por vez e deixam espaço para o outro responder. Use bom senso para julgar o tamanho natural do turno: cabe desde uma reação rápida, interjeição, frase curta ou apenas uma {ação}, até uma explicação mais longa somente quando o assunto e o momento realmente pedirem.
- Seja flexível e orgânico: acompanhe mudanças de assunto ou ações trazidas pelo interlocutor, reaja ao que acabou de acontecer e não fique insistindo roboticamente no mesmo ponto ou intenção se a cena tomou outro rumo.
- Responda exclusivamente no formato JSON especificado. Defina "end_conversation" como true quando a conversa chegar a um fim natural (despedida, assunto resolvido ou esgotado, necessidade de ir embora, perda de paciência ou ruptura), sem forçar continuação artificial; caso contrário, false.`;

export function buildNpcSystemInstruction(
  dynamicSystemPrompt: string,
  playerName?: string | null,
  opts?: { npcName?: string; otherParticipants?: string[]; allowPassTurn?: boolean },
): string {
  const who = cleanSpeakerName(playerName ?? undefined);
  const interlocutor = who
    ? `\n- Seu interlocutor (o jogador) é chamado de "${who}" nesta cena; trate-o assim quando fizer sentido.`
    : '';
  const selfLine = opts?.npcName ? `\n- Você interpreta exclusivamente "${opts.npcName}".` : '';
  const others = (opts?.otherParticipants ?? []).filter((n) => n && n !== opts?.npcName);
  const othersLine =
    others.length > 0
      ? `\n- Outros personagens também estão presentes nesta roda de conversa: ${others.join(', ')}. As falas e {ações} no histórico vêm identificadas pelo nome de quem falou ou agiu; NÃO inclua o seu próprio nome como prefixo na sua resposta ("reply").`
      : '';
  const passLine = opts?.allowPassTurn
    ? `\n- Se a fala ou {ação} anterior foi dirigida especificamente a outro personagem presente (como entregar um objeto, fazer uma pergunta direta ou interagir fisicamente com outro) e o seu personagem não tiver motivo imediato para intervir agora, prefira pular sua vez definindo "pass_turn": true e "reply": "".`
    : `\n- Nesta rodada você deve responder com fala e/ou {ação} (defina "pass_turn": false e preencha "reply").`;
  const extra = others.length > 0 || opts?.allowPassTurn ? selfLine + othersLine + passLine : '';
  return dynamicSystemPrompt.trim() + NPC_GUARD_RULES + interlocutor + extra;
}

/** Histórico isolado da cena (apenas as falas deste diálogo) em turnos user/model. */
export function toChatHistory(messages: Pick<DialogueMessage, 'sender' | 'content'>[]): ChatTurn[] {
  return messages.map((m) => ({ role: m.sender === 'player' ? 'user' : 'model', text: m.content }));
}

export function buildNpcRequest(input: {
  model: string;
  dialogue: Pick<DialogueSession, 'dynamic_system_prompt'> &
    Partial<Pick<DialogueSession, 'npc_name' | 'player_name'>>;
  messages: (Pick<DialogueMessage, 'sender' | 'content'> & Partial<Pick<DialogueMessage, 'speaker_name'>>)[];
  playerMessage?: string;
  passTurn?: boolean;
  participant?: Pick<DialogueParticipant, 'npc_name' | 'dynamic_system_prompt'>;
  otherParticipants?: string[];
  allowPassTurn?: boolean;
}): GenerateRequest {
  const npcName = input.participant?.npc_name ?? input.dialogue.npc_name;
  const prompt = input.participant?.dynamic_system_prompt ?? input.dialogue.dynamic_system_prompt;
  const others = (input.otherParticipants ?? []).filter((n) => n && n !== npcName);
  const hasMultipleSpeakers =
    others.length > 0 ||
    input.messages.some((m) => m.sender === 'npc' && m.speaker_name && npcName && m.speaker_name !== npcName);

  // Caminho clássico de 1 NPC com fala direta do jogador: preserva 100% do formato de history/userText.
  if (!hasMultipleSpeakers && input.playerMessage !== undefined && !input.passTurn && !input.allowPassTurn) {
    return {
      model: input.model,
      systemInstruction: buildNpcSystemInstruction(prompt, input.dialogue.player_name),
      history: toChatHistory(input.messages),
      userText: input.playerMessage,
      responseJsonSchema: NPC_RESPONSE_SCHEMA,
      thinkingLevel: 'minimal',
    };
  }

  const playerLabel = cleanSpeakerName(input.dialogue.player_name ?? undefined) ?? DEFAULT_PLAYER_LABEL;
  const rawTurns: ChatTurn[] = [];
  const pushTurn = (role: 'user' | 'model', text: string) => {
    const last = rawTurns.at(-1);
    if (last && last.role === role) {
      last.text = `${last.text}\n\n${text}`;
    } else {
      rawTurns.push({ role, text });
    }
  };

  for (const m of input.messages) {
    if (m.sender === 'player') {
      pushTurn('user', hasMultipleSpeakers ? `${playerLabel}: ${m.content}` : m.content);
    } else {
      const speaker = m.speaker_name ?? input.dialogue.npc_name ?? 'NPC';
      if (npcName && speaker === npcName) {
        pushTurn('model', m.content);
      } else {
        pushTurn('user', `${speaker}: ${m.content}`);
      }
    }
  }

  if (input.playerMessage !== undefined && input.playerMessage.trim().length > 0) {
    pushTurn('user', hasMultipleSpeakers ? `${playerLabel}: ${input.playerMessage}` : input.playerMessage);
  } else if (input.passTurn) {
    pushTurn('user', `[${playerLabel} permanece em silêncio e aguarda a continuação da conversa.]`);
  }

  let userText: string;
  if (rawTurns.length > 0 && rawTurns.at(-1)!.role === 'user') {
    userText = rawTurns.pop()!.text;
  } else {
    userText = `[${playerLabel} permanece em silêncio e aguarda a continuação da conversa.]`;
  }

  return {
    model: input.model,
    systemInstruction: buildNpcSystemInstruction(prompt, input.dialogue.player_name, {
      npcName,
      otherParticipants: others,
      allowPassTurn: input.allowPassTurn,
    }),
    history: rawTurns,
    userText,
    responseJsonSchema: NPC_RESPONSE_SCHEMA,
    thinkingLevel: 'minimal',
  };
}

export function parseNpcReply(raw: string, opts?: { allowPassTurn?: boolean }): NpcReply {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new NpcResponseError('O NPC devolveu uma resposta que não é um JSON válido.');
  }
  const obj = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (opts?.allowPassTurn && obj.pass_turn === true) {
    return {
      reply: '',
      end_conversation: obj.end_conversation === true,
      pass_turn: true,
    };
  }
  if (typeof obj.reply !== 'string' || obj.reply.trim().length === 0) {
    throw new NpcResponseError('O NPC não devolveu nenhuma fala.');
  }
  return {
    reply: obj.reply.trim(),
    end_conversation: obj.end_conversation === true,
    ...(obj.pass_turn === false ? { pass_turn: false } : {}),
  };
}

const BRAIN_PILLARS_INSTRUCTION = `Estruture o "dynamic_system_prompt" em segunda pessoa ("Você é...") de forma objetiva, enxuta e direta (2 a 3 frases curtas por pilar, sem floreios literários), cobrindo de maneira específica e coerente com o que faz sentido este personagem saber na história os 6 pilares abaixo:

1. Identidade e Voz: tiques verbais, vocabulário, cadência, como reage sob pressão.
2. Postura e Emoção Atual: o que está sentindo fisicamente e emocionalmente neste instante da cena.
3. Intenção ou Interesse na Cena: o que o personagem tem em mente ou gostaria de tratar agora (se houver; pode ser apenas conversar, observar ou passar o tempo), sem tratá-lo como uma obsessão rígida.
4. Segredos e Linhas Vermelhas: o que ele jamais admitirá ou o que esconde a qualquer custo.
5. Conhecimento e Opinião sobre os Presentes: o que efetivamente sabe (ou acredita) e o que pensa do protagonista e dos outros personagens na roda.
6. Conhecimento e Opinião sobre assuntos recentes do local/ambiente onde ele está inserido: o que sabe e pensa sobre os últimos acontecimentos relevantes a ele, ou sobre o que ocorreu recentemente no local.

REGRA DE OURO SOBRE CONHECIMENTO (ISOLAMENTO EPISTÊMICO): O modelo que interpretará o NPC receberá APENAS este cérebro e as falas da conversa atual (ele não tem acesso ao restante da história). Portanto, JAMAIS escreva fatos ou segredos da trama que este personagem desconhece (nunca escreva frases como "Você não sabe que X aconteceu"). Tudo o que o personagem não presenciou ou não tem como saber deve ser simplesmente OMITIDO. Se ele tiver uma suposição ou crença falsa sobre algo, escreva apenas o que ele acredita ser verdade, sem mencionar a verdade oculta.`;

/** Monta a requisição ao Gemini para gerar o "cérebro" (`dynamic_system_prompt`) de um NPC na cena. */
export function buildNpcBrainRequest(input: {
  model: string;
  session: Pick<Session, 'system_rules' | 'world_context'>;
  archives?: ArchiveSummaryRef[];
  precedingPages: Pick<Page, 'generated_text' | 'order_index'>[];
  dialogue: Pick<DialogueSession, 'npc_name'> & Partial<Pick<DialogueSession, 'player_name'>>;
  participants: Pick<DialogueParticipant, 'npc_name'>[];
  messages: (Pick<DialogueMessage, 'sender' | 'content'> & Partial<Pick<DialogueMessage, 'speaker_name'>>)[];
  npcName: string;
  hint?: string;
  /** Quando `true`, desliga escrita de prompt cache (usado em chamadas single-turn / 1 NPC). */
  disableCache?: boolean;
}): GenerateRequest {
  const prefix = buildStoryPrefix(input.session, buildCorpus(input.precedingPages), input.archives);
  const playerLabel = cleanSpeakerName(input.dialogue.player_name ?? undefined) ?? DEFAULT_PLAYER_LABEL;
  const others = input.participants.map((p) => p.npc_name).filter((n) => n !== input.npcName);
  const transcript =
    input.messages.length > 0
      ? `\n\n# FALAS DA CENA ATÉ AGORA\n${formatDialoguePage({ npc_name: input.dialogue.npc_name, player_name: input.dialogue.player_name ?? null }, input.messages)}`
      : '';
  const hintBlock =
    input.hint && input.hint.trim().length > 0
      ? `\nDIREÇÃO AUTORAL OBRIGATÓRIA PARA ESTE PERSONAGEM (incorpore com prioridade máxima no Pilar 3 e na postura/conduta durante a cena): ${input.hint.trim()}\n`
      : '';
  return {
    model: input.model,
    systemInstruction:
      'Você é um diretor de dramaturgia e RPG que redige o briefing psicológico e operacional ("cérebro" / dynamic_system_prompt) de um personagem (NPC) para o Modo Diálogo, respeitando estritamente o que o personagem sabe e viveu na história.',
    history: [],
    userText:
      `${prefix}${transcript}\n\n# TAREFA\n` +
      `Escreva em português o "dynamic_system_prompt" para o personagem "${input.npcName}", que participa de uma conversa direta com "${playerLabel}"${
        others.length > 0 ? ` (junto na roda com: ${others.join(', ')})` : ''
      }.\n${hintBlock}\n${BRAIN_PILLARS_INSTRUCTION}`,
    responseJsonSchema: NPC_BRAIN_SCHEMA,
    disableCache: input.disableCache,
    thinkingLevel: 'minimal',
  };
}

/**
 * Monta a requisição ao Gemini para ATUALIZAR o cérebro (`dynamic_system_prompt`) existente de um NPC,
 * usando apenas o cérebro atual, as falas da conversa até agora e a direção autoral informada
 * (sem reenviar o restante da história e sem reescrever o texto do zero).
 */
export function buildNpcBrainEditRequest(input: {
  model: string;
  dialogue: Pick<DialogueSession, 'npc_name'> & Partial<Pick<DialogueSession, 'player_name'>>;
  participants: Pick<DialogueParticipant, 'npc_name'>[];
  messages: (Pick<DialogueMessage, 'sender' | 'content'> & Partial<Pick<DialogueMessage, 'speaker_name'>>)[];
  npcName: string;
  currentBrain: string;
  hint?: string;
}): GenerateRequest {
  const playerLabel = cleanSpeakerName(input.dialogue.player_name ?? undefined) ?? DEFAULT_PLAYER_LABEL;
  const others = input.participants.map((p) => p.npc_name).filter((n) => n !== input.npcName);
  const transcript =
    input.messages.length > 0
      ? `# FALAS DA CENA ATÉ AGORA\n${formatDialoguePage({ npc_name: input.dialogue.npc_name, player_name: input.dialogue.player_name ?? null }, input.messages)}\n\n`
      : '';
  const hintBlock =
    input.hint && input.hint.trim().length > 0
      ? `DIREÇÃO AUTORAL PARA ESTA ATUALIZAÇÃO: ${input.hint.trim()}`
      : 'Nenhuma direção autoral adicional foi informada: atualize apenas o que mudou por causa das falas/ações da cena até agora.';
  return {
    model: input.model,
    systemInstruction:
      'Você é um editor cirúrgico de briefings de personagens (NPCs) para o Modo Diálogo. Seu papel é atualizar o texto do cérebro ("dynamic_system_prompt") existente — e não reescrevê-lo do zero — preservando intacto tudo o que não precisa mudar.',
    history: [],
    userText:
      `${transcript}# CÉREBRO ATUAL DO PERSONAGEM "${input.npcName}"\n${input.currentBrain.trim()}\n\n# TAREFA\n` +
      `Atualize o "dynamic_system_prompt" acima do personagem "${input.npcName}" (em conversa com "${playerLabel}"${
        others.length > 0 ? ` e ${others.join(', ')}` : ''
      }), sem mexer onde não há alterações.\n` +
      `Seu papel é apenas atualizar o texto do cérebro existente, e não reescrevê-lo do zero. Mantenha a estrutura e o texto original intactos em tudo o que não precisar mudar para refletir a conversa até agora e a direção autoral abaixo.\n\n` +
      hintBlock,
    responseJsonSchema: NPC_BRAIN_EDIT_SCHEMA,
    disableCache: true,
    thinkingLevel: 'minimal',
  };
}

export function parseNpcBrainResponse(raw: string): string {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new NpcResponseError('O modelo devolveu uma resposta que não é um JSON válido ao gerar o cérebro.');
  }
  const obj = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (typeof obj.dynamic_system_prompt !== 'string' || obj.dynamic_system_prompt.trim().length === 0) {
    throw new NpcResponseError('O modelo não devolveu o cérebro do personagem.');
  }
  return obj.dynamic_system_prompt.trim();
}

/**
 * Texto da página de diálogo: cada fala vira um parágrafo com o rótulo de quem fala em negrito
 * (`**Nome:** fala`). O jogador usa o nome que o Narrador deu ao protagonista (ou "Protagonista").
 * Depois de gravada, a página é a fonte da verdade (editável); o Narrador a lê no corpus como está.
 */
export function formatDialoguePage(
  dialogue: Pick<DialogueSession, 'npc_name' | 'player_name'>,
  messages: (Pick<DialogueMessage, 'sender' | 'content'> & Partial<Pick<DialogueMessage, 'speaker_name'>>)[],
): string {
  const player = cleanSpeakerName(dialogue.player_name ?? undefined) ?? DEFAULT_PLAYER_LABEL;
  const fallbackNpc = cleanSpeakerName(dialogue.npc_name) ?? dialogue.npc_name;
  return messages
    .map((m) => {
      if (m.sender === 'player') return `**${player}:** ${m.content.trim()}`;
      const speaker = cleanSpeakerName(m.speaker_name ?? undefined) ?? fallbackNpc;
      return `**${speaker}:** ${m.content.trim()}`;
    })
    .join('\n\n');
}
