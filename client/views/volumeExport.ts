import type { Archive } from '../api';
import { iconButton } from '../controls';
import { downloadVolumeEpub, downloadVolumeMarkdown } from '../download';
import { h, openModal, toast } from '../dom';

export type VolumeExportFormat = 'epub' | 'md';

/** Modal "Salvar volume em Markdown": a sinopse vem incluída, com opção de omiti-la. */
export function openVolumeExport(archive: Archive): void {
  const withSummary = h('input', { type: 'checkbox', id: 'export-summary', class: 'mr-2', checked: true });
  const go = h('button', { class: 'btn btn-primary', type: 'button' }, 'Baixar arquivo .md');
  const pages = archive.covered_page_end_index - archive.covered_page_start_index + 1;
  const modal = openModal(
    `Salvar Volume ${archive.volume_number} em Markdown`,
    h(
      'div',
      { class: 'space-y-3' },
      h(
        'p',
        { class: 'text-sm text-muted' },
        `O arquivo contém as ${pages} páginas (${archive.covered_page_start_index} a ${archive.covered_page_end_index}) que este volume consumiu, separadas por “---”. Suas instruções (prompts) não são incluídas.`,
      ),
      h('label', { class: 'flex items-center text-sm text-ink', for: 'export-summary' }, withSummary, 'Incluir a sinopse do volume'),
      h('div', { class: 'flex justify-end gap-2' }, h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Cancelar'), go),
    ),
  );
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const name = await downloadVolumeMarkdown(archive.id, withSummary.checked);
      toast(`Arquivo “${name}” gerado.`, 'success');
      modal.close();
    } catch (err) {
      go.disabled = false;
      toast((err as Error).message, 'error');
    }
  });
}

/**
 * Controle combinado de exportação de volume: botão de download + dropdown de formato logo ao lado
 * (`EPUB` por padrão; opção `Markdown`). Em EPUB baixa direto sem sinopse e com páginas como capítulos.
 */
export function createVolumeExportControl(
  archive: Archive,
  opts?: { align?: 'start' | 'end'; up?: boolean },
): HTMLElement {
  const formatSelect = h(
    'select',
    {
      class: 'input h-9 w-auto py-1 pl-2 pr-6 text-xs font-display',
      'aria-label': `Formato de exportação do Volume ${archive.volume_number}`,
      'data-volume-export-format': archive.id,
    },
    h('option', { value: 'epub', selected: true }, 'EPUB'),
    h('option', { value: 'md' }, 'Markdown'),
  );

  const labelFor = (fmt: VolumeExportFormat) =>
    fmt === 'epub' ? `Exportar Volume ${archive.volume_number} em EPUB` : `Salvar Volume ${archive.volume_number} em Markdown`;

  const tipFor = (fmt: VolumeExportFormat) =>
    fmt === 'epub'
      ? `Baixar o Volume ${archive.volume_number} como livro EPUB (.epub), com capa e cada página como capítulo`
      : `Salvar o Volume ${archive.volume_number} como arquivo Markdown (.md)`;

  let busy = false;
  const dlBtn = iconButton({
    icon: 'download',
    label: labelFor('epub'),
    tip: tipFor('epub'),
    align: opts?.align ?? 'end',
    up: opts?.up,
    onClick: async () => {
      const fmt = formatSelect.value as VolumeExportFormat;
      if (fmt === 'md') {
        openVolumeExport(archive);
        return;
      }
      if (busy) return;
      busy = true;
      if (dlBtn instanceof HTMLButtonElement) dlBtn.disabled = true;
      try {
        const name = await downloadVolumeEpub(archive.id);
        toast(`Arquivo “${name}” gerado.`, 'success');
      } catch (err) {
        toast((err as Error).message, 'error');
      } finally {
        busy = false;
        if (dlBtn instanceof HTMLButtonElement) dlBtn.disabled = false;
      }
    },
  });

  formatSelect.addEventListener('change', () => {
    const fmt = formatSelect.value as VolumeExportFormat;
    dlBtn.setAttribute('aria-label', labelFor(fmt));
    dlBtn.setAttribute('data-tip', tipFor(fmt));
  });

  return h('div', { class: 'inline-flex items-center gap-1' }, dlBtn, formatSelect);
}
