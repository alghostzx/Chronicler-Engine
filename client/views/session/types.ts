import type { Dialogue, DialogueMessage } from '../../api';

export interface DialogueState {
  dialogue: Dialogue;
  messages: DialogueMessage[];
  /** O NPC sinalizou que quer encerrar (`npc_wants_to_end`): destaca o botão de encerrar. */
  wantsEnd: boolean;
  /** Aguardando a resposta do NPC. */
  waiting: boolean;
  /** Nome do NPC que está formulando sua resposta no momento (turno a turno). */
  respondingNpc?: string | null;
  /** Índice (1-based) do NPC respondendo agora. */
  respondingIndex?: number;
  /** Total de NPCs na fila da rodada atual. */
  respondingTotal?: number;
  /** Última mensagem de erro do turno que falhou (exibida no banner de Tentar novamente). */
  lastError?: string | null;
}

export interface Ghost {
  text: string;
  /** Mensagem de progresso da etapa atual (ex.: escrevendo prosa, gerando cérebros dos NPCs, narrando diálogo). */
  status: string;
  /** Quando `true`, o texto do Narrador já terminou de ser escrito e o backend está preparando os cérebros do Modo Diálogo. */
  preparingDialogue?: boolean;
  /** Nomes dos personagens do diálogo em preparação, em ordem de turno. */
  dialogueNpcs?: string[];
  /** Índice (1-based) do personagem cujo cérebro está sendo gerado agora. */
  brainIndex?: number;
  /** Total de personagens cujos cérebros serão gerados. */
  brainTotal?: number;
  /** Página sendo regenerada (o fantasma ocupa o seu lugar); undefined = nova página no fim. */
  replaceId?: string;
  /** A página substituída não descarta as seguintes (narrar um diálogo cru): nada é esmaecido. */
  keepLater?: boolean;
}

export interface BrainSetupDraft {
  dialogueId: string;
  playerName: string;
  items: { npc_name: string; hint: string }[];
  generating: boolean;
}
