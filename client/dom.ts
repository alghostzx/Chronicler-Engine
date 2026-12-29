/** Utilitários mínimos de DOM (sem framework): criação de elementos, toasts e modais. */

import { icon } from './icons';

type Child = Node | string | number | null | undefined | false | Child[];

export type Attrs = {
  class?: string;
  [key: string]: unknown;
};

/**
 * Cria um elemento. Atributos `onXxx` viram listeners; `value`/`checked`/`disabled`/`selected`
 * são propriedades; o resto são atributos. Filhos de texto usam `textContent` (sem XSS).
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs | null = null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = String(value);
      else if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected') {
        (el as unknown as Record<string, unknown>)[key] = value;
      } else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  append(el, children);
  return el;
}

function append(parent: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(parent, c);
    else if (c instanceof Node) parent.appendChild(c);
    else parent.appendChild(document.createTextNode(String(c)));
  }
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function mount(el: Element, ...children: Child[]): void {
  clear(el);
  append(el, children);
}

// --- Toasts ----------------------------------------------------------------------------------
export function toast(message: string, kind: 'info' | 'error' | 'success' = 'info'): void {
  const host = document.getElementById('toasts');
  if (!host) return;
  const color =
    kind === 'error' ? 'border-hp-low text-hp-low' : kind === 'success' ? 'border-hp-ok text-hp-ok' : 'border-accent text-ink';
  const el = h('div', { class: `pointer-events-auto rounded border bg-panel px-4 py-2 text-sm shadow-lg ${color}`, role: 'status' }, message);
  host.appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 8000 : 4000);
}

// --- Modal -----------------------------------------------------------------------------------
export interface ModalHandle {
  close(): void;
  body: HTMLElement;
}

/** Modais abertos (o último é o do topo): Esc fecha só o do topo, p.ex. uma confirmação sobre um quadro. */
const modalStack: Array<() => void> = [];

const FOCUSABLE_SELECTOR =
  'textarea:not([disabled]), input:not([disabled]), select:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function setBackgroundInert(inert: boolean): void {
  const appRoot = document.getElementById('app');
  if (!appRoot) return;
  if (inert) appRoot.setAttribute('inert', '');
  else appRoot.removeAttribute('inert');
}

/**
 * Abre um modal acessível (Esc fecha, clique no fundo fecha, foco preso dentro do modal para que
 * nenhum campo de texto sob o modal possa permanecer ou receber foco). Com `closeButton` mostra
 * um botão de ícone “Fechar” no canto (fica por último na ordem do foco).
 */
