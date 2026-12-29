import {
  api,
  ApiError,
  cancelActiveJob,
  deletePendingWork,
  savePendingWork,
  streamActiveJob,
  type PendingDecomposePayload,
} from '../../api';
import { autoGrow, confirmModal, countPages, h, mount, openModal, toast } from '../../dom';
import { icon } from '../../icons';

export interface DecomposedPart {
  title: string;
  prompt: string;
}

export interface DecomposePlan {
  shared_context: string;
  parts: DecomposedPart[];
}

export interface DecomposeModalOptions {
  sessionId: string;
  playerInstruction: string;
  /** Quando vindo do modal "Prompt de Origem" de uma página existente. */
  beforePageId?: string;
  /** Quantidade de páginas posteriores que serão descartadas em caso de regeneração intermediária. */
  laterCount?: number;
  /** Plano já retornado em segundo plano (retomada automática após F5). */
  initialPlan?: DecomposePlan;
  /** Indica que uma decomposição já está rodando no servidor (retomada após F5). */
  initialRunning?: boolean;
  /** Número de partes previamente selecionado (para restaurar no seletor após F5). */
  initialTargetParts?: number;
  /** Orientação previamente digitada (para restaurar após F5). */
  initialGuidance?: string;
  /** ID da última página ativa conhecida pelo cliente (trava otimista contra estado velho). */
  expectedLastPageId?: string | null;
  /** Callback quando o plano salvo é descartado explicitamente pelo botão Cancelar. */
  onDiscarded?: () => void;
  /** Callback quando o servidor rejeita por `stale_state` para sincronizar a tela. */
  onStaleState?: () => void;
  /** Callback disparado sempre que o modal fecha (por X, Cancelar ou Confirmar). */
  onClose?: () => void;
  onConfirm: (result: { parts: string[]; partTitles: string[]; sharedContext: string }) => void;
}

const TARGET_PART_OPTIONS = ['', '2', '3', '4', '5', '6', '7', '8', '9', '10'] as const;

interface InternalPart extends DecomposedPart {
  key: number;
}

/**
 * Modal largo do Decompositor de Prompt:
 * 1) Tela inicial de configuração rápida (seletor "Auto / 2..10" + orientação opcional + botão "Decompor");
 * 2) Revisão do plano retornado pelo Planejador: Contexto compartilhado e cada sub-prompt começam
 *    recolhidos exibindo apenas seus títulos, com botão de lupa (+/-) para expandir e editar.
 */
