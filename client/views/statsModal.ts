import { api, type ChronicleStats, type PageExtremeRef, type PageStatPoint } from '../api';
import { formatNumber, h, mount, openModal, toast } from '../dom';
import { icon } from '../icons';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
  ...children: (SVGElement | string)[]
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (typeof c === 'string') el.appendChild(document.createTextNode(c));
    else el.appendChild(c);
  }
  return el;
}

function formatDuration(totalMinutes: number): string {
  if (totalMinutes <= 0) return '0 min';
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours === 0) return `${mins} min`;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}min`;
}

function statCard(title: string, value: string, sub?: string | HTMLElement): HTMLElement {
  return h(
    'div',
    { class: 'rounded border border-line bg-main p-3 space-y-1' },
    h('div', { class: 'font-display text-[11px] uppercase tracking-wider text-muted' }, title),
    h('div', { class: 'font-display text-2xl font-semibold text-strong tabular-nums' }, value),
    sub ? (typeof sub === 'string' ? h('div', { class: 'text-xs text-muted' }, sub) : sub) : null,
  );
}

function pageBarColor(p: PageStatPoint): string {
  if (p.kind === 'dialogue') return 'var(--hp-warn)';
  if (p.is_composed) return 'var(--hp-ok)';
  return 'var(--accent)';
}

function buildPageEvolutionChart(
  pages: PageStatPoint[],
  onSelectPage: (p: PageStatPoint) => void,
): HTMLElement {
  if (pages.length === 0) {
    return h('p', { class: 'text-sm text-muted' }, 'Nenhuma página neste recorte.');
  }
  const maxWords = Math.max(1, ...pages.map((p) => p.words));
  const avgWords = Math.round(pages.reduce((s, p) => s + p.words, 0) / pages.length);

  const W = 720;
  const H = 210;
  const padL = 44;
  const padR = 12;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${H}`,
    class: 'w-full h-52 select-none',
    role: 'img',
    'aria-label': 'Gráfico de evolução de palavras por página',
    'data-stats-chart': 'pages',
  });

  // Grade horizontal (0, 50%, 100%)
  for (const frac of [0, 0.5, 1]) {
    const y = padT + plotH * (1 - frac);
    const val = Math.round(maxWords * frac);
    svg.appendChild(
      svgEl('line', {
        x1: padL,
        y1: y,
        x2: W - padR,
        y2: y,
        stroke: 'var(--border)',
        'stroke-width': 1,
        'stroke-dasharray': frac === 0 ? '' : '3 3',
      }),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: padL - 6,
          y: y + 3,
          'text-anchor': 'end',
          fill: 'var(--text-muted)',
          'font-size': 10,
        },
        val >= 1000 ? `${(val / 1000).toFixed(1).replace('.', ',')}k` : String(val),
      ),
    );
  }

  // Barras
  const step = plotW / pages.length;
  const gap = pages.length > 80 ? 0.6 : pages.length > 30 ? 1.5 : 3;
  const barW = Math.max(2, step - gap);

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!;
    const hPx = Math.max(2, (p.words / maxWords) * plotH);
    const x = padL + i * step + gap / 2;
    const y = padT + plotH - hPx;
    const kindLabel =
      p.kind === 'dialogue'
        ? p.npc_name
          ? `Diálogo com ${p.npc_name}`
          : 'Diálogo'
        : p.is_composed
          ? `Composta (${p.parts_count} partes)`
          : 'Prosa';
    const where = p.volume_number ? `Volume ${p.volume_number}` : 'Tomo atual';
    const tip = `Página ${p.order_index} (${where}) · ${kindLabel}\n${formatNumber(p.words)} palavras · ${formatNumber(p.chars)} chars`;

    const rect = svgEl(
      'rect',
      {
        x: x.toFixed(2),
        y: y.toFixed(2),
        width: barW.toFixed(2),
        height: hPx.toFixed(2),
        rx: barW >= 6 ? 2 : 0.5,
        fill: pageBarColor(p),
        opacity: '0.88',
        style: 'cursor:pointer',
      },
      svgEl('title', undefined, tip),
    );
    rect.addEventListener('click', () => onSelectPage(p));
    svg.appendChild(rect);
  }

  // Linha tracejada da média
  const avgY = padT + plotH * (1 - avgWords / maxWords);
  svg.appendChild(
    svgEl('line', {
      x1: padL,
      y1: avgY.toFixed(2),
      x2: W - padR,
      y2: avgY.toFixed(2),
      stroke: 'var(--text-strong)',
      'stroke-width': 1.25,
      'stroke-dasharray': '5 4',
      opacity: '0.7',
    }),
  );
  svg.appendChild(
    svgEl(
      'text',
      {
        x: W - padR - 2,
        y: Math.max(padT + 9, avgY - 4),
        'text-anchor': 'end',
        fill: 'var(--text-strong)',
        'font-size': 10,
      },
      `média: ${formatNumber(avgWords)} pal.`,
    ),
  );

  // Rótulos no eixo X (primeiro, meio e último)
  const labelIndices = pages.length === 1 ? [0] : pages.length === 2 ? [0, 1] : [0, Math.floor((pages.length - 1) / 2), pages.length - 1];
  for (const idx of new Set(labelIndices)) {
    const p = pages[idx]!;
    const cx = padL + idx * step + step / 2;
    svg.appendChild(
      svgEl(
        'text',
        {
          x: cx.toFixed(1),
          y: H - 6,
          'text-anchor': idx === 0 ? 'start' : idx === pages.length - 1 ? 'end' : 'middle',
          fill: 'var(--text-muted)',
          'font-size': 10,
        },
        `Pág. ${p.order_index}`,
      ),
    );
  }

  return svg as unknown as HTMLElement;
}

