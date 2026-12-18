import type { Page, SessionDetail } from '../../api';
import { downloadStoryMarkdown, type ExportScope } from '../../download';
import { autoGrow, countPages, h, openModal, toast } from '../../dom';
import { icon } from '../../icons';

export function openExportModal(sessionId: string, detail: SessionDetail): void {
  const archived = detail.archives.reduce((n, x) => n + (x.covered_page_end_index - x.covered_page_start_index + 1), 0);
  const active = detail.pages.length;
  const scopes: { id: ExportScope; label: string; hint: string; disabled?: boolean }[] = [
    { id: 'all', label: 'Crônica completa', hint: `${countPages(active + archived)} (Tome e volumes)` },
    { id: 'active', label: 'Só o que está no Tome', hint: countPages(active) },
    {
      id: 'archived',
      label: 'Só as páginas já em volumes',
      hint: archived > 0 ? countPages(archived) : 'nenhum volume ainda',
      disabled: archived === 0,
    },
  ];
  const radios = scopes.map((s) =>
    h(
      'label',
      { class: `flex items-center text-sm ${s.disabled ? 'text-muted' : 'text-ink'}` },
      h('input', { type: 'radio', name: 'export-scope', value: s.id, class: 'mr-2', checked: s.id === 'all', disabled: s.disabled }),
      h('span', null, s.label, h('span', { class: 'ml-2 text-xs text-muted' }, s.hint)),
    ),
  );
  const withContext = h('input', { type: 'checkbox', id: 'export-context', class: 'mr-2' });
  const go = h('button', { class: 'btn btn-primary', type: 'button' }, 'Baixar arquivo .md');
  const modal = openModal(
    'Salvar crônica em Markdown',
    h(
      'div',
      { class: 'space-y-3' },
      h(
        'p',
        { class: 'text-sm text-muted' },
        'O arquivo contém o título e a prosa das páginas, separadas por “---”. As páginas já resumidas em volumes continuam disponíveis. Suas instruções (prompts) não são incluídas.',
      ),
      h('fieldset', { class: 'space-y-1' }, h('legend', { class: 'label' }, 'O que salvar'), ...radios),
      h('label', { class: 'flex items-center text-sm text-ink', for: 'export-context' }, withContext, 'Incluir o mundo, os personagens e as sinopses dos volumes'),
      h('div', { class: 'flex justify-end gap-2' }, h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Cancelar'), go),
    ),
  );
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const chosen = modal.body.querySelector<HTMLInputElement>('input[name="export-scope"]:checked');
      const scope = (chosen?.value ?? 'all') as ExportScope;
      const name = await downloadStoryMarkdown(sessionId, { includeContext: withContext.checked, scope });
      toast(`Arquivo “${name}” gerado.`, 'success');
      modal.close();
    } catch (err) {
      go.disabled = false;
      toast((err as Error).message, 'error');
    }
  });
}

export function openRegenerateModal(
  page: Page,
  later: number,
  onConfirm: (instruction: string, confirmTruncate: boolean) => void,
  onDecompose?: (instruction: string) => void,
): void {
  const ta = autoGrow(
    h('textarea', {
      class: 'composer-ta min-h-[8rem] font-reading',
      'aria-label': 'Instrução do jogador',
      value: page.player_instruction ?? '',
      placeholder: 'Descreva o que deve acontecer neste trecho…',
    }),
  );
  const goLabel = later > 0 ? `Re-gerar e descartar ${countPages(later)}` : 'Re-gerar';
  const go = h(
    'button',
    {
      class: `btn btn-primary h-10 sm:h-9 px-3 py-0 text-xs sm:text-sm ${later > 0 ? 'btn-danger' : ''}`,
      type: 'button',
      'aria-label': goLabel,
    },
    icon('refresh', 15),
    later > 0 ? `Re-gerar (-${countPages(later)})` : 'Re-gerar',
  );
  const decomposeBtn = onDecompose
    ? h(
        'button',
        {
          class: 'btn tip tip-up tip-end h-10 sm:h-9 px-3 py-0 text-xs sm:text-sm',
          type: 'button',
          'aria-label': 'Decompor prompt em partes',
          'data-tip': 'Dividir este prompt em partes (página composta)',
        },
        icon('layers', 15),
        'Decompor',
      )
    : null;
  const modal = openModal(
    'Prompt de Origem',
    h(
      'div',
      { class: 'space-y-3' },
      h('p', { class: 'text-sm text-muted' }, 'Esta é a instrução que originou a página. Edite-a (se quiser) e peça ao Narrador para reescrevê-la.'),
      later > 0
        ? h(
            'p',
            { class: 'rounded border border-hp-low p-2 text-sm text-hp-low' },
            `Atenção: re-gerar esta página descarta definitivamente ${later === 1 ? 'a página seguinte' : `as ${countPages(later)} seguintes`}, pois a história posterior deixaria de fazer sentido. O texto atual só é substituído se a geração der certo.`,
          )
        : null,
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
    ),
  );
  decomposeBtn?.addEventListener('click', () => {
    const instruction = ta.value.trim();
    if (instruction === '') {
      toast('Informe a instrução do jogador.', 'error');
      return;
    }
    modal.close();
    onDecompose?.(instruction);
  });
  go.addEventListener('click', () => {
    const instruction = ta.value.trim();
    if (instruction === '') {
      toast('Informe a instrução do jogador.', 'error');
      return;
    }
    modal.close();
    onConfirm(instruction, later > 0);
  });
}
