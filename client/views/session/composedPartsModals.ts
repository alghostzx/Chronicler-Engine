import { api, type Page, type PagePart, type PagePartsResponse } from '../../api';
import { autoGrow, countPages, h, mount, openModal, toast } from '../../dom';
import { icon } from '../../icons';

/**
 * Modal de edição direta do texto de uma página composta em formato de acordeão por sub-parte.
 * Ao salvar, envia apenas as partes alteradas em `PUT /api/narrative/pages/:id/parts`,
 * reconstruindo `generated_text` sem tocar nas páginas posteriores.
 */
export function openEditPartsModal(page: Page, onSaved: (updated: Page) => void): void {
  const content = h('div', { class: 'space-y-3' });
  const modal = openModal(`Editar texto por partes — Página ${page.order_index}`, content, { full: true });

  let closed = false;
  let saving = false;
  let parts: PagePart[] = [];
  const drafts = new Map<string, string>();
  const expanded = new Set<string>();

  const origClose = modal.close;
  modal.close = () => {
    closed = true;
    origClose();
  };

  function renderLoading(): void {
    content.replaceChildren(
      h(
        'div',
        { class: 'flex items-center gap-2 py-6 text-sm text-accent', 'aria-live': 'polite' },
        icon('loader', 16),
        h('span', null, 'Carregando partes da página…'),
      ),
    );
  }

  function render(): void {
    const changed = parts.filter((p) => (drafts.get(p.id) ?? p.generated_text).trim() !== p.generated_text.trim());

    const list = h(
      'div',
      { class: 'space-y-2' },
      ...parts.map((part) => {
        const current = drafts.get(part.id) ?? part.generated_text;
        const isEdited = current.trim() !== part.generated_text.trim();
        const isOpen = expanded.has(part.id);

        const headerBtn = h(
          'button',
          {
            type: 'button',
            class: 'flex w-full items-center justify-between gap-2 text-left',
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-label': isOpen ? `Recolher Parte ${part.part_index}` : `Inspecionar Parte ${part.part_index}`,
            'data-edit-part-toggle': String(part.part_index),
            onClick: () => {
              if (expanded.has(part.id)) expanded.delete(part.id);
              else expanded.add(part.id);
              render();
            },
          },
          h(
            'div',
            { class: 'flex min-w-0 flex-1 flex-wrap items-center gap-2' },
            h(
              'span',
              { class: 'font-display text-xs uppercase tracking-wider text-accent' },
              `Parte ${part.part_index} de ${parts.length}${part.title ? ` — ${part.title}` : ''}`,
            ),
            isEdited
              ? h('span', { class: 'rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent' }, 'Editada')
              : null,
          ),
          h(
            'span',
            { class: 'btn shrink-0 px-2 py-1 text-xs' },
            icon(isOpen ? 'zoomOut' : 'zoomIn', 14),
          ),
        );

        let body: HTMLElement | null = null;
        if (isOpen) {
          const ta = autoGrow(
            h('textarea', {
              class: 'input mt-2 min-h-[12rem] w-full font-reading text-sm leading-6',
              rows: '8',
              value: current,
              disabled: saving,
              'aria-label': `Texto da Parte ${part.part_index}`,
              'data-edit-part-text': String(part.part_index),
            }),
          );
          ta.addEventListener('input', () => {
            drafts.set(part.id, ta.value);
          });
          body = ta;
        }

        return h(
          'div',
          { class: 'rounded border border-line bg-main p-3', 'data-edit-part': String(part.part_index) },
          headerBtn,
          body,
        );
      }),
    );

    const saveBtn = h(
      'button',
      {
        class: 'btn btn-primary',
        type: 'button',
        disabled: saving,
        'data-edit-parts-save': 'true',
        onClick: async () => {
          const updates = parts
            .map((p) => ({ id: p.id, generated_text: (drafts.get(p.id) ?? p.generated_text).trim(), orig: p.generated_text.trim() }))
            .filter((u) => u.generated_text !== u.orig);
          if (updates.length === 0) {
            modal.close();
            return;
          }
          if (updates.some((u) => u.generated_text.length === 0)) {
            toast('O texto de nenhuma parte pode ficar vazio.', 'error');
            return;
          }
          saving = true;
          render();
          try {
            const res = await api<{ page: Page; parts: PagePart[] }>('PUT', `/api/narrative/pages/${page.id}/parts`, {
              parts: updates.map(({ id, generated_text }) => ({ id, generated_text })),
            });
            if (closed) return;
            modal.close();
            toast('Partes da página atualizadas.', 'success');
            onSaved(res.page);
          } catch (err) {
            if (closed) return;
            saving = false;
            toast((err as Error).message, 'error');
            render();
          }
        },
      },
      icon('check', 15),
      saving ? 'Salvando…' : changed.length > 0 ? `Salvar alterações (${changed.length})` : 'Salvar alterações',
    );

    mount(
      content,
      h(
        'p',
        { class: 'text-sm text-muted' },
        'Clique em uma parte para expandir e editar seu texto. As páginas posteriores não são afetadas.',
      ),
      list,
      h(
        'div',
        { class: 'flex flex-wrap justify-end gap-2 border-t border-line pt-3' },
        h('button', { class: 'btn', type: 'button', disabled: saving, onClick: () => modal.close() }, 'Cancelar'),
        saveBtn,
      ),
    );
  }

  renderLoading();
  void api<PagePartsResponse>('GET', `/api/narrative/pages/${page.id}/parts`)
    .then((res) => {
      if (closed) return;
      parts = res.parts;
      for (const p of parts) drafts.set(p.id, p.generated_text);
      render();
    })
    .catch((err) => {
      if (closed) return;
      toast((err as Error).message, 'error');
      modal.close();
    });
}