function buildTimelineChart(buckets: ChronicleStats['timeline']['buckets']): HTMLElement {
  if (buckets.length === 0) {
    return h('p', { class: 'text-sm text-muted' }, 'Sem histórico de atividade ainda.');
  }
  const maxWords = Math.max(1, ...buckets.map((b) => b.words));
  const W = 720;
  const H = 160;
  const padL = 44;
  const padR = 12;
  const padT = 12;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${H}`,
    class: 'w-full h-40 select-none',
    role: 'img',
    'aria-label': 'Gráfico de ritmo de escrita ao longo do tempo',
    'data-stats-chart': 'timeline',
  });

  for (const frac of [0, 0.5, 1]) {
    const y = padT + plotH * (1 - frac);
    const val = Math.round(maxWords * frac);
    svg.appendChild(
      svgEl('line', {
        x1: padL,
        y1: y,
        x2: W - padR,
        y2: y,
        stroke: 'var(--border)',
        'stroke-width': 1,
        'stroke-dasharray': frac === 0 ? '' : '3 3',
      }),
    );
    svg.appendChild(
      svgEl(
        'text',
        { x: padL - 6, y: y + 3, 'text-anchor': 'end', fill: 'var(--text-muted)', 'font-size': 10 },
        val >= 1000 ? `${(val / 1000).toFixed(1).replace('.', ',')}k` : String(val),
      ),
    );
  }

  const step = plotW / buckets.length;
  const gap = buckets.length > 30 ? 2 : 6;
  const barW = Math.max(4, Math.min(48, step - gap));

  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]!;
    const hPx = Math.max(2, (b.words / maxWords) * plotH);
    const x = padL + i * step + (step - barW) / 2;
    const y = padT + plotH - hPx;
    const tip = `${b.label}: ${formatNumber(b.words)} palavras (${b.pages} ${b.pages === 1 ? 'página' : 'páginas'})`;
    svg.appendChild(
      svgEl(
        'rect',
        {
          x: x.toFixed(2),
          y: y.toFixed(2),
          width: barW.toFixed(2),
          height: hPx.toFixed(2),
          rx: 2,
          fill: 'var(--accent)',
          opacity: '0.85',
        },
        svgEl('title', undefined, tip),
      ),
    );
  }

  const labelStep = Math.max(1, Math.ceil(buckets.length / 8));
  for (let i = 0; i < buckets.length; i += labelStep) {
    const b = buckets[i]!;
    const cx = padL + i * step + step / 2;
    svg.appendChild(
      svgEl(
        'text',
        { x: cx.toFixed(1), y: H - 6, 'text-anchor': 'middle', fill: 'var(--text-muted)', 'font-size': 10 },
        b.label,
      ),
    );
  }

  return svg as unknown as HTMLElement;
}

export interface OpenStatsModalOptions {
  sessionId: string;
  sessionTitle: string;
  onJumpToPage?: (ref: { id: string; order_index: number; is_archived: boolean; volume_number: number | null }) => void;
}

/** Modal largo de estatísticas completas da crônica (cartões, gráficos SVG e curiosidades). */
export function openStatsModal(opts: OpenStatsModalOptions): void {
  const content = h('div', { class: 'space-y-4' });
  const modal = openModal(`Estatísticas — ${opts.sessionTitle}`, content, { full: true, closeButton: true });

  let closed = false;
  const origClose = modal.close;
  modal.close = () => {
    closed = true;
    origClose();
  };

  content.replaceChildren(
    h(
      'div',
      { class: 'flex items-center gap-2 py-8 text-sm text-accent', 'aria-live': 'polite' },
      icon('loader', 16),
      h('span', null, 'Calculando estatísticas da crônica…'),
    ),
  );

  const jumpTo = (ref: PageExtremeRef | PageStatPoint) => {
    modal.close();
    opts.onJumpToPage?.({
      id: ref.id,
      order_index: ref.order_index,
      is_archived: ref.is_archived,
      volume_number: ref.volume_number,
    });
  };

  void api<ChronicleStats>('GET', `/api/sessions/${opts.sessionId}/stats`)
    .then((stats) => {
      if (closed) return;
      const t = stats.totals;

      if (t.pages_total === 0) {
        mount(
          content,
          h('p', { class: 'py-6 text-sm text-muted' }, 'Esta crônica ainda não possui páginas escritas. Comece a narrar para gerar estatísticas.'),
          h(
            'div',
            { class: 'flex justify-end border-t border-line pt-3' },
            h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Fechar'),
          ),
        );
        return;
      }

      // 1. Cartões de resumo
      const extremeRow = h(
        'div',
        { class: 'flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted' },
        t.longest_page
          ? h(
              'button',
              {
                type: 'button',
                class: 'underline decoration-dotted hover:text-accent',
                onClick: () => jumpTo(t.longest_page!),
              },
              `Maior: Pág. ${t.longest_page.order_index} (${formatNumber(t.longest_page.words)})`,
            )
          : null,
        t.shortest_page && t.pages_total > 1
          ? h(
              'button',
              {
                type: 'button',
                class: 'underline decoration-dotted hover:text-accent',
                onClick: () => jumpTo(t.shortest_page!),
              },
              `Menor: Pág. ${t.shortest_page.order_index} (${formatNumber(t.shortest_page.words)})`,
            )
          : null,
      );

      const summaryCards = h(
        'div',
        { class: 'grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5', 'data-stats-summary': 'true' },
        statCard(
          'Total de palavras',
          formatNumber(t.words),
          `~${formatNumber(t.book_pages)} ${t.book_pages === 1 ? 'página' : 'páginas'} de livro impresso`,
        ),
        statCard(
          'Tempo estimado',
          formatDuration(t.audio_minutes),
          `Audiolivro (~150 pal/min) · Leitura: ${formatDuration(t.reading_minutes)}`,
        ),
        statCard(
          'Páginas',
          formatNumber(t.pages_total),
          `${t.pages_narrative} prosa · ${t.pages_dialogue} diálogo${t.pages_composed > 0 ? ` · ${t.pages_composed} compostas` : ''}`,
        ),
        statCard('Média por página', `${formatNumber(t.avg_words_per_page)} pal.`, extremeRow),
        statCard(
          'Expansão do Narrador',
          t.expansion_ratio !== null ? `1 : ${t.expansion_ratio.toFixed(1).replace('.', ',')}` : '—',
          t.expansion_ratio !== null
            ? `${formatNumber(t.prompt_words)} pal. de prompt → ${formatNumber(t.narrator_words)} de prosa`
            : 'Sem prompts narrativos registrados',
        ),
      );

      // 2. Evolução de palavras por página (com filtro de volume)
      let scopeFilter = 'all';
      const filterSelect = h(
        'select',
        {
          class: 'input w-auto text-xs',
          'aria-label': 'Filtrar páginas do gráfico',
          'data-stats-page-filter': 'true',
        },
        h('option', { value: 'all', selected: true }, `Todas (${stats.pages.length})`),
        ...stats.volumes.map((v) =>
          h(
            'option',
            { value: v.volume_number === null ? 'active' : String(v.volume_number) },
            `${v.label} (${v.pages})`,
          ),
        ),
      ) as HTMLSelectElement;

      const pageChartHost = h('div');
      const renderPageChart = () => {
        const filtered =
          scopeFilter === 'all'
            ? stats.pages
            : scopeFilter === 'active'
              ? stats.pages.filter((p) => !p.is_archived)
              : stats.pages.filter((p) => p.volume_number === Number(scopeFilter));
        pageChartHost.replaceChildren(buildPageEvolutionChart(filtered, jumpTo));
      };
      filterSelect.addEventListener('change', () => {
        scopeFilter = filterSelect.value;
        renderPageChart();
      });
      renderPageChart();

      const legend = h(
        'div',
        { class: 'flex flex-wrap items-center gap-3 text-xs text-muted' },
        h('span', { class: 'inline-flex items-center gap-1.5' }, h('span', { class: 'inline-block h-2.5 w-2.5 rounded-sm', style: 'background:var(--accent)' }), 'Prosa'),
        h('span', { class: 'inline-flex items-center gap-1.5' }, h('span', { class: 'inline-block h-2.5 w-2.5 rounded-sm', style: 'background:var(--hp-warn)' }), 'Diálogo'),
        h('span', { class: 'inline-flex items-center gap-1.5' }, h('span', { class: 'inline-block h-2.5 w-2.5 rounded-sm', style: 'background:var(--hp-ok)' }), 'Composta'),
        h('span', { class: 'ml-auto text-[11px]' }, 'Clique em uma barra para ir à página'),
      );

      const pageEvolutionSection = h(
        'section',
        { class: 'space-y-2 rounded border border-line bg-main p-3' },
        h(
          'div',
          { class: 'flex flex-wrap items-center justify-between gap-2' },
          h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Evolução de palavras por página'),
          filterSelect,
        ),
        pageChartHost,
        legend,
      );

      // 3. Palavras por Volume fechado + Tomo atual
      const maxVolWords = Math.max(1, ...stats.volumes.map((v) => v.words));
      const volumesSection = h(
        'section',
        { class: 'space-y-2.5 rounded border border-line bg-main p-3', 'data-stats-volumes': 'true' },
        h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Palavras por volume e Tomo atual'),
        ...stats.volumes.map((v) => {
          const pct = Math.max(2, Math.round((v.words / maxVolWords) * 100));
          const extra =
            v.compression_percent !== null && v.summary_words !== null
              ? ` · Sinopse: ${formatNumber(v.summary_words)} pal. (-${v.compression_percent}%)`
              : '';
          return h(
            'div',
            { class: 'space-y-1' },
            h(
              'div',
              { class: 'flex flex-wrap items-baseline justify-between gap-2 text-xs' },
              h('span', { class: 'font-display text-sm text-strong' }, v.label),
              h(
                'span',
                { class: 'tabular-nums text-muted' },
                `${formatNumber(v.words)} pal. · ${v.pages} ${v.pages === 1 ? 'pág.' : 'págs.'} · média ${formatNumber(v.avg_words)} · ~${formatDuration(v.audio_minutes)}${extra}`,
              ),
            ),
            h(
              'div',
              { class: 'h-2 w-full overflow-hidden rounded bg-panel ring-1 ring-line' },
              h('div', {
                class: 'h-full rounded transition-all',
                style: `width:${pct}%;background:${v.volume_number === null ? 'var(--hp-ok)' : 'var(--accent)'}`,
              }),
            ),
          );
        }),
      );

      // 4. Ritmo de escrita ao longo do tempo
      const granLabel =
        stats.timeline.granularity === 'day' ? 'por dia' : stats.timeline.granularity === 'week' ? 'por semana' : 'por mês';
      const prod = stats.timeline.most_productive_day;
      const timelineSection = h(
        'section',
        { class: 'space-y-2 rounded border border-line bg-main p-3' },
        h(
          'div',
          { class: 'flex flex-wrap items-center justify-between gap-2' },
          h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, `Ritmo de escrita (${granLabel})`),
          h(
            'span',
            { class: 'text-xs text-muted' },
            `${t.age_days} ${t.age_days === 1 ? 'dia' : 'dias'} de crônica${
              prod ? ` · Pico: ${prod.label} (${formatNumber(prod.words)} pal., ${prod.pages} ${prod.pages === 1 ? 'pág.' : 'págs.'})` : ''
            }`,
          ),
        ),
        buildTimelineChart(stats.timeline.buckets),
      );

      // 5. Curiosidades: Ranking de NPCs + Comparativo por Modelo
      const npcsCard = h(
        'section',
        { class: 'space-y-2 rounded border border-line bg-main p-3', 'data-stats-npcs': 'true' },
        h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'NPCs mais presentes em Diálogos'),
        stats.top_npcs.length === 0
          ? h('p', { class: 'text-xs text-muted' }, 'Nenhum diálogo concluído nesta crônica ainda.')
          : h(
              'div',
              { class: 'space-y-1.5' },
              ...stats.top_npcs.map((n, idx) =>
                h(
                  'div',
                  { class: 'flex items-center justify-between gap-2 text-xs' },
                  h('span', { class: 'truncate text-ink' }, `${idx + 1}. ${n.name}`),
                  h(
                    'span',
                    { class: 'shrink-0 tabular-nums text-muted' },
                    `${n.dialogues} ${n.dialogues === 1 ? 'diálogo' : 'diálogos'} · ${formatNumber(n.words)} pal.`,
                  ),
                ),
              ),
            ),
      );

      const modelsCard = h(
        'section',
        { class: 'space-y-2 rounded border border-line bg-main p-3', 'data-stats-models': 'true' },
        h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Comparativo por modelo'),
        stats.models.length === 0
          ? h('p', { class: 'text-xs text-muted' }, 'Nenhum modelo registrado nas páginas.')
          : h(
              'div',
              { class: 'space-y-1.5' },
              ...stats.models.map((m) =>
                h(
                  'div',
                  { class: 'flex items-center justify-between gap-2 text-xs' },
                  h('span', { class: 'truncate font-mono text-ink' }, m.model),
                  h(
                    'span',
                    { class: 'shrink-0 tabular-nums text-muted' },
                    `${m.pages} ${m.pages === 1 ? 'pág.' : 'págs.'} · média ${formatNumber(m.avg_words)} pal./pág.`,
                  ),
                ),
              ),
            ),
      );

      mount(
        content,
        summaryCards,
        pageEvolutionSection,
        volumesSection,
        timelineSection,
        h('div', { class: 'grid grid-cols-1 gap-3 md:grid-cols-2' }, npcsCard, modelsCard),
        h(
          'div',
          { class: 'flex justify-end border-t border-line pt-3' },
          h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Fechar'),
        ),
      );
    })
    .catch((err) => {
      if (closed) return;
      toast((err as Error).message, 'error');
      modal.close();
    });
}
