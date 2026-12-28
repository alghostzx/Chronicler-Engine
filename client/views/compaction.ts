import {
  api,
  ApiError,
  cancelActiveJob,
  deletePendingWork,
  savePendingWork,
  streamActiveJob,
  type CompactionPreview,
  type Page,
  type PendingCompactionPayload,
} from '../api';
import { confirmModal, focusFieldOnDesktop, h, openModal, toast } from '../dom';
import { icon } from '../icons';

/** Calcula a página limite sugerida (~75% do peso em caracteres, preservando ao menos a última página). */
export function suggestCompactionEndIndex(pages: Pick<Page, 'order_index' | 'generated_text'>[]): number {
  const total = pages.reduce((sum, p) => sum + p.generated_text.length, 0);
  const limit = total * 0.75;
  let cumulative = 0;
  let cut = 0;
  for (const p of pages) {
    cumulative += p.generated_text.length;
    if (cumulative > limit) break;
    cut++;
  }
  cut = Math.min(Math.max(cut, 1), pages.length - 1);
  return pages[cut - 1]!.order_index;
}

/**
 * Fluxo de compactação (docs/narrador.md#compactação-livro-de-crônicas): o autor escolhe até qual página compactar (pré-selecionada em
 * ~75% do peso), gera a minuta da sinopse sob demanda (nada é gravado), revisa/edita e só então consolida.
 * Resolve `true` se a crônica foi compactada.
 */