export interface ComposedPromptModalCallbacks {
  onRegenerateNormal: (instruction: string, confirmTruncate: boolean) => void;
  onDecompose: (instruction: string) => void;
  onCascade: (params: {
    instruction: string;
    parts: string[];
    partTitles: string[];
    sharedContext: string;
    startPartIndex: number;
    confirmTruncate: boolean;
  }) => void;
}

interface EditableSubPrompt {
  key: number;
  origId?: string;
  title: string;
  prompt: string;
}

/**
 * Calcula automaticamente o índice (1-based) da primeira parte alterada para a regeneração em cascata.
 * Retorna `curr.length + 1` quando o usuário apenas removeu partes finais sem alterar nenhuma anterior.
 */
export function detectCascadeStartIndex(
  origSharedContext: string,
  currSharedContext: string,
  origParts: { prompt: string }[],
  currParts: { prompt: string }[],
): { startIndex: number; isTruncateOnly: boolean; hasChanges: boolean } {
  if (origSharedContext.trim() !== currSharedContext.trim()) {
    return { startIndex: 1, isTruncateOnly: false, hasChanges: true };
  }
  const common = Math.min(origParts.length, currParts.length);
  for (let i = 0; i < common; i++) {
    if (origParts[i]!.prompt.trim() !== currParts[i]!.prompt.trim()) {
      return { startIndex: i + 1, isTruncateOnly: false, hasChanges: true };
    }
  }
  if (currParts.length > origParts.length) {
    return { startIndex: origParts.length + 1, isTruncateOnly: false, hasChanges: true };
  }
  if (currParts.length < origParts.length) {
    return { startIndex: currParts.length + 1, isTruncateOnly: true, hasChanges: true };
  }
  return { startIndex: 1, isTruncateOnly: false, hasChanges: false };
}

/**
 * Modal "Prompt de Origem" para páginas compostas, com duas abas:
 *  - Aba 1 ("Prompt Original"): edita o prompt primário longo, re-gera como página simples ou re-decompõe;
 *  - Aba 2 ("Sub-prompts"): edita `shared_context` e sub-prompts salvos, com detecção automática de cascata
 *    e botão "Re-gerar daqui" por parte.
 */
