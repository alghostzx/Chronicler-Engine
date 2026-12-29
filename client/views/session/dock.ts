import type { Page, TokenInfo } from '../../api';
import { autoGrow, focusFieldOnDesktop, h, mount } from '../../dom';
import type { DraftStatus } from '../../draftSync';
import { icon } from '../../icons';
import type { DialogueState, Ghost } from './types';

const DRAFT_BOX_BASE =
  'tip tip-up tip-start inline-flex h-10 w-10 sm:h-8 sm:w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-panel p-0 cursor-default focus-visible:border-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent';

/** A partir deste comprimento de prompt, o botão de decompor ganha destaque sutil sugerindo dividir. */
export const DECOMPOSE_SUGGEST_CHARS = 1500;

function draftDotSvg(kind: DraftStatus): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '8');
  circle.setAttribute('cy', '8');
  circle.setAttribute('r', '6');
  if (kind === 'saving') {
    circle.setAttribute('fill', '#eab308');
  } else if (kind === 'saved') {
    circle.setAttribute('fill', '#22c55e');
  } else if (kind === 'error') {
    circle.setAttribute('fill', '#ef4444');
  } else {
    circle.setAttribute('fill', 'currentColor');
  }
  svg.appendChild(circle);
  if (kind === 'error') {
    const bar = document.createElementNS(ns, 'rect');
    bar.setAttribute('x', '4');
    bar.setAttribute('y', '6.75');
    bar.setAttribute('width', '8');
    bar.setAttribute('height', '2.5');
    bar.setAttribute('rx', '1');
    bar.setAttribute('fill', '#ffffff');
    svg.appendChild(bar);
  }
  return svg;
}

export interface DraftStatusWidget {
  el: HTMLButtonElement;
  paint: (status: DraftStatus, hidden: boolean) => void;
  dispose: () => void;
}

export function createDraftStatusWidget(): DraftStatusWidget {
  const el = h('button', {
    type: 'button',
    class: `${DRAFT_BOX_BASE} text-strong`,
    'aria-live': 'polite',
    'data-draft-status': 'idle',
  });
  let tipTimer: ReturnType<typeof setTimeout> | null = null;

  const closeTip = (): void => {
    el.removeAttribute('data-tip-open');
    if (tipTimer !== null) {
      clearTimeout(tipTimer);
      tipTimer = null;
    }
  };

  el.addEventListener('click', () => {
    const open = el.getAttribute('data-tip-open') === 'true';
    closeTip();
    if (!open) {
      el.setAttribute('data-tip-open', 'true');
      tipTimer = setTimeout(closeTip, 2600);
    }
  });
  el.addEventListener('blur', closeTip);

  const paint = (st: DraftStatus, hidden: boolean): void => {
    el.setAttribute('data-draft-status', st);
    if (hidden) {
      closeTip();
      mount(el);
      el.removeAttribute('data-tip');
      el.removeAttribute('aria-label');
      el.className = 'hidden';
      return;
    }
    const tips: Record<DraftStatus, string> = {
      idle: 'Rascunho: nenhum rascunho salvo',
      saving: 'Rascunho: salvando no servidor…',
      saved: 'Rascunho: salvo no servidor',
      error: 'Rascunho: sem conexão (mantido neste navegador)',
    };
    const tip = tips[st];
    el.replaceChildren(draftDotSvg(st));
    el.setAttribute('data-tip', tip);
    el.setAttribute('aria-label', tip);
    el.className = `${DRAFT_BOX_BASE} ${st === 'idle' ? 'draft-dot-idle' : 'text-muted'}`;
  };

  return { el, paint, dispose: closeTip };
}

export interface DockRenderProps {
  container: HTMLElement;
  prevTextarea: HTMLTextAreaElement | null;
  dlg: DialogueState | null;
  ghost: Ghost | null;
  busy: boolean;
  editingId: string | null;
  setupPending: boolean;
  redoing: Page | undefined;
  dialogueInput: string;
  draftValue: string;
  draftStatus: DraftStatus;
  narrativeInFlight: boolean;
  restorePulse: boolean;
  hpAlertActive: boolean;
  hpAlertPercent: number;
  tokens: TokenInfo | null;
  draftWidget: DraftStatusWidget;
  hasPages: boolean;
  onInput: (value: string) => void;
  onSubmit: () => void;
  onDecompose: () => void;
  onStartDialogue: () => void;
  onConcludeDialogue: () => void;
  onCancelDialogue: () => void;
  onPassTurn: () => void;
  onCompact: () => void;
}