export async function openCompaction(
  sessionId: string,
  activePages: Page[],
  nextVolumeNumber = 1,
  resume?: {
    initialPreview?: PendingCompactionPayload;
    initialRunning?: boolean;
    coveredPageEndIndex?: number;
    expectedLastPageId?: string | null;
    onDiscarded?: () => void;
    onStaleState?: () => void;
  },
): Promise<boolean> {
  const sorted = [...activePages].sort((a, b) => a.order_index - b.order_index);
  if (sorted.length < 2) {
    toast('É preciso ao menos 2 páginas ativas para compactar a crônica.', 'error');
    return false;
  }

  const suggestedEnd = suggestCompactionEndIndex(sorted);
  const candidates = sorted.slice(0, -1);

  return new Promise((resolve) => {
    let committed = false;
    let closed = false;
    let discarded = false;
    let dirty = false;
    let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
    let currentPreview: PendingCompactionPayload | null = resume?.initialPreview ?? null;
    let generating = false;
    let streamController: AbortController | null = null;

    const select = h(
      'select',
      { class: 'input', 'aria-label': 'Compactar até a página' },
      ...candidates.map((page, idx) => {
        const toArchive = idx + 1;
        const toKeep = sorted.length - toArchive;
        const clean = page.generated_text.replace(/\s+/g, ' ').trim();
        const snippet = clean.slice(0, 48) + (clean.length > 48 ? '…' : '');
        const tag = page.order_index === suggestedEnd ? ' · sugerido (~75%)' : '';
        return h(
          'option',
          { value: String(page.order_index) },
          `Até a Página ${page.order_index} (${toArchive} ${toArchive === 1 ? 'página' : 'páginas'}, mantém ${toKeep}${tag}) — “${snippet}”`,
        );
      }),
    );
    select.value = String(suggestedEnd);

    const titleInput = h('input', {
      type: 'text',
      class: 'input',
      maxlength: '160',
      placeholder: 'Ex.: O arco do trem (opcional)',
      'aria-label': 'Título do volume',
    });

    const summaryInfo = h('p', { class: 'text-sm text-muted' });
    const statusArea = h('div', { class: 'space-y-2' });
    const ta = h('textarea', {
      class: 'composer-ta min-h-[40vh] font-reading text-sm leading-6',
      'aria-label': 'Sinopse da crônica',
    });

    const generateBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Gerar minuta');
    const refineBtn = h(
      'button',
      {
        class: 'btn tip tip-up tip-start hidden h-10 sm:h-9 px-3 py-0 text-xs sm:text-sm',
        type: 'button',
        'aria-label': 'Revisar e enriquecer',
        'data-tip': 'Auditar contra o texto original e enriquecer',
      },
      icon('sparkles', 15),
      'Revisar',
    );
    const commitBtn = h(
      'button',
      {
        class: 'btn btn-primary hidden h-10 sm:h-9 px-3 py-0 text-xs sm:text-sm',
        type: 'button',
        'aria-label': `Consolidar Volume ${nextVolumeNumber}`,
      },
      icon('check', 15),
      `Consolidar Volume ${nextVolumeNumber}`,
    );
    const synopsisComposer = h(
      'div',
      { class: 'composer' },
      ta,
      h('div', { class: 'composer-bar composer-bar-sep' }, refineBtn, commitBtn),
    );

    const cancelAutosave = (): void => {
      if (autosaveTimer !== null) {
        clearTimeout(autosaveTimer);
        autosaveTimer = null;
      }
    };

    const flushAutosave = (keepalive = false): void => {
      cancelAutosave();
      if (!dirty || discarded || committed || !currentPreview) return;
      dirty = false;
      const payload: PendingCompactionPayload = {
        ...currentPreview,
        ...(titleInput.value.trim() ? { title: titleInput.value.trim() } : { title: '' }),
        summary_text: ta.value,
      };
      void savePendingWork(sessionId, 'compaction', payload, { keepalive }).catch(() => undefined);
    };

    const scheduleAutosave = (): void => {
      if (discarded || committed || !currentPreview) return;
      dirty = true;
      cancelAutosave();
      autosaveTimer = setTimeout(() => {
        autosaveTimer = null;
        flushAutosave(false);
      }, 600);
    };

    const onPageHide = (): void => flushAutosave(true);
    if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

    ta.addEventListener('input', scheduleAutosave);
    titleInput.addEventListener('input', scheduleAutosave);

    const modal = openModal('Compactar Crônica', h('div'), {
      wide: true,
      onClose: () => {
        closed = true;
        streamController?.abort();
        streamController = null;
        if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
        flushAutosave(true);
        resolve(committed);
      },
    });

    async function handleCancelCompaction(): Promise<void> {
      if (currentPreview && !committed) {
        const ok = await confirmModal(
          'Descartar sinopse?',
          'A sinopse gerada pela IA e suas edições serão apagadas permanentemente.',
          { confirmLabel: 'Descartar', danger: true },
        );
        if (!ok) return;
        discarded = true;
        dirty = false;
        cancelAutosave();
        void deletePendingWork(sessionId, 'compaction').catch(() => undefined);
        resume?.onDiscarded?.();
      }
      modal.close();
    }

    const updateSummaryInfo = () => {
      const endOrder = Number(select.value);
      const cut = sorted.findIndex((p) => p.order_index === endOrder) + 1;
      const toArchive = Math.max(1, cut);
      const toKeep = sorted.length - toArchive;
      const startOrder = sorted[0]!.order_index;
      const vol = currentPreview?.next_volume_number ?? nextVolumeNumber;
      const rangeText =
        toArchive === 1
          ? `A Página ${startOrder} vira o Volume ${vol}`
          : `${toArchive} páginas antigas (${startOrder} a ${endOrder}) viram o Volume ${vol}`;
      const keepText =
        toKeep === 1
          ? 'a página mais recente permanece intacta no Tome.'
          : `as ${toKeep} mais recentes permanecem intactas no Tome.`;
      summaryInfo.textContent = `${rangeText}; ${keepText}`;

      if (currentPreview) {
        const matches = currentPreview.covered_page_end_index === endOrder;
        commitBtn.disabled = generating || !matches;
        refineBtn.disabled = generating || !matches;
        refineBtn.classList.toggle('hidden', !currentPreview);
        generateBtn.textContent = 'Gerar nova minuta';
        generateBtn.className = matches ? 'btn' : 'btn btn-primary';
      } else {
        refineBtn.classList.add('hidden');
        generateBtn.textContent = 'Gerar minuta';
        generateBtn.className = 'btn btn-primary';
      }
    };

    select.addEventListener('change', updateSummaryInfo);

    const showPreviewEditor = (preview: PendingCompactionPayload) => {
      currentPreview = preview;
      dirty = false;
      cancelAutosave();
      select.value = String(preview.covered_page_end_index);
      if (typeof preview.title === 'string' && !titleInput.value) {
        titleInput.value = preview.title;
      }
      ta.value = preview.summary_text;
      commitBtn.setAttribute('aria-label', `Consolidar Volume ${preview.next_volume_number}`);
      commitBtn.replaceChildren(icon('check', 15), `Consolidar Volume ${preview.next_volume_number}`);
      commitBtn.classList.remove('hidden');
      refineBtn.classList.remove('hidden');
      statusArea.replaceChildren(
        h(
          'p',
          { class: 'text-xs text-muted' },
          'Revise e edite a sinopse antes de consolidar — o texto original das páginas arquivadas deixa de ser enviado ao Narrador.',
        ),
        synopsisComposer,
      );
      updateSummaryInfo();
      focusFieldOnDesktop(ta);
    };

    const showGeneratingStatus = (msg: string) => {
      const cancelJobBtn = h(
        'button',
        {
          class: 'btn btn-danger px-2.5 py-1 text-xs',
          type: 'button',
          'data-cancel-job': 'true',
          onClick: () => {
            void cancelActiveJob(sessionId).catch(() => undefined);
          },
        },
        'Cancelar geração',
      );
      statusArea.replaceChildren(
        h(
          'div',
          { class: 'flex flex-wrap items-center justify-between gap-2' },
          h('p', { class: 'text-sm text-muted cursor-blink' }, msg),
          cancelJobBtn,
        ),
      );
    };

    generateBtn.addEventListener('click', async () => {
      if (generating) return;
      generating = true;
      select.disabled = true;
      generateBtn.disabled = true;
      refineBtn.disabled = true;
      commitBtn.disabled = true;
      showGeneratingStatus('O Narrador está resumindo os capítulos antigos…');

      const endOrder = Number(select.value);
      try {
        const preview = await api<CompactionPreview>('POST', `/api/sessions/${sessionId}/compact/preview`, {
          covered_page_end_index: endOrder,
          ...(resume?.expectedLastPageId !== undefined ? { expected_last_page_id: resume.expectedLastPageId } : {}),
        });
        if (closed) return;
        showPreviewEditor(preview);
      } catch (err) {
        if (closed) return;
        if (err instanceof ApiError && err.code === 'stale_state') {
          toast(err.message, 'info');
          modal.close();
          resume?.onStaleState?.();
          return;
        }
        const message = err instanceof ApiError ? err.message : 'Falha ao compactar a crônica.';
        toast(message, 'error');
        if (!currentPreview) {
          statusArea.replaceChildren();
        } else {
          statusArea.replaceChildren(
            h(
              'p',
              { class: 'text-xs text-muted' },
              'Revise e edite a sinopse antes de consolidar — o texto original das páginas arquivadas deixa de ser enviado ao Narrador.',
            ),
            synopsisComposer,
          );
        }
      } finally {
        generating = false;
        select.disabled = false;
        generateBtn.disabled = false;
        updateSummaryInfo();
      }
    });

    refineBtn.addEventListener('click', async () => {
      if (generating || !currentPreview) return;
      if (ta.value.trim() === '') {
        toast('A sinopse atual não pode estar vazia para refinamento.', 'error');
        return;
      }
      generating = true;
      select.disabled = true;
      generateBtn.disabled = true;
      refineBtn.disabled = true;
      commitBtn.disabled = true;

      showGeneratingStatus('Auditando o texto original e enriquecendo a sinopse…');

      const endOrder = Number(select.value);
      try {
        const refined = await api<CompactionPreview>('POST', `/api/sessions/${sessionId}/compact/refine`, {
          current_summary: ta.value,
          covered_page_end_index: endOrder,
        });
        if (closed) return;
        currentPreview = { ...refined, ...(titleInput.value.trim() ? { title: titleInput.value.trim() } : {}) };
        dirty = false;
        cancelAutosave();
        ta.value = refined.summary_text;
        toast('Sinopse revisada e enriquecida.', 'success');
        statusArea.replaceChildren(
          h(
            'p',
            { class: 'text-xs text-muted' },
            'Sinopse refinada com base no texto original. Revise e edite antes de consolidar.',
          ),
          synopsisComposer,
        );
        focusFieldOnDesktop(ta);
      } catch (err) {
        if (closed) return;
        const message = err instanceof ApiError ? err.message : 'Falha ao refinar a sinopse.';
        toast(message, 'error');
        statusArea.replaceChildren(
          h(
            'p',
            { class: 'text-xs text-muted' },
            'Revise e edite a sinopse antes de consolidar — o texto original das páginas arquivadas deixa de ser enviado ao Narrador.',
          ),
          synopsisComposer,
        );
      } finally {
        generating = false;
        select.disabled = false;
        generateBtn.disabled = false;
        updateSummaryInfo();
      }
    });

    commitBtn.addEventListener('click', async () => {
      if (!currentPreview || generating) return;
      if (ta.value.trim() === '') {
        toast('A sinopse não pode ficar vazia.', 'error');
        return;
      }
      commitBtn.disabled = true;
      generateBtn.disabled = true;
      refineBtn.disabled = true;
      select.disabled = true;
      try {
        const volumeTitleText = titleInput.value.trim();
        await api('POST', `/api/sessions/${sessionId}/compact/commit`, {
          ...(volumeTitleText ? { title: volumeTitleText } : {}),
          summary_text: ta.value,
          covered_page_start_index: currentPreview.covered_page_start_index,
          covered_page_end_index: currentPreview.covered_page_end_index,
        });
        committed = true;
        toast('Crônica compactada.', 'success');
        modal.close();
      } catch (err) {
        commitBtn.disabled = false;
        generateBtn.disabled = false;
        refineBtn.disabled = false;
        select.disabled = false;
        toast(err instanceof ApiError ? err.message : 'Falha ao consolidar.', 'error');
      }
    });

    if (resume?.coveredPageEndIndex !== undefined) {
      select.value = String(resume.coveredPageEndIndex);
    }
    updateSummaryInfo();
    modal.body.replaceChildren(
      h(
        'div',
        { class: 'space-y-3' },
        h(
          'label',
          { class: 'block space-y-1 text-sm' },
          h('span', { class: 'font-medium text-ink-strong' }, 'Compactar até qual página?'),
          select,
        ),
        h(
          'label',
          { class: 'block space-y-1 text-sm' },
          h('span', { class: 'font-medium text-ink-strong' }, 'Título do volume (opcional)'),
          titleInput,
        ),
        summaryInfo,
        statusArea,
        h(
          'div',
          { class: 'flex flex-wrap justify-end gap-2' },
          h('button', { class: 'btn', type: 'button', onClick: () => void handleCancelCompaction() }, 'Cancelar'),
          generateBtn,
        ),
      ),
    );

    if (resume?.initialPreview) {
      showPreviewEditor(resume.initialPreview);
    } else if (resume?.initialRunning) {
      generating = true;
      select.disabled = true;
      generateBtn.disabled = true;
      refineBtn.disabled = true;
      commitBtn.disabled = true;
      showGeneratingStatus('Retomando a geração da sinopse em andamento…');
      streamController = new AbortController();
      let gotPreview: CompactionPreview | null = null;
      void streamActiveJob(
        sessionId,
        {
          onResult: (res) => {
            gotPreview = res as CompactionPreview;
          },
          onCancelled: () => toast('Compactação cancelada.', 'info'),
          onError: (msg) => toast(msg, 'error'),
        },
        streamController.signal,
      )
        .catch((err) => {
          if (!closed) toast((err as Error).message, 'error');
        })
        .finally(() => {
          streamController = null;
          if (closed) return;
          generating = false;
          select.disabled = false;
          generateBtn.disabled = false;
          if (gotPreview) {
            showPreviewEditor(gotPreview);
          } else {
            statusArea.replaceChildren();
            updateSummaryInfo();
          }
        });
    } else {
      select.focus();
    }
  });
}