export function openModal(
  title: string,
  content: Child,
  opts: { wide?: boolean; full?: boolean; closeButton?: boolean; onClose?: () => void } = {},
): ModalHandle {
  const previouslyFocused = document.activeElement as HTMLElement | null;
  // Garante imediatamente que nenhum campo de texto sob o modal permaneça em foco.
  previouslyFocused?.blur?.();

  const body = h('div', { class: 'mt-3' }, content);
  const closeBtn = opts.closeButton
    ? h(
        'button',
        { type: 'button', class: 'btn btn-icon tip tip-end absolute right-3 top-3', 'aria-label': 'Fechar', 'data-tip': 'Fechar', onClick: () => close() },
        icon('close'),
      )
    : null;
  const widthClass = opts.full ? 'max-w-6xl max-h-[92vh]' : opts.wide ? 'max-w-3xl max-h-[90vh]' : 'max-w-lg max-h-[90vh]';
  const dialog = h(
    'div',
    {
      class: `card relative w-full overflow-y-auto shadow-2xl outline-none ${widthClass}`,
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': title,
      tabindex: '-1',
    },
    h('h2', { class: `font-display text-lg text-strong${closeBtn ? ' pr-10' : ''}` }, title),
    body,
    closeBtn,
  );
  const backdrop = h(
    'div',
    { class: `fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm ${opts.full ? 'p-2 sm:p-4' : 'p-4'}` },
    dialog,
  );

  const focusInside = () => {
    const initialFocusSelector = isTouchViewport()
      ? 'button:not([disabled]), a[href]'
      : 'textarea:not([disabled]), input:not([disabled]), select:not([disabled]), button:not([disabled]), a[href]';
    const target = (dialog.querySelector(initialFocusSelector) as HTMLElement | null) ?? dialog;
    target.focus();
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    const at = modalStack.indexOf(close);
    if (at >= 0) modalStack.splice(at, 1);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('focusin', onFocusIn);
    backdrop.remove();
    if (modalStack.length === 0) setBackgroundInert(false);
    if (
      modalStack.length === 0 &&
      !(isTouchViewport() && previouslyFocused && (previouslyFocused.tagName === 'TEXTAREA' || previouslyFocused.tagName === 'INPUT'))
    ) {
      previouslyFocused?.focus?.();
    }
    opts.onClose?.();
  };
  const onKey = (e: KeyboardEvent) => {
    if (modalStack[modalStack.length - 1] !== close) return;
    if (e.key === 'Escape') {
      close();
      return;
    }
    if (e.key === 'Tab') {
      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (e.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  const onFocusIn = (e: FocusEvent) => {
    if (modalStack[modalStack.length - 1] !== close) return;
    const target = e.target as Node | null;
    if (target && !dialog.contains(target)) {
      focusInside();
    }
  };
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });
  modalStack.push(close);
  setBackgroundInert(true);
  document.addEventListener('keydown', onKey);
  document.addEventListener('focusin', onFocusIn);
  document.body.appendChild(backdrop);
  focusInside();
  return { close, body };
}

/**
 * Indica ambiente touch/celular onde focar programaticamente campos de texto abriria o teclado virtual
 * sem o usuário pedir. Usado para nunca disparar teclado automaticamente no celular.
 */
export function isTouchViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 639px)').matches;
}

/** Foca um campo editável apenas em desktop (nunca abre o teclado virtual no celular). */
export function focusFieldOnDesktop(el: HTMLElement | null | undefined): void {
  if (!el || isTouchViewport()) return;
  el.focus();
}

/** Confirmação com botões pt-BR. Resolve `true` se o usuário confirmar. */
export function confirmModal(
  title: string,
  message: Child,
  opts: { confirmLabel?: string; danger?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (v: boolean) => {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(v);
    };
    const modal = openModal(
      title,
      h(
        'div',
        null,
        h('div', { class: 'text-sm leading-6 text-ink' }, message),
        h(
          'div',
          { class: 'mt-4 flex justify-end gap-2' },
          h('button', { class: 'btn', type: 'button', onClick: () => settle(false) }, 'Cancelar'),
          h(
            'button',
            { class: `btn btn-primary ${opts.danger ? 'btn-danger' : ''}`, type: 'button', onClick: () => settle(true) },
            opts.confirmLabel ?? 'Confirmar',
          ),
        ),
      ),
      { onClose: () => settle(false) },
    );
  });
}

// --- Texto -----------------------------------------------------------------------------------
/** Divide a prosa em parágrafos (linhas em branco separam; quebras de linha normalizadas). */
export function paragraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function formatNumber(n: number): string {
  return n.toLocaleString('pt-BR');
}

/** "1 página" / "N páginas" (N com separador de milhar pt-BR). */
export function countPages(n: number): string {
  return `${formatNumber(n)} ${n === 1 ? 'página' : 'páginas'}`;
}

export interface DialogueSegment {
  kind: 'speech' | 'action';
  text: string;
}

/**
 * Divide uma mensagem do Modo Diálogo em segmentos ordenados de fala (`speech`, fora de `{...}`)
 * e ação física (`action`, dentro de `{...}`).
 */
