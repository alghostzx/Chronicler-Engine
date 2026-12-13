import {
  api,
  type Archive,
  type ArchivedPageSummary,
  type ModelsInfo,
  type Page,
  type Session,
  type SettingsInfo,
  type TokenInfo,
  type TtsSettingsInfo,
} from '../api';
import { iconButton } from '../controls';
import { icon, type IconName } from '../icons';
import { confirmModal, formatNumber, h, mount, paragraphs, toast } from '../dom';
import { modelOptions } from './options';
import { createVolumeExportControl } from './volumeExport';

export interface DrawerHpState {
  tokens: TokenInfo | null;
  error: boolean;
  alertActive: boolean;
  disabled: boolean;
  inDialogue: boolean;
}

export interface DrawerHooks {
  getSession(): Session;
  getPages?(): Page[];
  getArchives(): Archive[];
  getArchivedPages?(): ArchivedPageSummary[];
  /** Estado atual do HP e da compactação para exibir no topo da aba Índice. */
  getHpState?(): DrawerHpState;
  /** Abre o modal de compactação da crônica. */
  onCompact?(): void;
  /** Rola o Tomo até o início da página ativa selecionada no índice. */
  onSelectPage?(pageId: string): void;
  /** Sessão atualizada pelo servidor (após salvar). */
  onSessionSaved(session: Session): void;
  onClose?: () => void;
}

const HP_COLORS: Record<TokenInfo['state'], string> = {
  green: 'bg-hp-ok',
  yellow: 'bg-hp-warn',
  red: 'bg-hp-low',
};

const readLabel = (n: number): string => (n === 1 ? 'Ler a página' : `Ler as ${formatNumber(n)} páginas`);

type Tab = 'indice' | 'mundo' | 'regras' | 'cronica' | 'opcoes';

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'indice', label: 'Índice', icon: 'pageIndex' },
  { id: 'mundo', label: 'Mundo', icon: 'world' },
  { id: 'regras', label: 'Regras', icon: 'rules' },
  { id: 'cronica', label: 'Crônica', icon: 'book' },
  { id: 'opcoes', label: 'Opções da Crônica', icon: 'settings' },
];

/**
 * Gaveta de Contexto (docs/interface.md#o-tome-e-a-doca): índice de páginas, edição do mundo, regras do Narrador,
 * modelo/limite, voz e leitura dos volumes arquivados. Salvar dispara `onSessionSaved`, que recalcula o HP (docs/narrador.md#hp-do-narrador).
 */
