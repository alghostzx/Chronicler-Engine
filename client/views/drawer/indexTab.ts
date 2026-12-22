import type { Archive, ArchivedPageSummary, Page, Session, TokenInfo } from '../../api';
import { audioControls } from '../../audioUi';
import { iconButton } from '../../controls';
import { formatNumber, formatVolumeLabel, h, mount, toast } from '../../dom';
import { icon } from '../../icons';
import { PAGE_ACTIONS } from '../../pageCard';

export interface DrawerHpState {
  tokens: TokenInfo | null;
  error: boolean;
  alertActive: boolean;
  disabled: boolean;
  inDialogue: boolean;
}

const HP_COLORS: Record<TokenInfo['state'], string> = {
  green: 'bg-hp-ok',
  yellow: 'bg-hp-warn',
  red: 'bg-hp-low',
};

function indexDialogueBadge(npcName: string | null): HTMLElement {
  return h(
    'span',
    { class: 'page-badge text-xs', 'data-index-badge': 'dialogue' },
    icon('dialogue', 12),
    npcName ? `Diálogo com ${npcName}` : 'Diálogo',
  );
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

/** Formatação compacta da contagem de palavras (ex.: "420 pal." ou "7,3k pal."). */
export function formatCompactWords(words: number): string {
  if (words >= 1000) {
    return `${(words / 1000).toFixed(1).replace('.', ',')}k pal.`;
  }
  return `${words} pal.`;
}

function statsTooltip(words: number, chars: number): string {
  const mins = Math.max(1, Math.round(words / 200));
  return `${formatNumber(words)} ${words === 1 ? 'palavra' : 'palavras'} · ${formatNumber(chars)} caracteres · ~${mins} min de leitura`;
}

async function copyPagePermalink(pageId: string): Promise<void> {
  const url = `${window.location.origin}/share/p/${pageId}`;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Permalink copiado para a área de transferência.', 'success');
  } catch {
    toast('Não foi possível copiar o permalink.', 'error');
  }
}

export interface IndexTabProps {
  container: HTMLElement;
  session: Session;
  pages: Page[];
  archives: Archive[];
  archivedPages: ArchivedPageSummary[];
  showArchivedPages: boolean;
  ttsEnabled?: boolean;
  hpState?: DrawerHpState;
  onToggleArchived: (show: boolean) => void;
  onCompact?: () => void;
  onSelectPage?: (pageId: string) => void;
  onPlayFromHere?: (page: Page) => void;
}