export function splitDialogueSegments(content: string): DialogueSegment[] {
  const segments: DialogueSegment[] = [];
  const re = /\{([^{}]+)\}/g;
  let lastIndex = 0;
  for (const m of content.matchAll(re)) {
    const before = content.slice(lastIndex, m.index).trim();
    if (before.length > 0) segments.push({ kind: 'speech', text: before });
    const action = m[1]!.trim();
    if (action.length > 0) segments.push({ kind: 'action', text: action });
    lastIndex = (m.index ?? 0) + m[0].length;
  }
  const rest = content.slice(lastIndex).trim();
  if (rest.length > 0) segments.push({ kind: 'speech', text: rest });
  if (segments.length === 0 && content.trim().length > 0) {
    segments.push({ kind: 'speech', text: content.trim() });
  }
  return segments;
}

/**
 * Formata uma linha de ação física do diálogo: prefixa com o nome do personagem a menos que
 * o texto da ação já comece com o nome dele.
 */
export function formatActionLine(speaker: string, actionText: string): string {
  const cleanSpeaker = speaker.trim();
  const cleanAction = actionText.trim();
  if (!cleanSpeaker) return cleanAction;
  const lowerAction = cleanAction.toLowerCase();
  const lowerSpeaker = cleanSpeaker.toLowerCase();
  if (lowerAction === lowerSpeaker || lowerAction.startsWith(`${lowerSpeaker} `)) {
    return cleanAction;
  }
  return `${cleanSpeaker} ${cleanAction}`;
}

/** Altura útil real da janela (considerando `visualViewport` quando o teclado virtual do celular abre). */
function effectiveViewportHeight(): number {
  if (typeof window === 'undefined') return 800;
  const winH = window.innerHeight > 0 ? window.innerHeight : 800;
  const vvH = window.visualViewport?.height;
  return vvH && vvH > 0 ? Math.min(vvH, winH) : winH;
}

const autoGrowTargets = new Set<{ ta: HTMLTextAreaElement; maxViewportFraction: number }>();
let autoGrowResizeAttached = false;

function syncAllAutoGrow(): void {
  for (const entry of autoGrowTargets) {
    if (!entry.ta.isConnected) {
      autoGrowTargets.delete(entry);
      continue;
    }
    syncAutoGrow(entry.ta, entry.maxViewportFraction);
  }
}

function ensureAutoGrowResizeListener(): void {
  if (autoGrowResizeAttached || typeof window === 'undefined') return;
  autoGrowResizeAttached = true;
  window.addEventListener('resize', syncAllAutoGrow);
  window.addEventListener('orientationchange', syncAllAutoGrow);
  window.visualViewport?.addEventListener('resize', syncAllAutoGrow);
}

/**
 * Ajusta a altura de uma `<textarea>` ao seu conteúdo até um teto proporcional à altura útil da
 * janela (por padrão 50%), ativando a barra de rolagem vertical sempre que ultrapassar o limite —
 * inclusive quando a altura útil encolhe porque o teclado virtual do celular foi aberto.
 */
export function syncAutoGrow(ta: HTMLTextAreaElement, maxViewportFraction = 0.5): void {
  const vh = effectiveViewportHeight();
  const maxPx = Math.max(120, Math.floor(vh * maxViewportFraction));
  ta.style.maxHeight = `${maxPx}px`;
  ta.style.height = 'auto';
  const scrollH = ta.scrollHeight;
  if (scrollH > 0) {
    const target = Math.min(scrollH, maxPx);
    ta.style.height = `${target}px`;
    ta.style.overflowY = scrollH > maxPx ? 'auto' : 'hidden';
  }
}

export function autoGrow(ta: HTMLTextAreaElement, maxViewportFraction = 0.5): HTMLTextAreaElement {
  const sync = () => syncAutoGrow(ta, maxViewportFraction);
  ta.addEventListener('input', sync);
  ensureAutoGrowResizeListener();
  autoGrowTargets.add({ ta, maxViewportFraction });
  sync();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(sync);
  }
  return ta;
}

/** Formata o rótulo de um volume na interface: "Volume N — Título" (ou "Volume N" se sem título). */
export function formatVolumeLabel(volumeNumber: number, title?: string | null): string {
  const clean = title?.replace(/\s+/g, ' ').trim();
  return clean ? `Volume ${volumeNumber} — ${clean}` : `Volume ${volumeNumber}`;
}
