import { api, ApiError } from '../../api';
import { autoGrow, countPages, h, mount, openModal, toast } from '../../dom';
import { icon } from '../../icons';

export interface DecomposedPart {
  title: string;
  prompt: string;
}

export interface DecomposePlan {
  shared_rules: string;
  parts: DecomposedPart[];
}

export interface DecomposeModalOptions {
  sessionId: string;
  playerInstruction: string;
  /** Quando vindo do modal "Prompt de Origem" de uma página existente. */
  beforePageId?: string;
  /** Quantidade de páginas posteriores que serão descartadas em caso de regeneração intermediária. */
  laterCount?: number;
  onConfirm: (result: { parts: string[]; sharedRules: string }) => void;
}

/**
 * Modal do Decompositor de Prompt: chama o Planejador, permite editar `shared_rules` e cada sub-prompt
 * (além de adicionar/remover partes ou clicar em "Re-fatiar") e confirma a narração em página composta.
 */
export function openDecomposeModal(opts: DecomposeModalOptions): void {
  const { sessionId, playerInstruction, beforePageId, laterCount = 0 } = opts;
  const content = h('div', { class: 'space-y-3' });
  const modal = openModal('Decompor prompt (Página composta)', content);

  let closed = false;
  let busy = false;
  let sharedRules = '';
  let parts: DecomposedPart[] = [];
  let guidanceText = '';

  const originalClose = modal.close;
  modal.close = () => {
    closed = true;
    originalClose();
  };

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
        { class: 'flex justify-end' },
        h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Cancelar'),
      ),
    );
  }

  function renderPlan(): void {
    const rulesTa = autoGrow(
      h('textarea', {
        class: 'input min-h-[4.5rem] w-full font-reading text-sm leading-5',
        rows: '2',
        value: sharedRules,
        disabled: busy,
        placeholder: 'Regras fixas válidas para todas as partes (opcional)…',
        'aria-label': 'Regras fixas da sequência',
      }),
    );
    rulesTa.addEventListener('input', () => {
      sharedRules = rulesTa.value;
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
          const cleaned = parts.map((p) => p.prompt.trim()).filter((p) => p.length > 0);
          if (cleaned.length < 2) {
            toast('Mantenha ao menos 2 partes preenchidas para a página composta.', 'error');
            return;
          }
          modal.close();
          opts.onConfirm({ parts: cleaned, sharedRules: sharedRules.trim() });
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
      laterCount > 0
        ? h(
            'p',
            { class: 'rounded border border-hp-low p-2 text-sm text-hp-low' },
            `Atenção: re-gerar esta página descarta definitivamente ${laterCount === 1 ? 'a página seguinte' : `as ${countPages(laterCount)} seguintes`}. Nada é apagado se alguma parte falhar.`,
          )
        : null,
      h(
        'label',
        { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
        'Regras fixas da sequência (enviadas em todas as partes)',
        rulesTa,
      ),
      h(
        'div',
        { class: 'flex items-center justify-between gap-2' },
        h('span', { class: 'text-xs font-semibold uppercase tracking-wider text-muted' }, `Partes (${parts.length})`),
        addPartBtn,
      ),
      partsList,
      h('div', { class: 'flex flex-wrap items-center gap-2 pt-1' }, guidanceInput, refatiarBtn),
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
    renderLoading(guidance ? 'Re-fatiando o esboço conforme sua orientação…' : 'Analisando o esboço e separando em partes focadas…');
    try {
      const res = await api<DecomposePlan>('POST', `/api/sessions/${sessionId}/narrative/decompose`, {
        player_instruction: playerInstruction,
        ...(guidance ? { guidance } : {}),
        ...(beforePageId ? { before_page_id: beforePageId } : {}),
      });
      if (closed) return;
      sharedRules = res.shared_rules;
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
        modal.close();
      }
    }
  }

  void runDecompose();
}