export function openDecomposeModal(opts: DecomposeModalOptions): { closeSilently: () => void } {
  const { sessionId, playerInstruction, beforePageId, laterCount = 0 } = opts;
  const content = h('div', { class: 'space-y-3' });
  const modal = openModal('Decompor prompt (Página composta)', content, { full: true });

  let closed = false;
  let busy = false;
  let nextKey = 1;
  let sharedContext = opts.initialPlan?.shared_context ?? '';
  let sharedExpanded = false;
  let parts: InternalPart[] = opts.initialPlan
    ? opts.initialPlan.parts.map((p) => ({ key: nextKey++, title: p.title, prompt: p.prompt }))
    : [];
  const expandedParts = new Set<number>();
  let guidanceText = opts.initialGuidance ?? '';
  let targetPartsValue = opts.initialTargetParts ? String(opts.initialTargetParts) : ''; // '' = Auto, '2'..'10' = número fixo
  let streamController: AbortController | null = null;
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let discarded = false;

  const buildPendingPayload = (): PendingDecomposePayload => {
    const targetParts = targetPartsValue ? Number(targetPartsValue) : undefined;
    return {
      player_instruction: playerInstruction,
      ...(beforePageId ? { before_page_id: beforePageId } : {}),
      ...(laterCount > 0 ? { later_count: laterCount } : {}),
      ...(targetParts !== undefined ? { target_parts: targetParts } : {}),
      ...(guidanceText.trim() ? { guidance: guidanceText.trim() } : {}),
      shared_context: sharedContext,
      parts: parts.map((p, i) => ({
        title: p.title.trim() || `Parte ${i + 1}`,
        prompt: p.prompt,
      })),
    };
  };

  const cancelAutosave = (): void => {
    if (autosaveTimer !== null) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }
  };

  const flushAutosave = (keepalive = false): void => {
    cancelAutosave();
    if (!dirty || discarded || parts.length < 2) return;
    dirty = false;
    void savePendingWork(sessionId, 'decompose', buildPendingPayload(), { keepalive }).catch(() => undefined);
  };

  const scheduleAutosave = (): void => {
    if (discarded || parts.length < 2) return;
    dirty = true;
    cancelAutosave();
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      flushAutosave(false);
    }, 600);
  };

  const onPageHide = (): void => flushAutosave(true);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  const originalClose = modal.close;
  const closeSilently = () => {
    if (closed) return;
    closed = true;
    discarded = true;
    dirty = false;
    cancelAutosave();
    streamController?.abort();
    streamController = null;
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
    originalClose();
    opts.onClose?.();
  };
  modal.close = () => {
    if (closed) return;
    closed = true;
    streamController?.abort();
    streamController = null;
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
    flushAutosave(true);
    originalClose();
    opts.onClose?.();
  };

  async function handleCancelPlan(): Promise<void> {
    if (parts.length >= 2) {
      const ok = await confirmModal(
        'Descartar plano de decomposição?',
        'O plano gerado pela IA e suas edições nos sub-prompts serão apagados permanentemente.',
        { confirmLabel: 'Descartar', danger: true },
      );
      if (!ok) return;
      discarded = true;
      dirty = false;
      cancelAutosave();
      void deletePendingWork(sessionId, 'decompose').catch(() => undefined);
      opts.onDiscarded?.();
    }
    modal.close();
  }

  function buildTargetPartsSelect(): HTMLSelectElement {
    const sel = h(
      'select',
      {
        class: 'input text-sm',
        disabled: busy,
        'aria-label': 'Número de partes',
        'data-decompose-target-parts': 'true',
      },
      ...TARGET_PART_OPTIONS.map((val) =>
        h(
          'option',
          { value: val, selected: val === targetPartsValue ? 'selected' : null },
          val === '' ? 'Auto' : `${val} partes`,
        ),
      ),
    ) as HTMLSelectElement;
    sel.value = targetPartsValue;
    sel.addEventListener('change', () => {
      targetPartsValue = sel.value;
    });
    return sel;
  }

  function buildLaterWarning(): HTMLElement | null {
    if (laterCount <= 0) return null;
    return h(
      'p',
      { class: 'rounded border border-hp-low p-2 text-sm text-hp-low' },
      `Atenção: re-gerar esta página descarta definitivamente ${laterCount === 1 ? 'a página seguinte' : `as ${countPages(laterCount)} seguintes`}. Nada é apagado se alguma parte falhar.`,
    );
  }

  function renderLoading(message: string): void {
    content.replaceChildren(
      h(
        'div',
        { class: 'flex items-center gap-2.5 py-6 text-sm text-accent', 'data-decompose-loading': 'true', 'aria-live': 'polite' },
        icon('loader', 16),
        h('span', null, message),
      ),
      h(
        'div',
        { class: 'flex justify-end gap-2' },
        h(
          'button',
          {
            class: 'btn btn-danger',
            type: 'button',
            'data-cancel-job': 'true',
            onClick: () => {
              void cancelActiveJob(sessionId).catch(() => undefined);
              modal.close();
            },
          },
          'Cancelar geração',
        ),
      ),
    );
  }

  function renderSetup(): void {
    const targetSelect = buildTargetPartsSelect();
    const guidanceInput = h('input', {
      type: 'text',
      class: 'input w-full text-sm',
      value: guidanceText,
      disabled: busy,
      placeholder: 'Orientação opcional para a divisão (ex.: separe por dia, junte as cenas iniciais)…',
      'aria-label': 'Orientação para a divisão',
    });
    guidanceInput.addEventListener('input', () => {
      guidanceText = guidanceInput.value;
    });
    guidanceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !busy) {
        e.preventDefault();
        void runDecompose(guidanceText.trim() || undefined);
      }
    });

    const startBtn = h(
      'button',
      {
        class: 'btn btn-primary',
        type: 'button',
        disabled: busy,
        'data-decompose-start': 'true',
        onClick: () => void runDecompose(guidanceText.trim() || undefined),
      },
      icon('layers', 15),
      'Decompor',
    );

    mount(
      content,
      h(
        'p',
        { class: 'text-sm text-muted' },
        'O Planejador dividirá seu esboço em sub-prompts focados para narrar em sequência (com cache ativo no lote) e consolidar tudo em uma única página.',
      ),
      buildLaterWarning(),
      h(
        'div',
        { class: 'grid gap-3 sm:grid-cols-[auto_1fr]' },
        h(
          'label',
          { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
          'Partes',
          targetSelect,
        ),
        h(
          'label',
          { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
          'Orientação (opcional)',
          guidanceInput,
        ),
      ),
      h(
        'div',
        { class: 'flex flex-wrap justify-end gap-2 border-t border-line pt-3' },
        h('button', { class: 'btn', type: 'button', disabled: busy, onClick: () => modal.close() }, 'Cancelar'),
        startBtn,
      ),
    );
    // Foca o botão "Decompor" para que Enter confirme imediatamente sem abrir teclado no celular.
    if (!busy) startBtn.focus();
  }

  function renderPlan(): void {
    let sharedBody: HTMLElement | null = null;
    if (sharedExpanded) {
      const contextTa = autoGrow(
        h('textarea', {
          class: 'input mt-2 min-h-[6rem] w-full font-reading text-sm leading-6',
          rows: '3',
          value: sharedContext,
          disabled: busy,
          placeholder: 'Contexto factual do esboço que se aplica a todas as partes (opcional)…',
          'aria-label': 'Contexto compartilhado da sequência',
        }),
      );
      contextTa.addEventListener('input', () => {
        sharedContext = contextTa.value;
        scheduleAutosave();
      });
      sharedBody = contextTa;
    }

    const sharedCard = h(
      'div',
      { class: 'rounded border border-line bg-main p-3', 'data-decompose-shared': 'true' },
      h(
        'button',
        {
          type: 'button',
          class: 'flex w-full items-center justify-between gap-2 text-left',
          disabled: busy,
          'aria-expanded': sharedExpanded ? 'true' : 'false',
          'aria-label': sharedExpanded ? 'Recolher contexto compartilhado' : 'Inspecionar contexto compartilhado',
          'data-decompose-shared-toggle': 'true',
          onClick: () => {
            sharedExpanded = !sharedExpanded;
            renderPlan();
          },
        },
        h(
          'span',
          { class: 'font-display text-xs uppercase tracking-wider text-muted' },
          `Contexto compartilhado${sharedContext.trim() ? '' : ' (vazio)'}`,
        ),
        h(
          'span',
          { class: 'btn px-2 py-1 text-xs shrink-0' },
          icon(sharedExpanded ? 'zoomOut' : 'zoomIn', 14),
        ),
      ),
      sharedBody,
    );

    const partsList = h(
      'div',
      { class: 'space-y-2' },
      ...parts.map((part, idx) => {
        const partNum = idx + 1;
        const isOpen = expandedParts.has(part.key);

        let body: HTMLElement | null = null;
        if (isOpen) {
          const ta = autoGrow(
            h('textarea', {
              class: 'input mt-2 min-h-[7rem] w-full font-reading text-sm leading-6',
              rows: '4',
              value: part.prompt,
              disabled: busy,
              placeholder: `Descreva os acontecimentos da Parte ${partNum}…`,
              'aria-label': `Sub-prompt da Parte ${partNum}`,
            }),
          );
          ta.addEventListener('input', () => {
            part.prompt = ta.value;
            scheduleAutosave();
          });
          body = ta;
        }

        const togglePart = () => {
          if (expandedParts.has(part.key)) expandedParts.delete(part.key);
          else expandedParts.add(part.key);
          renderPlan();
        };

        const zoomBtn = h(
          'button',
          {
            class: 'btn px-2 py-1 text-xs',
            type: 'button',
            disabled: busy,
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-label': isOpen ? `Recolher Parte ${partNum}` : `Inspecionar Parte ${partNum}`,
            'data-decompose-part-toggle': String(partNum),
            onClick: togglePart,
          },
          icon(isOpen ? 'zoomOut' : 'zoomIn', 14),
        );

        const removeBtn =
          parts.length > 2
            ? h(
                'button',
                {
                  class: 'btn btn-danger px-2 py-1 text-xs',
                  type: 'button',
                  disabled: busy,
                  'aria-label': `Remover Parte ${partNum}`,
                  onClick: () => {
                    expandedParts.delete(part.key);
                    parts.splice(idx, 1);
                    scheduleAutosave();
                    renderPlan();
                  },
                },
                'Remover',
              )
            : null;

        return h(
          'div',
          { class: 'rounded border border-line bg-main p-3', 'data-decompose-part': String(partNum) },
          h(
            'div',
            { class: 'flex items-center justify-between gap-2' },
            h(
              'button',
              {
                type: 'button',
                class: 'min-w-0 flex-1 text-left font-display text-xs uppercase tracking-wider text-accent hover:underline',
                disabled: busy,
                'aria-expanded': isOpen ? 'true' : 'false',
                onClick: togglePart,
              },
              `Parte ${partNum} de ${parts.length}${part.title ? ` — ${part.title}` : ''}`,
            ),
            h('div', { class: 'flex shrink-0 items-center gap-1.5' }, zoomBtn, removeBtn),
          ),
          body,
        );
      }),
    );

    const addPartBtn =
      parts.length < 12
        ? h(
            'button',
            {
              class: 'btn px-2.5 py-1 text-xs',
              type: 'button',
              disabled: busy,
              onClick: () => {
                const key = nextKey++;
                parts.push({ key, title: `Parte ${parts.length + 1}`, prompt: '' });
                expandedParts.add(key);
                scheduleAutosave();
                renderPlan();
              },
            },
            '+ Parte',
          )
        : null;

    const targetSelect = buildTargetPartsSelect();
    const guidanceInput = h('input', {
      type: 'text',
      class: 'input flex-1 text-sm',
      value: guidanceText,
      disabled: busy,
      placeholder: 'Ajuste opcional para re-fatiar (ex.: junte os dias 1 e 2)…',
      'aria-label': 'Orientação para re-fatiar',
    });
    guidanceInput.addEventListener('input', () => {
      guidanceText = guidanceInput.value;
    });
    guidanceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !busy) {
        e.preventDefault();
        void runDecompose(guidanceText.trim() || undefined, { includeRecentContext: false });
      }
    });

    const refatiarBtn = h(
      'button',
      {
        class: 'btn whitespace-nowrap text-xs',
        type: 'button',
        disabled: busy,
        onClick: () => void runDecompose(guidanceText.trim() || undefined, { includeRecentContext: false }),
      },
      icon('refresh', 14),
      'Re-fatiar',
    );

    const confirmLabel =
      laterCount > 0
        ? `Re-gerar composta (${parts.length} partes, -${countPages(laterCount)})`
        : `Narrar página composta (${parts.length} partes)`;

    const confirmBtn = h(
      'button',
      {
        class: `btn btn-primary ${laterCount > 0 ? 'btn-danger' : ''}`,
        type: 'button',
        disabled: busy,
        onClick: () => {
          const valid = parts
            .map((p, i) => ({
              title: p.title.trim() || `Parte ${i + 1}`,
              prompt: p.prompt.trim(),
            }))
            .filter((p) => p.prompt.length > 0);
          if (valid.length < 2) {
            toast('Mantenha ao menos 2 partes preenchidas para a página composta.', 'error');
            return;
          }
          // A confirmação inicia um novo job composto que já substitui o plano salvo no servidor.
          discarded = true;
          dirty = false;
          cancelAutosave();
          modal.close();
          opts.onConfirm({
            parts: valid.map((p) => p.prompt),
            partTitles: valid.map((p) => p.title),
            sharedContext: sharedContext.trim(),
          });
        },
      },
      icon('layers', 15),
      confirmLabel,
    );

    mount(
      content,
      h(
        'p',
        { class: 'text-sm text-muted' },
        'Clique na lupa ou no título de qualquer item para inspecionar e editar. Cada parte será narrada em sequência (com cache ativo no lote) e consolidada em uma única página.',
      ),
      buildLaterWarning(),
      sharedCard,
      h(
        'div',
        { class: 'flex items-center justify-between gap-2' },
        h('span', { class: 'text-xs font-semibold uppercase tracking-wider text-muted' }, `Partes (${parts.length})`),
        addPartBtn,
      ),
      partsList,
      h('div', { class: 'flex flex-wrap items-center gap-2 pt-1' }, targetSelect, guidanceInput, refatiarBtn),
      h(
        'div',
        { class: 'flex flex-wrap justify-end gap-2 border-t border-line pt-3' },
        h('button', { class: 'btn', type: 'button', disabled: busy, onClick: () => void handleCancelPlan() }, 'Cancelar'),
        confirmBtn,
      ),
    );
  }

  function applyPlan(plan: DecomposePlan): void {
    dirty = false;
    cancelAutosave();
    sharedContext = plan.shared_context;
    sharedExpanded = false;
    expandedParts.clear();
    parts = plan.parts.map((p) => ({ key: nextKey++, title: p.title, prompt: p.prompt }));
  }

  async function runDecompose(guidance?: string, options?: { includeRecentContext?: boolean }): Promise<void> {
    if (busy) return;
    busy = true;
    const includeRecentContext = options?.includeRecentContext ?? true;
    const targetParts = targetPartsValue ? Number(targetPartsValue) : undefined;
    renderLoading(
      parts.length >= 2
        ? 'Re-fatiando o esboço conforme sua orientação…'
        : 'Analisando o esboço e separando em partes focadas…',
    );
    try {
      const res = await api<DecomposePlan>('POST', `/api/sessions/${sessionId}/narrative/decompose`, {
        player_instruction: playerInstruction,
        ...(guidance ? { guidance } : {}),
        ...(beforePageId ? { before_page_id: beforePageId } : {}),
        ...(targetParts !== undefined ? { target_parts: targetParts } : {}),
        ...(!includeRecentContext ? { include_recent_context: false } : {}),
        ...(!beforePageId && includeRecentContext && opts.expectedLastPageId !== undefined
          ? { expected_last_page_id: opts.expectedLastPageId }
          : {}),
      });
      if (closed) return;
      applyPlan(res);
      busy = false;
      renderPlan();
    } catch (err) {
      if (closed) return;
      busy = false;
      if (err instanceof ApiError && err.code === 'stale_state') {
        toast(err.message, 'info');
        modal.close();
        opts.onStaleState?.();
        return;
      }
      const msg =
        err instanceof ApiError && err.code === 'missing_api_key'
          ? 'Configure a chave da API em “Opções”, no menu inicial.'
          : (err as Error).message;
      toast(msg, 'error');
      if (parts.length >= 2) {
        renderPlan();
      } else {
        renderSetup();
      }
    }
  }

  async function attachRunningDecompose(): Promise<void> {
    busy = true;
    renderLoading('Retomando a decomposição do esboço em andamento…');
    streamController = new AbortController();
    let gotPlan: DecomposePlan | null = null;
    try {
      await streamActiveJob(
        sessionId,
        {
          onResult: (res) => {
            gotPlan = res as DecomposePlan;
          },
          onCancelled: () => {
            toast('Decomposição cancelada.', 'info');
          },
          onError: (msg) => toast(msg, 'error'),
        },
        streamController.signal,
      );
    } catch (err) {
      if (!closed) toast((err as Error).message, 'error');
    }
    streamController = null;
    if (closed) return;
    busy = false;
    if (gotPlan) {
      applyPlan(gotPlan as DecomposePlan);
      renderPlan();
    } else {
      renderSetup();
    }
  }

  if (opts.initialPlan) {
    renderPlan();
  } else if (opts.initialRunning) {
    void attachRunningDecompose();
  } else {
    renderSetup();
  }
  return { closeSilently };
}