export function renderDockView(props: DockRenderProps): HTMLTextAreaElement {
  const { prevTextarea, dlg, ghost, busy, setupPending, redoing } = props;
  const hadFocus = !!prevTextarea && document.activeElement === prevTextarea;
  const selStart = prevTextarea?.selectionStart ?? 0;
  const selEnd = prevTextarea?.selectionEnd ?? 0;
  const inDialogue = !!dlg;
  const preparingDialogue = !!ghost?.preparingDialogue;
  const multi = !!dlg && ((dlg.dialogue.participants?.length ?? 0) > 1 || dlg.dialogue.npc_name.includes(' e '));

  const ta = autoGrow(
    h('textarea', {
      class: 'composer-ta min-h-[3.25rem] font-reading',
      rows: '2',
      value: inDialogue ? props.dialogueInput : props.narrativeInFlight ? '' : props.draftValue,
      disabled: busy || (inDialogue && (dlg!.waiting || setupPending)),
      'aria-label': inDialogue ? 'Sua fala' : 'Instrução para o Narrador',
      placeholder: preparingDialogue
        ? 'Aguarde: preparando os cérebros dos personagens para o diálogo…'
        : setupPending
          ? 'Configure a direção autoral (opcional) no cartão acima e clique em “Gerar cérebros e iniciar diálogo”…'
          : inDialogue
            ? `Fale com ${dlg!.dialogue.npc_name}… (use {ação} entre chaves para realizar ações físicas)`
            : 'O que o seu personagem faz? Descreva a ação, a cena ou a direção da história…',
    }),
  );
  ta.addEventListener('input', () => props.onInput(ta.value));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!inDialogue && ta.value.trim().length >= DECOMPOSE_SUGGEST_CHARS) {
        props.onDecompose();
      } else {
        props.onSubmit();
      }
    }
  });

  const dlgLocked = busy || !!dlg?.waiting;
  let bannerRow: HTMLElement | null = null;
  let toolbarEl: HTMLElement;

  if (inDialogue && !setupPending) {
    if (dlg!.wantsEnd) {
      bannerRow = h(
        'p',
        { class: 'text-xs text-hp-warn', 'aria-live': 'polite' },
        `${dlg!.dialogue.npc_name} ${multi ? 'desejam' : 'deseja'} encerrar a conversa.`,
      );
    }
    const concludeLabel = redoing ? `Substituir pág. ${redoing.order_index}` : 'Encerrar diálogo';
    const concludeBtn = h(
      'button',
      {
        class: `btn tip tip-up tip-start h-10 w-10 sm:h-9 sm:w-auto sm:px-3 p-0 text-xs sm:text-sm whitespace-nowrap ${dlg!.wantsEnd ? 'btn-primary btn-pulse' : ''}`,
        type: 'button',
        disabled: dlgLocked,
        'aria-label': concludeLabel,
        'data-tip': redoing
          ? `Encerrar e substituir a página ${redoing.order_index}`
          : 'Encerrar diálogo e gerar página',
        onClick: props.onConcludeDialogue,
      },
      icon('check', 16),
      h('span', { class: 'hidden sm:inline' }, redoing ? `Substituir pág. ${redoing.order_index}` : 'Encerrar'),
    );
    const cancelBtn = h(
      'button',
      {
        class: 'btn btn-danger tip tip-up tip-start h-10 w-10 sm:h-9 sm:w-9 p-0',
        type: 'button',
        disabled: dlgLocked,
        'aria-label': 'Cancelar diálogo',
        'data-tip': 'Cancelar diálogo',
        onClick: props.onCancelDialogue,
      },
      icon('close', 16),
    );
    const passBtn = h(
      'button',
      {
        class: 'btn tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 p-0',
        type: 'button',
        disabled: dlgLocked,
        'aria-label': 'Passar a vez',
        'data-tip': multi
          ? 'Passar a vez (deixar os personagens conversarem)'
          : `Passar a vez (deixar ${dlg!.dialogue.npc_name} reagir)`,
        onClick: props.onPassTurn,
      },
      icon('skipForward', 16),
    );
    const speakBtn = h(
      'button',
      {
        class: 'btn btn-primary tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 rounded-full p-0',
        type: 'button',
        disabled: dlgLocked,
        'aria-label': busy ? 'Narrando…' : 'Falar',
        'data-tip': busy ? 'Narrando…' : 'Falar (Ctrl+Enter)',
        onClick: props.onSubmit,
      },
      busy || dlg!.waiting ? icon('loader', 16) : icon('sendUp', 16),
    );
    toolbarEl = h(
      'div',
      { class: 'composer-bar', 'data-dialogue-actions': 'true' },
      h('div', { class: 'flex items-center gap-1.5' }, concludeBtn, cancelBtn),
      h('div', { class: 'flex items-center gap-1.5' }, passBtn, speakBtn),
    );
  } else if (inDialogue && setupPending) {
    toolbarEl = h(
      'div',
      { class: 'composer-bar' },
      h('span', { class: 'font-display text-xs text-accent sm:text-sm' }, dlg!.dialogue.npc_name ? `Preparando diálogo — ${dlg!.dialogue.npc_name}` : 'Preparando diálogo'),
      h(
        'button',
        {
          class: 'btn btn-danger tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-auto sm:px-3 p-0 text-xs sm:text-sm',
          type: 'button',
          disabled: dlgLocked,
          'aria-label': 'Cancelar diálogo',
          'data-tip': 'Cancelar diálogo',
          onClick: props.onCancelDialogue,
        },
        icon('close', 16),
        h('span', { class: 'hidden sm:inline' }, 'Cancelar diálogo'),
      ),
    );
  } else {
    if (preparingDialogue) {
      bannerRow = h(
        'div',
        { class: 'flex items-center gap-2 text-xs text-accent', 'aria-live': 'polite' },
        icon('loader', 14),
        h('span', { class: 'font-display uppercase tracking-wider' }, ghost!.status),
      );
    } else if (props.hpAlertActive && props.tokens) {
      bannerRow = h(
        'button',
        {
          class: 'btn btn-danger btn-pulse w-full sm:w-auto h-9 px-3 py-0 text-xs whitespace-nowrap',
          type: 'button',
          disabled: busy,
          'data-hp-alert': 'true',
          title: `HP do contexto em ${Math.round(props.tokens.hp_percent)}% (limite de alerta: ${props.hpAlertPercent}%). Clique para compactar a crônica.`,
          onClick: props.onCompact,
        },
        `HP baixo (${Math.round(props.tokens.hp_percent)}%) — Compactar`,
      );
    }
    const sendLabel = preparingDialogue ? 'Preparando diálogo…' : busy ? 'Narrando…' : 'Enviar';
    let slotMode: 'dialogue' | 'decompose' = 'decompose';
    const decomposeBtn = h(
      'button',
      {
        class: 'btn tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 p-0',
        type: 'button',
        'aria-label': 'Decompor prompt em partes',
        onClick: () => {
          if (slotMode === 'dialogue') props.onStartDialogue();
          else props.onDecompose();
        },
      },
      icon('layers', 16),
    );
    const sendBtn = h(
      'button',
      {
        class: 'btn btn-primary tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 rounded-full p-0',
        type: 'button',
        disabled: busy,
        'aria-label': sendLabel,
        'data-tip': busy ? sendLabel : 'Enviar (Ctrl+Enter)',
        onClick: props.onSubmit,
      },
      busy || preparingDialogue ? icon('loader', 16) : icon('sendUp', 16),
    );
    const syncDecomposeBtn = (val: string): void => {
      const len = val.trim().length;
      if (len === 0 && props.hasPages) {
        slotMode = 'dialogue';
        decomposeBtn.disabled = busy;
        decomposeBtn.classList.remove('border-accent', 'text-accent');
        decomposeBtn.removeAttribute('data-decompose-suggest');
        decomposeBtn.setAttribute('data-start-dialogue', 'true');
        decomposeBtn.setAttribute('aria-label', 'Iniciar Modo Diálogo');
        decomposeBtn.setAttribute('data-tip', 'Iniciar Modo Diálogo manualmente');
        decomposeBtn.replaceChildren(icon('dialogue', 16));
        if (!busy) sendBtn.setAttribute('data-tip', 'Enviar (Ctrl+Enter)');
        return;
      }
      slotMode = 'decompose';
      const suggest = len >= DECOMPOSE_SUGGEST_CHARS;
      decomposeBtn.disabled = busy || len === 0;
      decomposeBtn.removeAttribute('data-start-dialogue');
      decomposeBtn.setAttribute('aria-label', 'Decompor prompt em partes');
      decomposeBtn.replaceChildren(icon('layers', 16));
      decomposeBtn.classList.toggle('border-accent', suggest);
      decomposeBtn.classList.toggle('text-accent', suggest);
      if (suggest) {
        decomposeBtn.setAttribute('data-decompose-suggest', 'true');
        decomposeBtn.setAttribute('data-tip', 'Prompt longo: decompor em partes (Ctrl+Enter)');
        if (!busy) sendBtn.setAttribute('data-tip', 'Enviar diretamente sem decompor');
      } else {
        decomposeBtn.removeAttribute('data-decompose-suggest');
        decomposeBtn.setAttribute('data-tip', 'Decompor prompt em partes (página composta)');
        if (!busy) sendBtn.setAttribute('data-tip', 'Enviar (Ctrl+Enter)');
      }
    };
    syncDecomposeBtn(props.narrativeInFlight ? '' : props.draftValue);
    ta.addEventListener('input', () => syncDecomposeBtn(ta.value));
    toolbarEl = h(
      'div',
      { class: 'composer-bar' },
      props.draftWidget.el,
      h(
        'div',
        { class: 'flex items-center gap-2' },
        h('span', { class: 'hidden text-xs text-muted sm:inline' }, 'Ctrl+Enter'),
        decomposeBtn,
        sendBtn,
      ),
    );
  }

  props.draftWidget.paint(props.draftStatus, inDialogue);
  const composerClass = props.restorePulse ? 'composer composer-restore-pulse' : 'composer';
  mount(
    props.container,
    h('div', { class: 'mx-auto max-w-3xl space-y-2' }, bannerRow, h('div', { class: composerClass }, ta, toolbarEl)),
  );
  // Preserva foco e cursor quando a doca é reconstruída (ex.: HP recalculado enquanto o jogador digita).
  if (hadFocus) {
    ta.focus();
    ta.setSelectionRange(selStart, selEnd);
  } else if (
    !busy &&
    !(inDialogue && dlg!.waiting) &&
    document.activeElement === document.body &&
    !props.editingId &&
    !document.querySelector('[role=dialog]')
  ) {
    focusFieldOnDesktop(ta);
  }
  return ta;
}
