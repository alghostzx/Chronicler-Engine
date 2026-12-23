import {
  api,
  type Archive,
  type ArchivedPageSummary,
  type ModelsInfo,
  type Page,
  type Session,
  type SettingsInfo,
} from '../api';
import { icon, type IconName } from '../icons';
import { autoGrow, focusFieldOnDesktop, formatNumber, formatVolumeLabel, h, mount, openModal, paragraphs, toast } from '../dom';
import { renderIndexTabContent, type DrawerHpState } from './drawer/indexTab';
import { renderOptionsTabContent } from './drawer/optionsTab';
import { createVolumeExportControl } from './volumeExport';

export type { DrawerHpState } from './drawer/indexTab';

export interface DrawerHooks {
  getSession(): Session;
  getPages?(): Page[];
  getArchives(): Archive[];
  getArchivedPages?(): ArchivedPageSummary[];
  /** Se os controles nativos de narração em áudio estão habilitados. */
  getTtsEnabled?(): boolean;
  /** Estado atual do HP e da compactação para exibir no topo da aba Índice. */
  getHpState?(): DrawerHpState;
  /** Abre o modal de compactação da crônica. */
  onCompact?(): void;
  /** Rola o Tomo até o início da página ativa selecionada no índice. */
  onSelectPage?(pageId: string): void;
  /** Inicia reprodução contínua a partir de uma página ativa pelo índice. */
  onPlayFromHere?(page: Page): void;
  /** Abre o modal de estatísticas completas da crônica. */
  onOpenStats?(): void;
  /** Sessão atualizada pelo servidor (após salvar). */
  onSessionSaved(session: Session): void;
  /** Volume atualizado pelo servidor (título e/ou sinopse). */
  onArchiveSaved?(archive: Archive): void;
  onClose?: () => void;
}

const readLabel = (n: number): string => (n === 1 ? 'Ler a página' : `Ler as ${formatNumber(n)} páginas`);

type Tab = 'indice' | 'mundo' | 'regras' | 'cronica' | 'opcoes';

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'indice', label: 'Índice', icon: 'pageIndex' },
  { id: 'cronica', label: 'Crônica', icon: 'book' },
  { id: 'mundo', label: 'Mundo', icon: 'world' },
  { id: 'regras', label: 'Regras', icon: 'rules' },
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

  function renderIndexTab() {
    renderIndexTabContent({
      container: content,
      session: hooks.getSession(),
      pages: hooks.getPages?.() ?? [],
      archives: hooks.getArchives(),
      archivedPages: hooks.getArchivedPages?.() ?? [],
      showArchivedPages,
      ttsEnabled: hooks.getTtsEnabled?.() !== false,
      hpState: hooks.getHpState?.(),
      onToggleArchived: (show) => {
        showArchivedPages = show;
        renderIndexTab();
      },
      onCompact: hooks.onCompact,
      onSelectPage: hooks.onSelectPage,
      onPlayFromHere: hooks.onPlayFromHere,
    });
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

  function openEditArchiveModal(a: Archive): void {
    const titleInput = h('input', {
      type: 'text',
      class: 'input',
      maxlength: '160',
      value: a.title ?? '',
      placeholder: 'Ex.: O arco do trem',
      'aria-label': 'Título do volume',
    });
    const summaryTa = autoGrow(
      h('textarea', {
        class: 'composer-ta min-h-[12rem] font-reading text-sm leading-6',
        value: a.summary_text,
        'aria-label': 'Sinopse do volume',
      }),
    );
    const saveBtn = h(
      'button',
      {
        class: 'btn btn-primary tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 rounded-full p-0',
        type: 'button',
        'aria-label': 'Salvar volume',
        'data-tip': 'Salvar alterações',
      },
      icon('check', 16),
    );
    const modal = openModal(
      `Editar Volume ${a.volume_number}`,
      h(
        'div',
        { class: 'space-y-3' },
        h(
          'label',
          { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
          'Título do volume (opcional)',
          titleInput,
        ),
        h(
          'div',
          { class: 'space-y-1' },
          h('span', { class: 'block text-xs font-semibold uppercase tracking-wider text-muted' }, 'Sinopse enviada ao Narrador'),
          h(
            'div',
            { class: 'composer' },
            summaryTa,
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
              saveBtn,
            ),
          ),
        ),
      ),
    );
    saveBtn.addEventListener('click', async () => {
      if (summaryTa.value.trim() === '') {
        toast('A sinopse não pode ficar vazia.', 'error');
        return;
      }
      saveBtn.disabled = true;
      try {
        const { archive } = await api<{ archive: Archive }>('PUT', `/api/archives/${a.id}`, {
          title: titleInput.value.trim(),
          summary_text: summaryTa.value.trim(),
        });
        hooks.onArchiveSaved?.(archive);
        toast('Volume atualizado.', 'success');
        modal.close();
      } catch (err) {
        saveBtn.disabled = false;
        toast((err as Error).message, 'error');
      }
    });
    queueMicrotask(() => focusFieldOnDesktop(titleInput));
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
        ...archives.map((a) => {
          const volLabel = formatVolumeLabel(a.volume_number, a.title);
          return h(
            'details',
            { class: 'rounded border border-line bg-main p-3', open: archives.length === 1, 'data-archive-id': a.id },
            h(
              'summary',
              { class: 'cursor-pointer font-display text-strong' },
              `${volLabel} · páginas ${a.covered_page_start_index} a ${a.covered_page_end_index}`,
            ),
            h(
              'div',
              { class: 'mt-3 flex flex-wrap items-center gap-2', 'data-volume-actions': 'true' },
              h('a', { class: 'btn', href: `#/s/${a.session_id}/v/${a.volume_number}` }, icon('book', 16), readLabel(a.covered_page_end_index - a.covered_page_start_index + 1)),
              createVolumeExportControl(a, { align: 'start', up: false }),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn',
                  'aria-label': `Editar ${volLabel}`,
                  title: 'Editar título e sinopse do volume',
                  onClick: () => openEditArchiveModal(a),
                },
                icon('pencil', 15),
                'Editar',
              ),
            ),
            h(
              'div',
              { class: 'mt-3 space-y-2 border-t border-line pt-3 text-sm leading-6', 'data-volume-summary': 'true' },
              ...paragraphs(a.summary_text).map((p) => h('p', null, p)),
            ),
          );
        }),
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
        hint: 'Mundo, personagens e regras do universo. As sinopses dos volumes compactados são enviadas separadamente ao Narrador.',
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
      void renderOptionsTabContent({
        container: content,
        getSession: hooks.getSession,
        isActive: () => tab === 'opcoes',
        getModels: () => models,
        setModels: (m) => {
          models = m;
        },
        save,
        onSessionSaved: hooks.onSessionSaved,
        onOpenStats: hooks.onOpenStats,
      });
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