export function renderIndexTabContent(props: IndexTabProps): void {
  const { session, pages, archives, showArchivedPages, hpState } = props;
  const ttsEnabled = props.ttsEnabled !== false;
  const archivedMeta = new Map(props.archivedPages.map((p) => [p.order_index, p]));

  const switchInput = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'h-4 w-4 cursor-pointer accent-[var(--accent)]',
    checked: showArchivedPages,
    'aria-label': 'Mostrar páginas arquivadas em crônicas',
    onChange: () => props.onToggleArchived(switchInput.checked),
  });

  const toggleRow = h(
    'label',
    { class: 'flex cursor-pointer items-center justify-between gap-2 rounded border border-line bg-main px-3 py-2 text-xs text-ink' },
    h('span', null, 'Mostrar páginas arquivadas em crônicas'),
    switchInput,
  );

  const sections: HTMLElement[] = [];

  if (hpState && props.onCompact) {
    const hpEl = !hpState.tokens
      ? h(
          'p',
          { class: 'text-xs text-muted' },
          hpState.error ? 'HP do contexto indisponível (verifique a chave da API).' : 'Calculando o HP do contexto…',
        )
      : (() => {
          const pct = Math.max(0, Math.min(100, hpState.tokens.hp_percent));
          return h(
            'div',
            { class: 'space-y-1', title: `Modelo: ${hpState.tokens.model}` },
            h(
              'div',
              { class: 'flex items-center justify-between gap-2 text-xs' },
              h('span', { class: 'font-display uppercase tracking-wider text-muted' }, 'HP'),
              h(
                'span',
                { class: 'whitespace-nowrap text-muted' },
                `${pct.toFixed(0)}% — ${formatNumber(hpState.tokens.tokens_used)} / ${formatNumber(hpState.tokens.token_limit)} tokens`,
              ),
            ),
            h(
              'div',
              {
                class: 'h-2 w-full overflow-hidden rounded bg-panel ring-1 ring-line',
                role: 'progressbar',
                'aria-valuemin': '0',
                'aria-valuemax': '100',
                'aria-valuenow': String(Math.round(pct)),
                'aria-label': 'HP do contexto',
              },
              h('div', { class: `h-full transition-all ${HP_COLORS[hpState.tokens.state]}`, style: `width:${pct}%` }),
            ),
          );
        })();
    const compactBtn = h(
      'button',
      {
        class: `btn w-full ${hpState.alertActive && !hpState.inDialogue ? 'btn-pulse' : ''}`,
        type: 'button',
        disabled: hpState.disabled || hpState.inDialogue,
        title: hpState.inDialogue ? 'Encerre o diálogo antes de compactar.' : 'Resume os capítulos antigos para liberar contexto',
        onClick: () => props.onCompact?.(),
      },
      'Compactar Crônica',
    );
    sections.push(
      h('div', { class: 'space-y-2.5 rounded border border-line bg-main p-3', 'data-index-hp': 'true' }, hpEl, compactBtn),
    );
  }

  sections.push(toggleRow);

  const makePermalinkBtn = (pageId: string) =>
    iconButton({
      icon: 'link',
      label: PAGE_ACTIONS.copyPermalink,
      tip: 'Copiar permalink público desta página',
      align: 'end',
      extraClass: 'h-7 w-7 p-0 shrink-0',
      onClick: () => void copyPagePermalink(pageId),
    });

  const makeAudioBtn = (target: Pick<Page, 'id' | 'order_index' | 'audio'>) => {
    const ctrl = audioControls(target, { sessionTitle: session.title });
    ctrl.button.classList.add('h-7', 'w-7', 'p-0', 'shrink-0');
    return ctrl.button;
  };

  if (showArchivedPages) {
    if (archives.length === 0) {
      sections.push(h('p', { class: 'text-xs text-muted' }, 'Nenhuma página arquivada em crônicas ainda.'));
    } else {
      for (const a of archives) {
        const items: HTMLElement[] = [];
        for (let idx = a.covered_page_start_index; idx <= a.covered_page_end_index; idx++) {
          const meta = archivedMeta.get(idx);
          const statEl =
            meta !== undefined
              ? h(
                  'span',
                  {
                    class: 'shrink-0 font-sans text-xs tabular-nums text-muted',
                    'data-index-page-stats': String(idx),
                    title: statsTooltip(meta.word_count, meta.char_count),
                  },
                  formatCompactWords(meta.word_count),
                )
              : null;

          const actions: HTMLElement[] = [];
          if (ttsEnabled && meta?.id) {
            actions.push(makeAudioBtn(meta));
          }
          if (session.share_enabled && meta?.id) {
            actions.push(makePermalinkBtn(meta.id));
          }

          items.push(
            h(
              'div',
              {
                class: 'rounded border border-line bg-main px-2.5 py-1.5 transition hover:border-accent',
                'data-index-archived-row': String(idx),
              },
              h(
                'div',
                { class: 'flex items-center gap-1.5' },
                h(
                  'a',
                  {
                    href: `#/s/${session.id}/v/${a.volume_number}?p=${idx}`,
                    class:
                      'flex min-w-0 flex-1 items-center justify-between gap-2 text-left font-display text-sm text-ink transition hover:text-accent',
                    'data-index-archived-page': String(idx),
                    'data-index-volume': String(a.volume_number),
                  },
                  h('span', { class: 'truncate' }, `Página ${idx}`),
                  statEl,
                ),
                actions.length > 0 ? h('div', { class: 'flex shrink-0 items-center gap-1' }, ...actions) : null,
              ),
              meta?.kind === 'dialogue' ? h('div', { class: 'mt-1' }, indexDialogueBadge(meta.npc_name)) : null,
            ),
          );
        }
        sections.push(
          h(
            'div',
            { class: 'space-y-1.5' },
            h(
              'div',
              { class: 'flex items-center gap-1.5 font-display text-xs uppercase tracking-wider text-muted' },
              icon('book', 14),
              h('span', null, formatVolumeLabel(a.volume_number, a.title)),
            ),
            h('div', { class: 'space-y-1' }, ...items),
          ),
        );
      }
    }
  }

  if (pages.length === 0) {
    sections.push(h('p', { class: 'text-sm text-muted' }, 'Nenhuma página no Tomo atual.'));
  } else {
    const activeItems = pages.map((p, idx) => {
      const words = countWords(p.generated_text);
      const chars = p.generated_text.length;
      const isLast = idx === pages.length - 1;
      const statEl = h(
        'span',
        {
          class: 'shrink-0 font-sans text-xs tabular-nums text-muted',
          'data-index-page-stats': String(p.order_index),
          title: statsTooltip(words, chars),
        },
        formatCompactWords(words),
      );

      const actions: HTMLElement[] = [];
      if (ttsEnabled) {
        actions.push(makeAudioBtn(p));
        actions.push(
          iconButton({
            icon: 'playFrom',
            label: PAGE_ACTIONS.playFromHere,
            tip: isLast
              ? 'Esta já é a última página; use “Ouvir”'
              : 'Reproduzir a partir daqui, em sequência, até a última página',
            align: 'end',
            extraClass: 'h-7 w-7 p-0 shrink-0',
            disabled: isLast,
            onClick: () => props.onPlayFromHere?.(p),
          }),
        );
      }
      if (session.share_enabled) {
        actions.push(makePermalinkBtn(p.id));
      }

      return h(
        'div',
        {
          class: 'rounded border border-line bg-main px-2.5 py-1.5 transition hover:border-accent',
          'data-index-page-row': String(p.order_index),
        },
        h(
          'div',
          { class: 'flex items-center gap-1.5' },
          h(
            'button',
            {
              type: 'button',
              class:
                'flex min-w-0 flex-1 items-center justify-between gap-2 text-left font-display text-sm text-ink transition hover:text-accent',
              'data-index-page': String(p.order_index),
              'data-index-page-id': p.id,
              onClick: () => props.onSelectPage?.(p.id),
            },
            h('span', { class: 'truncate' }, `Página ${p.order_index}`),
            statEl,
          ),
          actions.length > 0 ? h('div', { class: 'flex shrink-0 items-center gap-1' }, ...actions) : null,
        ),
        p.kind === 'dialogue' ? h('div', { class: 'mt-1' }, indexDialogueBadge(p.npc_name)) : null,
      );
    });
    sections.push(
      h(
        'div',
        { class: 'space-y-1.5' },
        showArchivedPages
          ? h('div', { class: 'font-display text-xs uppercase tracking-wider text-muted' }, 'Tomo atual')
          : null,
        h('div', { class: 'space-y-1' }, ...activeItems),
      ),
    );
  }

  mount(props.container, h('div', { class: 'space-y-3' }, ...sections));
}
