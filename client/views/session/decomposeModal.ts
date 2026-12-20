import { api, ApiError, cancelActiveJob, dismissActiveJob, streamActiveJob } from '../../api';
import { autoGrow, countPages, h, mount, openModal, toast } from '../../dom';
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
  onConfirm: (result: { parts: string[]; partTitles: string[]; sharedContext: string }) => void;
}

const TARGET_PART_OPTIONS = ['', '2', '3', '4', '5', '6', '7', '8', '9', '10'] as const;

/**
 * Modal do Decompositor de Prompt:
 * 1) Tela inicial de configuração rápida (seletor "Auto / 2..10" + orientação opcional + botão "Decompor");
 * 2) Revisão do plano retornado pelo Planejador: permite editar `shared_context` e cada sub-prompt,
 *    adicionar/remover partes ou clicar em "Re-fatiar" com o mesmo seletor, e confirma a narração composta.
 */
export function openDecomposeModal(opts: DecomposeModalOptions): void {
  const { sessionId, playerInstruction, beforePageId, laterCount = 0 } = opts;
  const content = h('div', { class: 'space-y-3' });
  const modal = openModal('Decompor prompt (Página composta)', content);

  let closed = false;
  let busy = false;
  let hasServerResult = Boolean(opts.initialPlan);
  let sharedContext = opts.initialPlan?.shared_context ?? '';
  let parts: DecomposedPart[] = opts.initialPlan
    ? opts.initialPlan.parts.map((p) => ({ title: p.title, prompt: p.prompt }))
    : [];
  let guidanceText = opts.initialGuidance ?? '';
  let targetPartsValue = opts.initialTargetParts ? String(opts.initialTargetParts) : ''; // '' = Auto, '2'..'10' = número fixo
  let streamController: AbortController | null = null;

  const originalClose = modal.close;
  modal.close = () => {
    closed = true;
    streamController?.abort();
    streamController = null;
    if (hasServerResult) {
      hasServerResult = false;
      void dismissActiveJob(sessionId).catch(() => undefined);
    }
    originalClose();
  };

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
  }

  function renderPlan(): void {
    const contextTa = autoGrow(
      h('textarea', {
        class: 'input min-h-[4.5rem] w-full font-reading text-sm leading-5',
        rows: '2',
        value: sharedContext,
        disabled: busy,
        placeholder: 'Contexto factual do esboço que se aplica a todas as partes (opcional)…',
        'aria-label': 'Contexto compartilhado da sequência',
      }),
    );
    contextTa.addEventListener('input', () => {
      sharedContext = contextTa.value;
    });

    const partsList = h(
      'div',
      { class: 'space-y-2.5' },
      ...parts.map((part, idx) => {
        const ta = autoGrow(
          h('textarea', {
            class: 'input min-h-[5.5rem] w-full font-reading text-sm leading-6',
            rows: '3',
            value: part.prompt,
            disabled: busy,
            placeholder: `Descreva os acontecimentos da Parte ${idx + 1}…`,
            'aria-label': `Sub-prompt da Parte ${idx + 1}`,
          }),
        );
        ta.addEventListener('input', () => {
          part.prompt = ta.value;
        });

        const removeBtn =
          parts.length > 2
            ? h(
                'button',
                {
                  class: 'btn btn-danger px-2 py-0.5 text-xs',
                  type: 'button',
                  disabled: busy,
                  'aria-label': `Remover Parte ${idx + 1}`,
                  onClick: () => {
                    parts.splice(idx, 1);
                    renderPlan();
                  },
                },
                'Remover',
              )
            : null;

        return h(
          'div',
          { class: 'space-y-1.5 rounded border border-line bg-main p-3', 'data-decompose-part': String(idx + 1) },
          h(
            'div',
            { class: 'flex items-center justify-between gap-2' },
            h(
              'span',
              { class: 'font-display text-xs uppercase tracking-wider text-accent' },
              `Parte ${idx + 1} de ${parts.length}${part.title ? ` — ${part.title}` : ''}`,
            ),
            removeBtn,
          ),
          ta,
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
                parts.push({ title: `Parte ${parts.length + 1}`, prompt: '' });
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

    const refatiarBtn = h(
      'button',
      {
        class: 'btn whitespace-nowrap text-xs',
        type: 'button',
        disabled: busy,
        onClick: () => void runDecompose(guidanceText.trim() || undefined),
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
          // A confirmação inicia um novo job que já substitui o resultado retido no servidor;
          // evita um DELETE /active-job concorrente e desnecessário.
          hasServerResult = false;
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
        'Revise os sub-prompts abaixo. Cada parte será narrada em sequência (com cache ativo no lote) e consolidada em uma única página, preservando o seu prompt original.',
      ),
      buildLaterWarning(),
      h(
        'label',
        { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
        'Contexto compartilhado (enviado em todas as partes)',
        contextTa,
      ),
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
        h('button', { class: 'btn', type: 'button', disabled: busy, onClick: () => modal.close() }, 'Cancelar'),
        confirmBtn,
      ),
    );
  }

  async function runDecompose(guidance?: string): Promise<void> {
    if (busy) return;
    busy = true;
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
      });
      if (closed) return;
      hasServerResult = true;
      sharedContext = res.shared_context;
      parts = res.parts.map((p) => ({ title: p.title, prompt: p.prompt }));
      busy = false;
      renderPlan();
    } catch (err) {
      if (closed) return;
      busy = false;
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
      const plan = gotPlan as DecomposePlan;
      hasServerResult = true;
      sharedContext = plan.shared_context;
      parts = plan.parts.map((p) => ({ title: p.title, prompt: p.prompt }));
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
}