export function openComposedPromptModal(
  page: Page,
  later: number,
  cbs: ComposedPromptModalCallbacks,
): void {
  const content = h('div', { class: 'space-y-3' });
  const modal = openModal('Prompt de Origem', content, { full: true });

  let closed = false;
  let activeTab: 'original' | 'parts' = 'original';
  let originalInstruction = page.player_instruction ?? '';

  let loadingParts = true;
  let loadError: string | null = null;
  let nextKey = 1;
  let origSharedContext = '';
  let sharedContext = '';
  let sharedExpanded = false;
  let origParts: PagePart[] = [];
  let subPrompts: EditableSubPrompt[] = [];
  const expandedSubPrompts = new Set<number>();

  const origClose = modal.close;
  modal.close = () => {
    closed = true;
    origClose();
  };

  function buildLaterWarning(): HTMLElement | null {
    if (later <= 0) return null;
    return h(
      'p',
      { class: 'rounded border border-hp-low p-2 text-sm text-hp-low' },
      `Atenção: re-gerar esta página descarta definitivamente ${later === 1 ? 'a página seguinte' : `as ${countPages(later)} seguintes`}, pois a história posterior deixaria de fazer sentido. O texto atual só é substituído se a geração der certo.`,
    );
  }

  function triggerCascade(forcedStartIndex?: number): void {
    const valid = subPrompts
      .map((p, idx) => ({
        title: p.title.trim() || `Parte ${idx + 1}`,
        prompt: p.prompt.trim(),
      }))
      .filter((p) => p.prompt.length > 0);
    if (valid.length < 2) {
      toast('Mantenha ao menos 2 sub-prompts preenchidos.', 'error');
      return;
    }
    const auto = detectCascadeStartIndex(origSharedContext, sharedContext, origParts, valid);
    // Se o usuário clicou em "Re-gerar daqui" na Parte K, mas uma parte anterior (ou shared_context) já foi alterada,
    // respeitamos o menor índice para não descartar alterações anteriores silenciosamente.
    const startPartIndex =
      forcedStartIndex !== undefined
        ? auto.hasChanges
          ? Math.min(forcedStartIndex, auto.startIndex)
          : forcedStartIndex
        : auto.startIndex;
    const instruction = originalInstruction.trim() || page.player_instruction?.trim() || valid[0]!.prompt;
    modal.close();
    cbs.onCascade({
      instruction,
      parts: valid.map((p) => p.prompt),
      partTitles: valid.map((p) => p.title),
      sharedContext: sharedContext.trim(),
      startPartIndex,
      confirmTruncate: later > 0,
    });
  }

  function renderTabs(): HTMLElement {
    const partsLabel = loadingParts
      ? `Sub-prompts (${page.parts_count ?? '…'})`
      : `Sub-prompts (${subPrompts.length})`;
    const tabBtn = (id: 'original' | 'parts', label: string) =>
      h(
        'button',
        {
          type: 'button',
          class: `px-3 py-1.5 text-xs font-semibold uppercase tracking-wider border-b-2 transition-colors ${
            activeTab === id
              ? 'border-accent text-accent'
              : 'border-transparent text-muted hover:text-ink'
          }`,
          'data-prompt-tab': id,
          'aria-selected': activeTab === id ? 'true' : 'false',
          onClick: () => {
            activeTab = id;
            render();
          },
        },
        label,
      );
    return h(
      'div',
      { class: 'flex gap-2 border-b border-line', role: 'tablist' },
      tabBtn('original', 'Prompt Original'),
      tabBtn('parts', partsLabel),
    );
  }

  function renderOriginalTab(): HTMLElement {
    const ta = autoGrow(
      h('textarea', {
        class: 'composer-ta min-h-[8rem] font-reading',
        'aria-label': 'Instrução do jogador',
        value: originalInstruction,
        placeholder: 'Descreva o que deve acontecer neste trecho…',
      }),
    );
    ta.addEventListener('input', () => {
      originalInstruction = ta.value;
    });

    const goLabel = later > 0 ? `Re-gerar e descartar ${countPages(later)}` : 'Re-gerar';
    const go = h(
      'button',
      {
        class: `btn btn-primary h-10 sm:h-9 px-3 py-0 text-xs sm:text-sm ${later > 0 ? 'btn-danger' : ''}`,
        type: 'button',
        'aria-label': goLabel,
        onClick: () => {
          const instruction = ta.value.trim();
          if (instruction === '') {
            toast('Informe a instrução do jogador.', 'error');
            return;
          }
          modal.close();
          cbs.onRegenerateNormal(instruction, later > 0);
        },
      },
      icon('refresh', 15),
      later > 0 ? `Re-gerar (-${countPages(later)})` : 'Re-gerar',
    );

    const decomposeBtn = h(
      'button',
      {
        class: 'btn tip tip-up tip-end h-10 sm:h-9 px-3 py-0 text-xs sm:text-sm',
        type: 'button',
        'aria-label': 'Decompor prompt em partes',
        'data-tip': 'Re-decompor este prompt do zero em novas partes',
        onClick: () => {
          const instruction = ta.value.trim();
          if (instruction === '') {
            toast('Informe a instrução do jogador.', 'error');
            return;
          }
          modal.close();
          cbs.onDecompose(instruction);
        },
      },
      icon('layers', 15),
      'Decompor',
    );

    return h(
      'div',
      { class: 'space-y-3' },
      h(
        'p',
        { class: 'text-sm text-muted' },
        'Prompt longo original usado na decomposição. Você pode re-decompô-lo do zero ou re-gerá-lo como uma página simples.',
      ),
      buildLaterWarning(),
      h(
        'div',
        { class: 'composer' },
        ta,
        h(
          'div',
          { class: 'composer-bar composer-bar-sep' },
          h(
            'button',
            {
              class: 'btn tip tip-up tip-start h-10 w-10 sm:h-9 sm:w-9 p-0',
              type: 'button',
              'aria-label': 'Cancelar',
              'data-tip': 'Cancelar',
              onClick: () => modal.close(),
            },
            icon('close', 16),
          ),
          h('div', { class: 'flex items-center gap-2' }, decomposeBtn, go),
        ),
      ),
    );
  }

  function renderPartsTab(): HTMLElement {
    if (loadingParts) {
      return h(
        'div',
        { class: 'flex items-center gap-2 py-6 text-sm text-accent', 'aria-live': 'polite' },
        icon('loader', 16),
        h('span', null, 'Carregando sub-prompts salvos…'),
      );
    }
    if (loadError) {
      return h('p', { class: 'text-sm text-hp-low' }, loadError);
    }

    const updateMainButton = () => {
      const auto = detectCascadeStartIndex(origSharedContext, sharedContext, origParts, subPrompts);
      const countToRegen = Math.max(0, subPrompts.length - auto.startIndex + 1);
      let label: string;
      if (auto.isTruncateOnly) {
        label = later > 0 ? `Remover partes finais (-${countPages(later)})` : 'Remover partes finais';
      } else if (auto.hasChanges) {
        const partWord = countToRegen === 1 ? '1 parte' : `${countToRegen} partes`;
        label = `Re-gerar a partir da Parte ${auto.startIndex} (${partWord}${later > 0 ? `, -${countPages(later)}` : ''})`;
      } else {
        label = `Re-gerar todas as partes (${subPrompts.length} partes${later > 0 ? `, -${countPages(later)}` : ''})`;
      }
      mainBtnLabel.textContent = label;
    };

    let sharedBody: HTMLElement | null = null;
    if (sharedExpanded) {
      const sharedTa = autoGrow(
        h('textarea', {
          class: 'input mt-2 min-h-[6rem] w-full font-reading text-sm leading-6',
          rows: '3',
          value: sharedContext,
          placeholder: 'Contexto factual que se aplica a todas as partes (alterar re-gera a partir da Parte 1)…',
          'aria-label': 'Contexto compartilhado da sequência',
        }),
      );
      sharedTa.addEventListener('input', () => {
        sharedContext = sharedTa.value;
        updateMainButton();
      });
      sharedBody = sharedTa;
    }

    const sharedCard = h(
      'div',
      { class: 'rounded border border-line bg-main p-3', 'data-subprompt-shared': 'true' },
      h(
        'button',
        {
          type: 'button',
          class: 'flex w-full items-center justify-between gap-2 text-left',
          'aria-expanded': sharedExpanded ? 'true' : 'false',
          'aria-label': sharedExpanded ? 'Recolher contexto compartilhado' : 'Inspecionar contexto compartilhado',
          'data-subprompt-shared-toggle': 'true',
          onClick: () => {
            sharedExpanded = !sharedExpanded;
            render();
          },
        },
        h(
          'span',
          { class: 'font-display text-xs uppercase tracking-wider text-muted' },
          `Contexto compartilhado${sharedContext.trim() ? '' : ' (vazio)'} — alterar re-gera desde a Parte 1`,
        ),
        h(
          'span',
          { class: 'btn shrink-0 px-2 py-1 text-xs' },
          icon(sharedExpanded ? 'zoomOut' : 'zoomIn', 14),
        ),
      ),
      sharedBody,
    );

    const list = h(
      'div',
      { class: 'space-y-2' },
      ...subPrompts.map((part, idx) => {
        const partNum = idx + 1;
        const isOpen = expandedSubPrompts.has(part.key);

        let body: HTMLElement | null = null;
        if (isOpen) {
          const ta = autoGrow(
            h('textarea', {
              class: 'input mt-2 min-h-[7rem] w-full font-reading text-sm leading-6',
              rows: '4',
              value: part.prompt,
              placeholder: `Sub-prompt da Parte ${partNum}…`,
              'aria-label': `Sub-prompt da Parte ${partNum}`,
            }),
          );
          ta.addEventListener('input', () => {
            part.prompt = ta.value;
            updateMainButton();
          });
          body = ta;
        }

        const togglePart = () => {
          if (expandedSubPrompts.has(part.key)) expandedSubPrompts.delete(part.key);
          else expandedSubPrompts.add(part.key);
          render();
        };

        const zoomBtn = h(
          'button',
          {
            class: 'btn px-2 py-1 text-xs',
            type: 'button',
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-label': isOpen ? `Recolher Parte ${partNum}` : `Inspecionar Parte ${partNum}`,
            'data-subprompt-toggle': String(partNum),
            onClick: togglePart,
          },
          icon(isOpen ? 'zoomOut' : 'zoomIn', 14),
        );

        const regenHereBtn = h(
          'button',
          {
            class: 'btn px-2 py-1 text-xs',
            type: 'button',
            'data-cascade-from': String(partNum),
            title: `Preservar Partes 1..${partNum - 1} e re-gerar a partir da Parte ${partNum}`,
            onClick: () => triggerCascade(partNum),
          },
          icon('refresh', 12),
          'Re-gerar daqui',
        );

        const removeBtn =
          subPrompts.length > 2
            ? h(
                'button',
                {
                  class: 'btn btn-danger px-2 py-1 text-xs',
                  type: 'button',
                  'aria-label': `Remover Parte ${partNum}`,
                  onClick: () => {
                    expandedSubPrompts.delete(part.key);
                    subPrompts.splice(idx, 1);
                    render();
                  },
                },
                'Remover',
              )
            : null;

        return h(
          'div',
          { class: 'rounded border border-line bg-main p-3', 'data-subprompt-part': String(partNum) },
          h(
            'div',
            { class: 'flex flex-wrap items-center justify-between gap-2' },
            h(
              'button',
              {
                type: 'button',
                class: 'min-w-0 flex-1 text-left font-display text-xs uppercase tracking-wider text-accent hover:underline',
                'aria-expanded': isOpen ? 'true' : 'false',
                onClick: togglePart,
              },
              `Parte ${partNum} de ${subPrompts.length}${part.title ? ` — ${part.title}` : ''}`,
            ),
            h('div', { class: 'flex shrink-0 items-center gap-1.5' }, zoomBtn, regenHereBtn, removeBtn),
          ),
          body,
        );
      }),
    );

    const addBtn =
      subPrompts.length < 12
        ? h(
            'button',
            {
              class: 'btn px-2.5 py-1 text-xs',
              type: 'button',
              onClick: () => {
                const key = nextKey++;
                subPrompts.push({ key, title: `Parte ${subPrompts.length + 1}`, prompt: '' });
                expandedSubPrompts.add(key);
                render();
              },
            },
            '+ Parte',
          )
        : null;

    const mainBtnLabel = h('span', null, '');
    updateMainButton();

    const mainBtn = h(
      'button',
      {
        class: `btn btn-primary ${later > 0 ? 'btn-danger' : ''}`,
        type: 'button',
        'data-cascade-confirm': 'true',
        onClick: () => triggerCascade(),
      },
      icon('layers', 15),
      mainBtnLabel,
    );

    return h(
      'div',
      { class: 'space-y-3' },
      h(
        'p',
        { class: 'text-sm text-muted' },
        'Clique na lupa ou no título para inspecionar e editar um sub-prompt. Editar re-gera em cascata preservando as partes anteriores e descartando páginas posteriores.',
      ),
      buildLaterWarning(),
      sharedCard,
      h(
        'div',
        { class: 'flex items-center justify-between gap-2' },
        h('span', { class: 'text-xs font-semibold uppercase tracking-wider text-muted' }, `Sub-prompts (${subPrompts.length})`),
        addBtn,
      ),
      list,
      h(
        'div',
        { class: 'flex flex-wrap justify-end gap-2 border-t border-line pt-3' },
        h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Cancelar'),
        mainBtn,
      ),
    );
  }

  function render(): void {
    mount(content, renderTabs(), activeTab === 'original' ? renderOriginalTab() : renderPartsTab());
  }

  render();
  void api<PagePartsResponse>('GET', `/api/narrative/pages/${page.id}/parts`)
    .then((res) => {
      if (closed) return;
      loadingParts = false;
      origSharedContext = res.shared_context;
      sharedContext = res.shared_context;
      origParts = res.parts;
      subPrompts = res.parts.map((p) => ({ key: nextKey++, origId: p.id, title: p.title, prompt: p.prompt }));
      render();
    })
    .catch((err) => {
      if (closed) return;
      loadingParts = false;
      loadError = (err as Error).message;
      render();
    });
}