export function createDrawer(hooks: DrawerHooks): { el: HTMLElement; refresh(): void; refreshIndex(): void } {
  let tab: Tab = 'indice';
  let showArchivedPages = false;
  let models: ModelsInfo | null = null;
  let defaultRules: string | null = null;

  const tabsBar = h('div', { class: 'flex border-b border-line', role: 'tablist' });
  const content = h('div', { class: 'flex-1 overflow-y-auto p-4' });
  const el = h(
    'aside',
    { class: 'flex h-full w-full flex-col border-l border-line bg-panel', 'aria-label': 'Contexto da sessão' },
    tabsBar,
    content,
  );

  async function save(patch: Partial<Session>, okMessage: string): Promise<void> {
    try {
      const { session } = await api<{ session: Session }>('PUT', `/api/sessions/${hooks.getSession().id}/context`, patch);
      hooks.onSessionSaved(session);
      toast(okMessage, 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  function renderTabs() {
    const tabs: HTMLElement[] = TABS.map((t, idx) => {
      const align = idx === 0 ? 'tip-start ' : idx === TABS.length - 1 && !hooks.onClose ? 'tip-end ' : '';
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': t.id === tab ? 'true' : 'false',
          'aria-label': t.label,
          'data-tip': t.label,
          class: `tip ${align}flex flex-1 items-center justify-center px-2 py-2.5 font-display text-sm transition ${t.id === tab ? 'border-b-2 border-accent text-accent' : 'text-muted hover:text-ink'}`,
          onClick: () => {
            tab = t.id;
            renderTabs();
            renderContent();
          },
        },
        icon(t.icon, 18),
      );
    });
    if (hooks.onClose) {
      tabs.push(
        h(
          'button',
          {
            type: 'button',
            class: 'tip tip-end px-3 py-2 text-muted hover:text-ink lg:hidden',
            'aria-label': 'Fechar contexto',
            'data-tip': 'Fechar contexto',
            title: 'Fechar contexto',
            onClick: hooks.onClose,
          },
          icon('close', 18),
        ),
      );
    }
    mount(tabsBar, ...tabs);
  }

  function indexDialogueBadge(npcName: string | null): HTMLElement {
    return h(
      'span',
      { class: 'page-badge text-xs', 'data-index-badge': 'dialogue' },
      icon('dialogue', 12),
      npcName ? `Diálogo com ${npcName}` : 'Diálogo',
    );
  }

  function renderIndexTab() {
    const session = hooks.getSession();
    const pages = hooks.getPages?.() ?? [];
    const archives = hooks.getArchives();
    const archivedMeta = new Map((hooks.getArchivedPages?.() ?? []).map((p) => [p.order_index, p]));

    const switchInput = h('input', {
      type: 'checkbox',
      role: 'switch',
      class: 'h-4 w-4 cursor-pointer accent-[var(--accent)]',
      checked: showArchivedPages,
      'aria-label': 'Mostrar páginas arquivadas em crônicas',
      onChange: () => {
        showArchivedPages = switchInput.checked;
        renderIndexTab();
      },
    });

    const toggleRow = h(
      'label',
      { class: 'flex cursor-pointer items-center justify-between gap-2 rounded border border-line bg-main px-3 py-2 text-xs text-ink' },
      h('span', null, 'Mostrar páginas arquivadas em crônicas'),
      switchInput,
    );

    const sections: HTMLElement[] = [];

    if (hooks.getHpState && hooks.onCompact) {
      const hp = hooks.getHpState();
      const hpEl = !hp.tokens
        ? h(
            'p',
            { class: 'text-xs text-muted' },
            hp.error ? 'HP do contexto indisponível (verifique a chave da API).' : 'Calculando o HP do contexto…',
          )
        : (() => {
            const pct = Math.max(0, Math.min(100, hp.tokens.hp_percent));
            return h(
              'div',
              { class: 'space-y-1', title: `Modelo: ${hp.tokens.model}` },
              h(
                'div',
                { class: 'flex items-center justify-between gap-2 text-xs' },
                h('span', { class: 'font-display uppercase tracking-wider text-muted' }, 'HP'),
                h(
                  'span',
                  { class: 'whitespace-nowrap text-muted' },
                  `${pct.toFixed(0)}% — ${formatNumber(hp.tokens.tokens_used)} / ${formatNumber(hp.tokens.token_limit)} tokens`,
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
                h('div', { class: `h-full transition-all ${HP_COLORS[hp.tokens.state]}`, style: `width:${pct}%` }),
              ),
            );
          })();
      const compactBtn = h(
        'button',
        {
          class: `btn w-full ${hp.alertActive && !hp.inDialogue ? 'btn-pulse' : ''}`,
          type: 'button',
          disabled: hp.disabled || hp.inDialogue,
          title: hp.inDialogue ? 'Encerre o diálogo antes de compactar.' : 'Resume os capítulos antigos para liberar contexto',
          onClick: () => hooks.onCompact?.(),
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
                h('span', null, `Volume ${a.volume_number}`),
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
            onClick: () => hooks.onSelectPage?.(p.id),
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

    mount(content, h('div', { class: 'space-y-4' }, ...sections));
  }

  function textareaTab(opts: {
    label: string;
    hint: string;
    value: string;
    field: 'world_context' | 'system_rules';
    allowEmpty: boolean;
    restore?: () => Promise<string | null>;
  }) {
    let savedValue = opts.value;
    const ta = h('textarea', { class: 'composer-ta min-h-[50vh] flex-1 font-reading text-sm leading-6', 'aria-label': opts.label, value: opts.value });
    const dirtyHint = h('span', { class: 'hidden text-xs text-muted' }, 'Alterações não salvas');
    const syncDirty = () => {
      dirtyHint.classList.toggle('hidden', ta.value === savedValue);
    };
    ta.addEventListener('input', syncDirty);
    const saveBtn = h(
      'button',
      {
        class: 'btn btn-primary tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 rounded-full p-0',
        type: 'button',
        'aria-label': 'Salvar',
        'data-tip': 'Salvar alterações',
        onClick: async () => {
          if (!opts.allowEmpty && ta.value.trim() === '') {
            toast('Este campo não pode ficar vazio.', 'error');
            return;
          }
          saveBtn.disabled = true;
          await save({ [opts.field]: ta.value } as Partial<Session>, 'Contexto salvo.');
          savedValue = ta.value;
          syncDirty();
          saveBtn.disabled = false;
        },
      },
      icon('check', 16),
    );
    const restoreBtn = opts.restore
      ? h(
          'button',
          {
            class: 'btn tip tip-up tip-start h-10 w-10 sm:h-9 sm:w-9 p-0',
            type: 'button',
            'aria-label': 'Restaurar padrão',
            'data-tip': 'Restaurar padrão',
            onClick: async () => {
              const v = await opts.restore!();
              if (v !== null) {
                ta.value = v;
                syncDirty();
              }
            },
          },
          icon('undo', 16),
        )
      : null;
    mount(
      content,
      h(
        'div',
        { class: 'flex h-full flex-col gap-2' },
        h('p', { class: 'text-xs text-muted' }, opts.hint),
        h(
          'div',
          { class: 'composer flex-1' },
          ta,
          h(
            'div',
            { class: 'composer-bar composer-bar-sep' },
            h('div', { class: 'flex items-center gap-2' }, restoreBtn, dirtyHint),
            saveBtn,
          ),
        ),
      ),
    );
  }

  /** Aba unificada "Opções da Crônica": Modelo, Narração por voz e Compartilhamento por permalink. */
  async function renderOptionsTab() {
    const session = hooks.getSession();
    mount(content, h('p', { class: 'text-sm text-muted' }, 'Carregando opções da crônica…'));
    const [, tts] = await Promise.all([
      (async () => {
        try {
          models ??= await api<ModelsInfo>('GET', '/api/models');
        } catch (err) {
          toast((err as Error).message, 'error');
        }
      })(),
      (async (): Promise<TtsSettingsInfo | null> => {
        try {
          return await api<TtsSettingsInfo>('GET', '/api/settings/tts');
        } catch (err) {
          toast((err as Error).message, 'error');
          return null;
        }
      })(),
    ]);
    if (tab !== 'opcoes') return;

    const latest = hooks.getSession();
    const modelSelect = h(
      'select',
      { class: 'input', 'aria-label': 'Modelo da sessão' },
      ...(models ? modelOptions(models, latest.model, true) : [h('option', { value: '' }, 'Padrão global')]),
    );
    const limit = h('input', {
      class: 'input',
      type: 'number',
      min: '1000',
      max: '10000000',
      step: '1000',
      value: String(latest.token_limit),
      'aria-label': 'Limite de tokens',
    });

    const currentVoice = latest.tts_auto === null ? 'inherit' : latest.tts_auto ? 'on' : 'off';
    const voiceSelect = h(
      'select',
      { class: 'input', 'aria-label': 'Narração automática desta sessão' },
      h('option', { value: 'inherit', selected: currentVoice === 'inherit' }, `Herdar o padrão global (${tts?.auto_default ? 'ligada' : 'desligada'})`),
      h('option', { value: 'on', selected: currentVoice === 'on' }, 'Ligada: narrar cada página nova (inclusive as de diálogo)'),
      h('option', { value: 'off', selected: currentVoice === 'off' }, 'Desligada: só narrar quando eu pedir'),
    );

    const shareSection = latest.share_enabled
      ? h(
          'section',
          { class: 'space-y-2 border-t border-line pt-5', 'data-share-section': 'enabled' },
          h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Compartilhamento (Permalinks)'),
          h(
            'p',
            { class: 'inline-flex items-center gap-1.5 rounded border border-accent px-2.5 py-1 text-xs font-medium text-accent' },
            icon('link', 14),
            'Ativado permanentemente nesta crônica',
          ),
          h(
            'p',
            { class: 'text-xs text-muted' },
            'Cada página (no Tome e nos volumes arquivados) exibe o botão de copiar permalink (/share/p/<id>). Para evitar quebrar links já compartilhados, esta opção não pode ser desligada.',
          ),
        )
      : (() => {
          const enableBtn = h(
            'button',
            { class: 'btn btn-primary', type: 'button', 'aria-label': 'Ativar compartilhamento por permalink' },
            icon('link', 15),
            'Ativar compartilhamento',
          );
          enableBtn.addEventListener('click', async () => {
            const ok = await confirmModal(
              'Ativar compartilhamento desta crônica?',
              'Ao ativar, cada página desta crônica passará a ter um permalink público em /share/p/<id> (com capa temática) e o botão “Copiar permalink” aparecerá nas páginas. Para não quebrar links já compartilhados, esta opção é permanente e não poderá ser desligada depois.',
              { confirmLabel: 'Ativar permanentemente' },
            );
            if (!ok) return;
            enableBtn.disabled = true;
            try {
              const { session: updated } = await api<{ session: Session }>('POST', `/api/sessions/${latest.id}/share/enable`);
              hooks.onSessionSaved(updated);
              toast('Compartilhamento ativado. O botão de copiar permalink já aparece nas páginas.', 'success');
              void renderOptionsTab();
            } catch (err) {
              enableBtn.disabled = false;
              toast((err as Error).message, 'error');
            }
          });
          return h(
            'section',
            { class: 'space-y-3 border-t border-line pt-5', 'data-share-section': 'disabled' },
            h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Compartilhamento (Permalinks)'),
            h(
              'p',
              { class: 'text-xs text-muted' },
              'Habilita um link permanente por página em /share/p/<id> (com capa gerada no tema da crônica), ideal para importar páginas no ElevenReader ou compartilhar por link. Depois de ativado, não pode ser desligado.',
            ),
            enableBtn,
          );
        })();

    void session;
    mount(
      content,
      h(
        'div',
        { class: 'space-y-5' },
        h(
          'section',
          { class: 'space-y-3' },
          h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Modelo e limite de tokens'),
          h('div', null, h('label', { class: 'label' }, 'Modelo desta sessão'), modelSelect),
          h(
            'div',
            null,
            h('label', { class: 'label' }, 'Limite de tokens'),
            limit,
            h('p', { class: 'mt-1 text-xs text-muted' }, 'Define o “HP” do contexto. Atual: ' + formatNumber(latest.token_limit) + ' tokens.'),
          ),
          h(
            'button',
            {
              class: 'btn btn-primary',
              type: 'button',
              onClick: () => {
                const n = Number(limit.value);
                if (!Number.isInteger(n) || n < 1000) {
                  toast('Informe um limite inteiro de pelo menos 1.000 tokens.', 'error');
                  return;
                }
                void save({ model: modelSelect.value || null, token_limit: n }, 'Modelo e limite salvos.');
              },
            },
            'Salvar modelo',
          ),
          h('p', { class: 'text-xs text-muted' }, 'A chave da API e o modelo padrão global ficam em “Opções”, no menu inicial.'),
        ),
        tts && !tts.enabled
          ? null
          : h(
              'section',
              { class: 'space-y-3 border-t border-line pt-5' },
              h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Narração por voz'),
              h('div', null, h('label', { class: 'label' }, 'Narração automática'), voiceSelect),
              h(
                'p',
                { class: 'text-xs text-muted' },
                'Ligada, o áudio de cada página nova é gerado em segundo plano pela voz configurada, e consome tokens de voz da API. Desligada, use o ícone de alto-falante de cada página para gerar o áudio quando quiser.',
              ),
              h(
                'button',
                {
                  class: 'btn btn-primary',
                  type: 'button',
                  onClick: () =>
                    void save({ tts_auto: voiceSelect.value === 'inherit' ? null : voiceSelect.value === 'on' }, 'Narração automática salva.'),
                },
                'Salvar voz',
              ),
              h('p', { class: 'text-xs text-muted' }, 'A voz, o estilo, o modelo de voz e o padrão global ficam em “Narração por voz”, em “Opções” no menu inicial.'),
            ),
        shareSection,
      ),
    );
  }

  function renderArchiveTab() {
    const archives = hooks.getArchives();
    if (archives.length === 0) {
      mount(content, h('p', { class: 'text-sm text-muted' }, 'Nenhum volume arquivado ainda. Ao compactar a crônica, as sinopses aparecem aqui.'));
      return;
    }
    mount(
      content,
      h(
        'div',
        { class: 'space-y-4' },
        ...archives.map((a) =>
          h(
            'details',
            { class: 'rounded border border-line bg-main p-3', open: archives.length === 1 },
            h('summary', { class: 'cursor-pointer font-display text-strong' }, `Volume ${a.volume_number} — páginas ${a.covered_page_start_index} a ${a.covered_page_end_index}`),
            h('div', { class: 'mt-3 space-y-2 text-sm leading-6' }, ...paragraphs(a.summary_text).map((p) => h('p', null, p))),
            h(
              'div',
              { class: 'mt-3 flex flex-wrap items-center gap-2' },
              h('a', { class: 'btn', href: `#/s/${a.session_id}/v/${a.volume_number}` }, icon('book', 16), readLabel(a.covered_page_end_index - a.covered_page_start_index + 1)),
              createVolumeExportControl(a, { align: 'start', up: true }),
            ),
          ),
        ),
      ),
    );
  }

  async function ensureDefaultRules(): Promise<string | null> {
    if (defaultRules !== null) return defaultRules;
    try {
      defaultRules = (await api<SettingsInfo>('GET', '/api/settings')).default_system_rules;
      return defaultRules;
    } catch (err) {
      toast((err as Error).message, 'error');
      return null;
    }
  }

  function renderContent() {
    const session = hooks.getSession();
    if (tab === 'indice') {
      renderIndexTab();
    } else if (tab === 'mundo') {
      textareaTab({
        label: 'Contexto do mundo',
        hint: 'Mundo, personagens e regras do universo. Os volumes compactados da crônica são anexados aqui, sob “Crônica — Volume N”.',
        value: session.world_context,
        field: 'world_context',
        allowEmpty: true,
      });
    } else if (tab === 'regras') {
      textareaTab({
        label: 'Regras do Narrador',
        hint: 'Instruções permanentes de sistema enviadas ao Narrador em todo turno.',
        value: session.system_rules,
        field: 'system_rules',
        allowEmpty: false,
        restore: ensureDefaultRules,
      });
    } else if (tab === 'opcoes') {
      void renderOptionsTab();
    } else {
      renderArchiveTab();
    }
  }

  renderTabs();
  renderContent();
  return {
    el,
    refresh() {
      renderTabs();
      renderContent();
    },
    refreshIndex() {
      if (tab === 'indice') renderIndexTab();
    },
  };
}
