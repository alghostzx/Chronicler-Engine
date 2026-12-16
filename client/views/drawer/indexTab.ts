import type { Archive, ArchivedPageSummary, Page, Session, TokenInfo } from '../../api';
import { formatNumber, formatVolumeLabel, h, mount } from '../../dom';
import { icon } from '../../icons';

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

export interface IndexTabProps {
  container: HTMLElement;
  session: Session;
  pages: Page[];
  archives: Archive[];
  archivedPages: ArchivedPageSummary[];
  showArchivedPages: boolean;
  hpState?: DrawerHpState;
  onToggleArchived: (show: boolean) => void;
  onCompact?: () => void;
  onSelectPage?: (pageId: string) => void;
}

export function renderIndexTabContent(props: IndexTabProps): void {
  const { session, pages, archives, showArchivedPages, hpState } = props;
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

  if (showArchivedPages) {
    if (archives.length === 0) {
      sections.push(h('p', { class: 'text-xs text-muted' }, 'Nenhuma página arquivada em crônicas ainda.'));
    } else {
      for (const a of archives) {
        const items: HTMLElement[] = [];
        for (let idx = a.covered_page_start_index; idx <= a.covered_page_end_index; idx++) {
          const meta = archivedMeta.get(idx);
          items.push(
            h(
              'a',
              {
                href: `#/s/${session.id}/v/${a.volume_number}?p=${idx}`,
                class:
                  'flex w-full items-center justify-between gap-2 rounded border border-line bg-main px-3 py-1.5 text-left font-display text-sm text-ink transition hover:border-accent hover:text-accent',
                'data-index-archived-page': String(idx),
                'data-index-volume': String(a.volume_number),
              },
              h('span', null, `Página ${idx}`),
              meta?.kind === 'dialogue' ? indexDialogueBadge(meta.npc_name) : null,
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
    const activeItems = pages.map((p) =>
      h(
        'button',
        {
          type: 'button',
          class:
            'flex w-full items-center justify-between gap-2 rounded border border-line bg-main px-3 py-1.5 text-left font-display text-sm text-ink transition hover:border-accent hover:text-accent',
          'data-index-page': String(p.order_index),
          'data-index-page-id': p.id,
          onClick: () => props.onSelectPage?.(p.id),
        },
        h('span', null, `Página ${p.order_index}`),
        p.kind === 'dialogue' ? indexDialogueBadge(p.npc_name) : null,
      ),
    );
    sections.push(
      h(
        'div',
        { class: 'space-y-1.5' },
        showArchivedPages && archives.length > 0
          ? h('div', { class: 'font-display text-xs uppercase tracking-wider text-muted' }, 'Tomo atual')
          : null,
        h('div', { class: 'space-y-1' }, ...activeItems),
      ),
    );
  }

  mount(props.container, h('div', { class: 'space-y-4' }, ...sections));
}
