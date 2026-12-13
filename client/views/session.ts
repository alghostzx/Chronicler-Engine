import {
  api,
  ApiError,
  streamDialogueRound,
  streamTurn,
  type Page,
  type Dialogue,
  type DialogueMessage,
  type DialogueParticipant,
  type SessionDetail,
  type ThemeId,
  type TokenInfo,
  type Session,
} from '../api';
import { downloadStoryMarkdown, type ExportScope } from '../download';
import {
  autoGrow,
  confirmModal,
  countPages,
  focusFieldOnDesktop,
  formatActionLine,
  formatNumber,
  h,
  mount,
  openModal,
  paragraphs,
  splitDialogueSegments,
  syncAutoGrow,
  toast,
} from '../dom';
import { audioPlayer } from '../audioPlayer';
import { setQuietReadyToasts } from '../audioUi';
import { ContinuousPlayback, type EndInfo, type StatusPage } from '../continuousPlayback';
import { askGenerate } from '../continuousUi';
import { createPlayerBar } from '../playerBar';
import { icon } from '../icons';
import { applyTheme } from '../theme';
import { createModeControl, createThemeControl, iconButton } from '../controls';
import { createDraftSync, type DraftStatus } from '../draftSync';
import { captureSendOrigin, launchSendSpark, type SendOrigin } from '../sendAnimation';
import { pageCard, pageHeader } from '../pageCard';
import { openCompaction } from './compaction';
import { createDrawer } from './drawer';

interface DialogueState {
  dialogue: Dialogue;
  messages: DialogueMessage[];
  /** O NPC sinalizou que quer encerrar (`npc_wants_to_end`): destaca o botão de encerrar. */
  wantsEnd: boolean;
  /** Aguardando a resposta do NPC. */
  waiting: boolean;
  /** Nome do NPC que está formulando sua resposta no momento (turno a turno). */
  respondingNpc?: string | null;
  /** Índice (1-based) do NPC respondendo agora. */
  respondingIndex?: number;
  /** Total de NPCs na fila da rodada atual. */
  respondingTotal?: number;
  /** Última mensagem de erro do turno que falhou (exibida no banner de Tentar novamente). */
  lastError?: string | null;
}

interface Ghost {
  text: string;
  /** Mensagem de progresso da etapa atual (ex.: escrevendo prosa, gerando cérebros dos NPCs, narrando diálogo). */
  status: string;
  /** Quando `true`, o texto do Narrador já terminou de ser escrito e o backend está preparando os cérebros do Modo Diálogo. */
  preparingDialogue?: boolean;
  /** Nomes dos personagens do diálogo em preparação, em ordem de turno. */
  dialogueNpcs?: string[];
  /** Índice (1-based) do personagem cujo cérebro está sendo gerado agora. */
  brainIndex?: number;
  /** Total de personagens cujos cérebros serão gerados. */
  brainTotal?: number;
  /** Página sendo regenerada (o fantasma ocupa o seu lugar); undefined = nova página no fim. */
  replaceId?: string;
  /** A página substituída não descarta as seguintes (narrar um diálogo cru): nada é esmaecido. */
  keepLater?: boolean;
}

/**
 * Tela da sessão: Tome Interativo (uma folha por página), Gaveta de Contexto e Doca de Ação
 * (docs/interface.md#o-tome-e-a-doca). Retorna a função de limpeza chamada pelo roteador ao sair da tela.
 */
export async function renderSession(root: HTMLElement, sessionId: string): Promise<() => void> {
  mount(root, h('p', { class: 'p-8 text-center text-muted' }, 'Abrindo o Tome…'));

  let detail: SessionDetail;
  try {
    detail = await api<SessionDetail>('GET', `/api/sessions/${sessionId}`);
  } catch (err) {
    mount(
      root,
      h(
        'div',
        { class: 'p-8 text-center' },
        h('p', { class: 'text-hp-low' }, (err as Error).message),
        h('a', { href: '#/', class: 'btn mt-4' }, 'Voltar ao menu inicial'),
      ),
    );
    return () => {};
  }

  // --- Estado ---------------------------------------------------------------------------------
  let tokens: TokenInfo | null = null;
  let tokensError = false;
  let busy = false;
  let ghost: Ghost | null = null;
  let dlg: DialogueState | null = null;
  let brainSetupDraft: {
    dialogueId: string;
    items: { npc_name: string; hint: string }[];
    generating: boolean;
  } | null = null;
  let editingId: string | null = null;
  let drawerOpen = false;
  let controller: AbortController | null = null;
  let disposed = false;

  const session = (): Session => detail.session;
  applyTheme(session().active_theme);
  document.title = `${session().title} — Chronicler Engine`;

  // --- Elementos fixos --------------------------------------------------------------------------
  const tomeScroll = h('div', { class: 'flex-1 overflow-y-auto', id: 'tome-scroll' });
  const tomePage = h('article', { class: 'mx-auto max-w-3xl space-y-6 px-3 py-6 font-reading text-lg text-ink sm:px-5 sm:py-8 prose-tome-host' });
  tomeScroll.appendChild(tomePage);
  const dock = h('footer', { class: 'shrink-0 border-t border-line bg-panel px-4 py-3' });
  // Reprodução contínua (botão "Reproduzir a partir daqui"). O player (de uma página ou do modo
  // contínuo) fica numa barra fixa entre o Tome e a Doca.
  const continuous = new ContinuousPlayback(audioPlayer, {
    fetchStatus: async () => (await api<{ pages: StatusPage[] }>('GET', `/api/sessions/${sessionId}/audio`)).pages,
    track: (p) => ({
      pageId: p.page_id,
      version: p.audio?.created_at ?? '',
      title: `Página ${p.order_index}`,
      artist: session().title,
      durationMs: p.audio?.duration_ms,
    }),
    onPageChange: (id) => {
      if (disposed) return;
      if (editingId === null) renderTome(false); // reconstruir joga fora o texto digitado numa edição
      const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      tomeScroll.querySelector(`[data-page-id="${id}"]`)?.scrollIntoView?.({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
    },
    onStatus: (pages) => syncAudio(pages),
    onEnd: (info) => {
      setQuietReadyToasts(false);
      // Terminou sozinho (ou parou numa página sem áudio): esconde a barra. Interromper/outra página/tela fechada já cuidam disso.
      if (info.kind === 'finished' || info.kind === 'blocked' || info.kind === 'failed') audioPlayer.stop();
      continuousEnded(info);
    },
  });
  const bar = createPlayerBar({
    continuous,
    title: () => session().title,
    onStopContinuous: () => {
      continuous.stop();
      audioPlayer.stop();
    },
  });

  const titleEl = h('h1', { class: 'min-w-0 flex-1 truncate font-display text-lg text-strong' }, session().title);
  const drawerWrap = h('div', { class: 'hidden absolute inset-y-0 right-0 z-30 w-full max-w-md lg:static lg:z-auto lg:w-[26rem] lg:max-w-none' });

  const hpAlertPercent = (): number => detail.hp_alert_percent ?? 20;
  const isHpAlertActive = (): boolean => {
    const limit = hpAlertPercent();
    return !!tokens && limit > 0 && tokens.hp_percent <= limit;
  };

  const drawer = createDrawer({
    getSession: session,
    getPages: () => detail.pages,
    getArchives: () => detail.archives,
    getArchivedPages: () => detail.archived_pages ?? [],
    getHpState: () => ({
      tokens,
      error: tokensError,
      alertActive: isHpAlertActive(),
      disabled: busy,
      inDialogue: !!dlg,
    }),
    onCompact: () => void compactChronicle(),
    onSelectPage: (pageId) => {
      const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      const isDesktop = typeof matchMedia === 'function' && matchMedia('(min-width: 1024px)').matches;
      if (drawerOpen && !isDesktop) toggleDrawer();
      tomeScroll.querySelector<HTMLElement>(`[data-page-id="${pageId}"]`)?.scrollIntoView?.({
        block: 'start',
        behavior: reduce ? 'auto' : 'smooth',
      });
    },
    onSessionSaved: (s) => {
      const shareChanged = detail.session.share_enabled !== s.share_enabled;
      detail = { ...detail, session: s };
      titleEl.textContent = s.title;
      if (shareChanged) renderTome(false);
      void refreshTokens(); // evento: contexto salvo → recalcula o HP
    },
    onClose: () => {
      if (drawerOpen) toggleDrawer();
    },
  });
  drawerWrap.appendChild(drawer.el);

  const themeControl = createThemeControl(session().active_theme, async (theme) => {
    applyTheme(theme);
    try {
      const { session: s } = await api<{ session: Session }>('PUT', `/api/sessions/${sessionId}/context`, { active_theme: theme });
      detail = { ...detail, session: s };
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  });

  const drawerBtn = iconButton({ icon: 'panel', label: 'Contexto da sessão', tip: 'Mostrar ou ocultar o contexto (mundo, personagens e crônica)', align: 'end', onClick: () => toggleDrawer() });
  drawerBtn.setAttribute('aria-expanded', 'false');
  const exportBtn = iconButton({ icon: 'download', label: 'Salvar em Markdown', tip: 'Salvar a crônica como arquivo Markdown (.md)', align: 'end', onClick: () => openExport() });

  function openExport(): void {
    const archived = detail.archives.reduce((n, x) => n + (x.covered_page_end_index - x.covered_page_start_index + 1), 0);
    const active = detail.pages.length;
    const scopes: { id: ExportScope; label: string; hint: string; disabled?: boolean }[] = [
      { id: 'all', label: 'Crônica completa', hint: `${countPages(active + archived)} (Tome e volumes)` },
      { id: 'active', label: 'Só o que está no Tome', hint: countPages(active) },
      { id: 'archived', label: 'Só as páginas já em volumes', hint: archived > 0 ? countPages(archived) : 'nenhum volume ainda', disabled: archived === 0 },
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
        h('p', { class: 'text-sm text-muted' }, 'O arquivo contém o título e a prosa das páginas, separadas por “---”. As páginas já resumidas em volumes continuam disponíveis. Suas instruções (prompts) não são incluídas.'),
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

  function toggleDrawer(): void {
    drawerOpen = !drawerOpen;
    drawerWrap.classList.toggle('hidden', !drawerOpen);
    drawerBtn.setAttribute('aria-expanded', String(drawerOpen));
    if (drawerOpen) drawer.refresh();
  }

  mount(
    root,
    h(
      'div',
      { class: 'app-screen' },
      h(
        'header',
        { class: 'flex shrink-0 items-center gap-1.5 border-b border-line bg-panel px-3 py-2 sm:gap-2' },
        iconButton({ icon: 'library', label: 'Voltar ao menu inicial', tip: 'Voltar ao menu inicial', align: 'start', href: '#/' }),
        titleEl,
        themeControl.el,
        createModeControl(),
        exportBtn,
        drawerBtn,
      ),
      h('div', { class: 'relative flex min-h-0 flex-1' }, h('main', { class: 'flex min-w-0 flex-1 flex-col' }, tomeScroll, bar.el, dock), drawerWrap),
    ),
  );

  // --- Dados ---------------------------------------------------------------------------------------
  /** Recalcula o HP. Chamado apenas por eventos (abrir, página gerada/regenerada, edição, contexto, compactação). */
  async function refreshTokens(): Promise<void> {
    try {
      tokens = await api<TokenInfo>('GET', `/api/sessions/${sessionId}/token-count`);
      tokensError = false;
    } catch {
      tokensError = true;
    }
    if (!disposed) {
      drawer.refreshIndex();
      renderDock();
    }
  }

  async function reloadDetail(): Promise<void> {
    detail = await api<SessionDetail>('GET', `/api/sessions/${sessionId}`);
    // Página regenerada ou descartada (ramificação): o áudio dela, se estava tocando, deixa de valer.
    audioPlayer.stopUnless(new Set(detail.pages.map((p) => p.id)));
    drawer.refresh();
  }

  async function loadDialogue(): Promise<void> {
    try {
      const r = await api<{ dialogue: Dialogue | null; messages: DialogueMessage[] }>('GET', `/api/sessions/${sessionId}/dialogue/active`);
      dlg = r.dialogue ? { dialogue: r.dialogue, messages: r.messages, wantsEnd: dlg?.dialogue.id === r.dialogue.id ? dlg.wantsEnd : false, waiting: false } : null;
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  function setBusy(v: boolean): void {
    busy = v;
    renderDock();
    renderTome(false);
  }

  // --- Tome ------------------------------------------------------------------------------------------
  function nearBottom(): boolean {
    return tomeScroll.scrollHeight - tomeScroll.scrollTop - tomeScroll.clientHeight < 160;
  }
  function scrollToEnd(): void {
    tomeScroll.scrollTop = tomeScroll.scrollHeight;
  }

  let ghostTextEl: HTMLElement | null = null;
  let ghostStatusEl: HTMLElement | null = null;

  /** Número da próxima página (absoluto): considera também as páginas já consumidas pelos volumes. */
  function nextPageIndex(): number {
    const active = detail.pages.reduce((m, x) => Math.max(m, x.order_index), 0);
    const archived = detail.archives.reduce((m, x) => Math.max(m, x.covered_page_end_index), 0);
    return Math.max(active, archived) + 1;
  }

  function ghostArticle(): HTMLElement {
    const replaced = ghost?.replaceId ? detail.pages.find((x) => x.id === ghost!.replaceId) : undefined;
    const preparing = !!ghost?.preparingDialogue;
    ghostTextEl = preparing
      ? h('div', { class: 'prose-tome', 'aria-live': 'polite' }, ...paragraphs(ghost?.text ?? '').map((p) => h('p', null, p)))
      : h('div', { class: 'cursor-blink whitespace-pre-wrap leading-8', 'aria-live': 'polite' }, ghost?.text ?? '');
    ghostStatusEl = h('span', null, ghost?.status ?? 'Escrevendo a página…');
    return h(
      'section',
      { class: 'page-card is-ghost', 'aria-label': preparing ? 'Página concluída, preparando diálogo' : 'Página sendo escrita' },
      pageHeader(replaced?.order_index ?? nextPageIndex()),
      h('div', { class: 'page-card-body' }, ghostTextEl),
      h(
        'footer',
        {
          class: 'page-card-actions justify-start gap-2 text-xs text-accent',
          'data-ghost-status': 'true',
          'aria-live': 'polite',
        },
        icon('loader', 14),
        ghostStatusEl,
      ),
    );
  }

  /** Copia o estado de áudio do servidor para as páginas da tela (sem reconstruir o Tome). */
  function syncAudio(pages: StatusPage[]): void {
    const byId = new Map(pages.map((p) => [p.page_id, p.audio]));
    for (const p of detail.pages) if (byId.has(p.id)) p.audio = byId.get(p.id) ?? null;
  }

  function continuousEnded(info: EndInfo): void {
    if (disposed) return;
    if (info.kind === 'finished') toast('Reprodução contínua concluída.', 'success');
    else if (info.kind === 'blocked') {
      if (info.reason === 'error') toast(`Parei na Página ${info.page}: a geração do áudio falhou${info.message ? ` (${info.message})` : ''}.`, 'error');
      else toast(`Parei na Página ${info.page}: ela não tem áudio.`, 'info');
    } else if (info.kind === 'failed') toast(`Reprodução contínua interrompida na Página ${info.page}: o áudio não pôde ser reproduzido.`, 'error');
    // stopped / takeover / external: o próprio usuário (ou a tela) encerrou; sem aviso.
  }

  /** "Reproduzir a partir daqui": confere o que falta, pergunta (gerar custa tokens) e inicia o modo contínuo. */
  async function playFromHere(b: Page): Promise<void> {
    const fetchPages = async () => (await api<{ pages: StatusPage[] }>('GET', `/api/sessions/${sessionId}/audio`)).pages;
    let pages: StatusPage[];
    try {
      pages = await fetchPages();
    } catch (err) {
      toast((err as Error).message, 'error');
      return;
    }
    syncAudio(pages);
    const range = pages.filter((p) => p.order_index >= b.order_index);
    const missing = range.filter((p) => !p.audio || p.audio.status === 'error');
    const generating = range.filter((p) => p.audio?.status === 'generating').length;
    let mode: 'all' | 'ready-prefix' = 'all';
    if (missing.length > 0) {
      const choice = await askGenerate({ missing: missing.map((p) => p.order_index), generating });
      if (!choice || disposed) return;
      if (choice === 'ready') mode = 'ready-prefix';
      else {
        try {
          await api('POST', `/api/sessions/${sessionId}/audio/batch`, { from_page_id: b.id });
          setQuietReadyToasts(true); // sem um aviso "ficou pronta" por página gerada
          pages = await fetchPages();
        } catch (err) {
          const e = err as ApiError;
          toast(e.code === 'missing_api_key' ? 'Configure a chave da API em “Opções”, no menu inicial, para gerar o áudio.' : e.message, 'error');
          return;
        }
        syncAudio(pages);
        if (editingId === null) renderTome(false); // as páginas em geração mostram o progresso
      }
    }
    if (disposed) return;
    if (!continuous.start({ pages, fromPageId: b.id, mode }).ok) {
      setQuietReadyToasts(false);
      toast(`A Página ${b.order_index} ainda não tem áudio: não há o que reproduzir.`, 'info');
    }
  }

  function pageArticle(b: Page, dimmed: boolean): HTMLElement {
    if (editingId === b.id) return editArticle(b);
    const laterCount = detail.pages.filter((x) => x.order_index > b.order_index).length;
    return pageCard({
      page: b,
      sessionTitle: session().title,
      dimmed,
      dropCap: b.order_index === 1,
      busy: busy || !!dlg,
      laterCount,
      onEditText: () => {
        editingId = b.id;
        renderTome(false);
      },
      onEditPrompt: () => openRegenerate(b),
      onRedoDialogue: () => void redoDialogue(b, laterCount),
      onNarrateDialogue: () => void narrateDialogue(b),
      replacing: dlg?.dialogue.redo_page_id === b.id,
      onBranch: () => void branchFrom(b, laterCount),
      onPlayFromHere: () => void playFromHere(b),
      shareEnabled: session().share_enabled,
      ttsEnabled: detail.tts_enabled !== false,
    });
  }

  function editArticle(b: Page): HTMLElement {
    const ta = autoGrow(h('textarea', { class: 'composer-ta min-h-[12rem] font-reading text-base leading-7', 'aria-label': 'Editar página', value: b.generated_text }));
    const saveBtn = h(
      'button',
      {
        class: 'btn btn-primary tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 rounded-full p-0',
        type: 'button',
        'aria-label': 'Salvar edição',
        'data-tip': 'Salvar edição',
      },
      icon('check', 16),
    );
    const cancelBtn = h(
      'button',
      {
        class: 'btn tip tip-up tip-start h-10 w-10 sm:h-9 sm:w-9 p-0',
        type: 'button',
        'aria-label': 'Cancelar',
        'data-tip': 'Cancelar edição',
        onClick: () => {
          editingId = null;
          renderTome(false);
        },
      },
      icon('close', 16),
    );
    saveBtn.addEventListener('click', async () => {
      if (ta.value.trim() === '') {
        toast('O texto da página não pode ficar vazio.', 'error');
        return;
      }
      saveBtn.disabled = true;
      try {
        const { page } = await api<{ page: Page }>('PUT', `/api/narrative/pages/${b.id}`, { generated_text: ta.value });
        detail = { ...detail, pages: detail.pages.map((x) => (x.id === page.id ? page : x)) };
        editingId = null;
        renderTome(false);
        void refreshTokens(); // evento: edição
      } catch (err) {
        saveBtn.disabled = false;
        toast((err as Error).message, 'error');
      }
    });
    queueMicrotask(() => focusFieldOnDesktop(ta));
    return h(
      'section',
      { class: 'page-card is-editing', 'data-page-id': b.id, 'data-page-index': String(b.order_index) },
      pageHeader(b.order_index),
      h(
        'div',
        { class: 'page-card-body' },
        h(
          'div',
          { class: 'composer' },
          ta,
          h(
            'div',
            { class: 'composer-bar composer-bar-sep' },
            h(
              'div',
              { class: 'flex min-w-0 items-center gap-2' },
              cancelBtn,
              h('span', { class: 'truncate text-xs text-muted' }, 'A edição manual preserva as páginas seguintes.'),
            ),
            saveBtn,
          ),
        ),
      ),
    );
  }

  /** Página que o diálogo em andamento (se for um "Refazer") substituirá ao ser encerrado. */
  function redoTarget(): Page | undefined {
    const id = dlg?.dialogue.redo_page_id;
    return id ? detail.pages.find((x) => x.id === id) : undefined;
  }

  function needsBrainSetup(): boolean {
    if (!dlg) return false;
    const parts = dlg.dialogue.participants ?? [];
    return parts.length === 0 || parts.some((p) => !p.dynamic_system_prompt || p.dynamic_system_prompt.trim() === '');
  }

  function ensureBrainSetupDraft() {
    if (!dlg) {
      brainSetupDraft = null;
      return null;
    }
    if (!brainSetupDraft || brainSetupDraft.dialogueId !== dlg.dialogue.id) {
      const parts = dlg.dialogue.participants ?? [];
      const items =
        parts.length > 0
          ? parts.map((p) => ({ npc_name: p.npc_name, hint: '' }))
          : [{ npc_name: dlg.dialogue.npc_name, hint: '' }];
      brainSetupDraft = { dialogueId: dlg.dialogue.id, items, generating: false };
    }
    return brainSetupDraft;
  }

  async function prepareDialogueBrains(): Promise<void> {
    if (!dlg) return;
    const draft = ensureBrainSetupDraft();
    if (!draft || draft.generating) return;
    const validItems = draft.items
      .map((it) => ({ npc_name: it.npc_name.trim(), hint: it.hint.trim() }))
      .filter((it) => it.npc_name.length > 0);
    if (validItems.length === 0) {
      toast('Informe o nome de ao menos um personagem para iniciar o diálogo.', 'error');
      return;
    }
    draft.generating = true;
    dlg.waiting = true;
    renderTome(false);
    renderDock();
    try {
      const res = await api<{ dialogue: Dialogue }>(
        'POST',
        `/api/dialogue/${dlg.dialogue.id}/prepare-brains`,
        {
          participants: validItems.map((it) => ({
            npc_name: it.npc_name,
            ...(it.hint ? { hint: it.hint } : {}),
          })),
        },
      );
      if (dlg && dlg.dialogue.id === res.dialogue.id) {
        dlg.dialogue = res.dialogue;
        dlg.waiting = false;
        brainSetupDraft = null;
      }
    } catch (err) {
      draft.generating = false;
      if (dlg) dlg.waiting = false;
      toast((err as Error).message, 'error');
    }
    if (!disposed) {
      renderTome(true);
      renderDock();
    }
  }

  function dialogueCard(): HTMLElement | null {
    if (ghost?.preparingDialogue) {
      const npcs = ghost.dialogueNpcs ?? [];
      const currentIdx = (ghost.brainIndex ?? 1) - 1;
      const headerNames = npcs.length > 0 ? npcs.join(', ') : '';
      return h(
        'section',
        {
          class: 'card border-accent font-sans text-base',
          'data-dialogue-loading': 'true',
          'aria-live': 'polite',
          'aria-label': 'Preparando Modo Diálogo',
        },
        h(
          'div',
          { class: 'mb-3 flex flex-wrap items-center justify-between gap-2' },
          h(
            'h3',
            { class: 'font-display text-sm uppercase tracking-wider text-accent' },
            headerNames ? `Preparando Diálogo — ${headerNames}` : 'Preparando Diálogo',
          ),
          npcs.length > 0
            ? h(
                'div',
                { class: 'flex flex-wrap items-center gap-1.5' },
                ...npcs.map((name, idx) => {
                  const done = idx < currentIdx;
                  const active = idx === currentIdx;
                  return h(
                    'span',
                    {
                      class: `inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs ${
                        active
                          ? 'border-accent text-accent font-semibold'
                          : done
                            ? 'border-line text-ink'
                            : 'border-line text-muted opacity-60'
                      }`,
                    },
                    active ? icon('loader', 12) : done ? '✓' : '🧠',
                    name,
                  );
                }),
              )
            : null,
        ),
        h(
          'div',
          { class: 'flex items-center gap-2.5 text-sm text-accent' },
          icon('loader', 16),
          h('span', null, ghost.status),
        ),
        h(
          'p',
          { class: 'mt-1.5 text-xs text-muted' },
          npcs.length > 1
            ? 'Construindo os 6 pilares psicológicos de cada personagem com base na cena recém-escrita…'
            : 'Construindo os 6 pilares psicológicos do personagem com base na cena recém-escrita…',
        ),
      );
    }
    if (!dlg || ghost) return null; // enquanto o Narrador escreve a página, o fantasma ocupa o lugar da conversa
    const d = dlg;
    const redoing = redoTarget();
    if (needsBrainSetup()) {
      const draft = ensureBrainSetupDraft()!;
      const locked = busy || draft.generating;
      return h(
        'section',
        {
          class: 'card border-accent font-sans text-base',
          'data-dialogue-setup': 'true',
          'aria-label': `Preparar diálogo com ${d.dialogue.npc_name}`,
        },
        h(
          'div',
          { class: 'mb-3 flex flex-wrap items-center justify-between gap-2' },
          h(
            'h3',
            { class: 'font-display text-sm uppercase tracking-wider text-accent' },
            'Preparar Modo Diálogo — Direção Autoral',
          ),
          h(
            'button',
            {
              class: 'btn px-2.5 py-1 text-xs',
              type: 'button',
              disabled: locked,
              title: 'Adicionar outro personagem à conversa antes de gerar os cérebros',
              'aria-label': 'Adicionar personagem ao diálogo',
              onClick: () => {
                draft.items.push({ npc_name: '', hint: '' });
                renderTome(false);
              },
            },
            '+ Personagem',
          ),
        ),
        h(
          'p',
          { class: 'mb-3 text-sm text-muted' },
          'Opcional: escreva uma direção autoral para guiar cada personagem nesta cena (ou deixe em branco), ajuste quem participa e clique em “Gerar cérebros e iniciar diálogo”.',
        ),
        h(
          'div',
          { class: 'space-y-3' },
          ...draft.items.map((item, idx) => {
            const nameInput = h('input', {
              class: 'input flex-1 text-sm',
              type: 'text',
              value: item.npc_name,
              disabled: locked,
              placeholder: 'Nome do personagem (ex.: Elena)…',
              'aria-label': `Nome do personagem ${idx + 1}`,
            });
            const hintTa = autoGrow(
              h('textarea', {
                class: 'input min-h-[2.375rem] w-full resize-y text-sm leading-5',
                rows: '1',
                value: item.hint,
                disabled: locked,
                placeholder: `Direção autoral opcional para ${item.npc_name || 'este personagem'} (ex.: ofereça um pouco do seu suco no meio da conversa)…`,
                'aria-label': item.npc_name
                  ? `Direção autoral de ${item.npc_name}`
                  : `Direção autoral do personagem ${idx + 1}`,
              }),
            );
            nameInput.addEventListener('input', () => {
              item.npc_name = nameInput.value;
              hintTa.setAttribute(
                'aria-label',
                item.npc_name.trim()
                  ? `Direção autoral de ${item.npc_name.trim()}`
                  : `Direção autoral do personagem ${idx + 1}`,
              );
            });
            hintTa.addEventListener('input', () => {
              item.hint = hintTa.value;
            });
            const removeBtn =
              draft.items.length > 1
                ? h(
                    'button',
                    {
                      class: 'btn btn-danger px-2.5 py-1 text-xs',
                      type: 'button',
                      disabled: locked,
                      'aria-label': `Remover ${item.npc_name || `personagem ${idx + 1}`}`,
                      onClick: () => {
                        draft.items.splice(idx, 1);
                        renderTome(false);
                      },
                    },
                    'Remover',
                  )
                : null;
            return h(
              'div',
              { class: 'space-y-2 rounded border border-line bg-main p-3' },
              h(
                'div',
                { class: 'flex items-center gap-2' },
                h('span', { class: 'font-display text-xs uppercase tracking-wider text-accent' }, `Personagem ${idx + 1}`),
                nameInput,
                removeBtn,
              ),
              hintTa,
            );
          }),
        ),
        draft.generating
          ? h(
              'p',
              {
                class: 'mt-3 flex items-center gap-2 text-sm text-accent',
                'data-dialogue-loading': 'true',
                'aria-live': 'polite',
              },
              icon('loader', 14),
              'Analisando a história e gerando os 6 pilares do cérebro de cada personagem…',
            )
          : null,
        h(
          'div',
          { class: 'mt-4 flex flex-wrap justify-end gap-2' },
          h(
            'button',
            {
              class: 'btn btn-danger',
              type: 'button',
              disabled: locked,
              onClick: () => void cancelDialogue(),
            },
            'Cancelar diálogo',
          ),
          h(
            'button',
            {
              class: 'btn btn-primary',
              type: 'button',
              disabled: locked,
              onClick: () => void prepareDialogueBrains(),
            },
            draft.generating ? 'Gerando cérebros…' : 'Gerar cérebros e iniciar diálogo',
          ),
        ),
      );
    }
    const playerLabel = d.dialogue.player_name ?? 'Protagonista';
    const participants = d.dialogue.participants ?? [];
    const multi = participants.length > 1 || d.dialogue.npc_name.includes(' e ');
    const controlsDisabled = busy || d.waiting;

    // Cores sequenciais da conversa (não persistidas): jogador = 1, NPCs = 2..6 (ciclando só entre 2..6).
    const npcColorMap = new Map<string, number>();
    const assignNpcSlot = (name: string): number => {
      const existing = npcColorMap.get(name);
      if (existing !== undefined) return existing;
      const slot = (npcColorMap.size % 5) + 2;
      npcColorMap.set(name, slot);
      return slot;
    };
    for (const p of participants) assignNpcSlot(p.npc_name);
    for (const m of d.messages) {
      if (m.sender === 'npc') assignNpcSlot(m.speaker_name || d.dialogue.npc_name);
    }

    return h(
      'section',
      { class: 'card border-accent font-sans text-base', 'data-dialogue-card': 'true', 'aria-label': `${redoing ? 'Refazendo diálogo' : 'Diálogo'} com ${d.dialogue.npc_name}` },
      h(
        'div',
        { class: 'mb-3 flex flex-wrap items-center justify-between gap-2' },
        h('h3', { class: 'font-display text-sm uppercase tracking-wider text-accent' }, `${redoing ? 'Refazendo diálogo' : 'Diálogo'} — ${d.dialogue.npc_name}`),
        h(
          'div',
          { class: 'flex flex-wrap items-center gap-1.5', 'aria-label': multi ? 'Personagens no diálogo' : 'Personagem no diálogo' },
          ...participants.map((p) => {
            const slot = assignNpcSlot(p.npc_name);
            return h(
              'button',
              {
                class: 'btn px-2.5 py-1 text-xs',
                type: 'button',
                disabled: controlsDisabled,
                title: `Ver e editar o cérebro de ${p.npc_name}`,
                'aria-label': `Cérebro de ${p.npc_name}`,
                'data-speaker-color': String(slot),
                onClick: () => openParticipantModal(p),
              },
              h('span', {
                class: 'dialogue-speaker-dot',
                style: `background: var(--speaker-${slot})`,
                'aria-hidden': 'true',
              }),
              `🧠 ${p.npc_name}`,
            );
          }),
          h(
            'button',
            {
              class: 'btn px-2.5 py-1 text-xs',
              type: 'button',
              disabled: controlsDisabled,
              title: 'Adicionar outro personagem à conversa',
              'aria-label': 'Adicionar personagem ao diálogo',
              onClick: () => openAddParticipantModal(),
            },
            '+ Personagem',
          ),
        ),
      ),
      redoing ? h('p', { class: 'mb-3 text-xs text-muted' }, `A página ${redoing.order_index} só é substituída quando você encerrar este novo diálogo. Descartar mantém tudo como estava.`) : null,
      d.messages.length === 0 ? h('p', { class: 'text-sm text-muted' }, `Diga algo a ${d.dialogue.npc_name} (ou use {ação} entre chaves) para começar a conversa, ou passe a vez.`) : null,
      h(
        'div',
        { class: 'space-y-2' },
        ...d.messages.flatMap((m) => {
          const isPlayer = m.sender === 'player';
          const speaker = isPlayer ? playerLabel : m.speaker_name || d.dialogue.npc_name;
          const slot = isPlayer ? 1 : assignNpcSlot(speaker);
          const colorVar = `var(--speaker-${slot})`;
          const segments = splitDialogueSegments(m.content);
          const lines = segments.map((seg) => {
            if (seg.kind === 'action') {
              return h(
                'p',
                {
                  class: 'border-l-2 pl-2.5 text-sm italic text-muted',
                  style: `border-left-color: ${colorVar}`,
                  'data-dialogue-action': 'true',
                  'data-speaker-color': String(slot),
                },
                formatActionLine(speaker, seg.text),
              );
            }
            return h(
              'p',
              { class: 'text-ink' },
              h('strong', { style: `color: ${colorVar}`, 'data-speaker-color': String(slot) }, `${speaker}: `),
              seg.text,
            );
          });
          if (isPlayer) {
            return [h('div', { class: 'dialogue-turn-player', 'data-dialogue-turn': 'player' }, ...lines)];
          }
          return lines;
        }),
        d.waiting
          ? h(
              'p',
              {
                class: 'flex items-center gap-2 text-sm text-accent',
                'data-dialogue-status': 'waiting',
                'aria-live': 'polite',
              },
              icon('loader', 14),
              d.respondingNpc
                ? (d.respondingTotal ?? 1) > 1
                  ? `${d.respondingNpc} está respondendo (${d.respondingIndex ?? 1} de ${d.respondingTotal})…`
                  : `${d.respondingNpc} está respondendo…`
                : multi
                  ? `${d.dialogue.npc_name} estão respondendo (${participants.map((p) => p.npc_name).join(' → ')})…`
                  : `${d.dialogue.npc_name} está respondendo…`,
            )
          : d.dialogue.pending_participant_id
            ? (() => {
                const pendingName =
                  d.dialogue.pending_npc_name ||
                  participants.find((p) => p.id === d.dialogue.pending_participant_id)?.npc_name ||
                  d.dialogue.npc_name;
                return h(
                  'div',
                  {
                    class:
                      'mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-hp-low bg-main px-3 py-2 text-xs text-hp-low',
                    'data-dialogue-retry': 'true',
                  },
                  h('span', null, d.lastError || `O turno de ${pendingName} falhou e aguarda nova tentativa.`),
                  h(
                    'button',
                    {
                      class: 'btn btn-primary px-3 py-1 text-xs',
                      type: 'button',
                      disabled: controlsDisabled,
                      'aria-label': 'Tentar novamente',
                      onClick: () => void retryDialogueTurn(),
                    },
                    `Tentar novamente (${pendingName})`,
                  ),
                );
              })()
            : null,
      ),
    );
  }

  /** Reconstrói o Tome. `stick` força a rolagem ao fim (novo conteúdo). */
  function renderTome(stick: boolean): void {
    const follow = stick || nearBottom();
    const target = ghost?.replaceId && !ghost.keepLater ? detail.pages.find((b) => b.id === ghost!.replaceId) : redoTarget();
    const items: (HTMLElement | null)[] = [];

    if (detail.pages.length === 0 && !ghost && !dlg) {
      items.push(
        h(
          'div',
          { class: 'py-16 text-center text-muted' },
          h('p', { class: 'font-display text-2xl text-strong' }, 'O Tome está em branco'),
          h('p', { class: 'mt-2 text-base' }, 'Descreva a cena inicial ou a primeira ação do seu personagem na Doca abaixo.'),
        ),
      );
    }
    if (detail.archives.length > 0) {
      items.push(
        h(
          'nav',
          { class: 'flex flex-wrap items-center gap-2 font-sans text-sm text-muted', 'aria-label': 'Páginas anteriores, resumidas em volumes' },
          icon('book', 16),
          h('span', null, 'Páginas já resumidas em volumes:'),
          ...detail.archives.map((a) =>
            h('a', { href: `#/s/${sessionId}/v/${a.volume_number}`, class: 'rounded border border-line px-2 py-0.5 text-ink hover:border-accent hover:text-accent' }, `Volume ${a.volume_number} · páginas ${a.covered_page_start_index} a ${a.covered_page_end_index}`),
          ),
        ),
      );
    }
    for (const b of detail.pages) {
      if (ghost && ghost.replaceId === b.id) items.push(ghostArticle());
      else items.push(pageArticle(b, !!target && b.order_index > target.order_index));
    }
    if (ghost && !ghost.replaceId) items.push(ghostArticle());
    items.push(dialogueCard());
    mount(tomePage, ...items);
    if (!ghost) {
      ghostTextEl = null;
      ghostStatusEl = null;
    }
    if (follow) scrollToEnd();
  }

  // --- Doca de Ação ---------------------------------------------------------------------------------
  let dialogueInput = '';
  /** Enquanto um turno narrativo está em voo, a caixa esvazia visualmente sem apagar o rascunho até confirmar sucesso. */
  let narrativeInFlight = false;
  let restorePulse = false;
  let dockTa: HTMLTextAreaElement | null = null;
  const DRAFT_BOX_BASE =
    'tip tip-up tip-start inline-flex h-10 w-10 sm:h-8 sm:w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-panel p-0 cursor-default focus-visible:border-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent';
  const draftDotSvg = (kind: DraftStatus): SVGSVGElement => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    const circle = document.createElementNS(ns, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '6');
    if (kind === 'saving') {
      circle.setAttribute('fill', '#eab308');
    } else if (kind === 'saved') {
      circle.setAttribute('fill', '#22c55e');
    } else if (kind === 'error') {
      circle.setAttribute('fill', '#ef4444');
    } else {
      circle.setAttribute('fill', 'currentColor');
    }
    svg.appendChild(circle);
    if (kind === 'error') {
      const bar = document.createElementNS(ns, 'rect');
      bar.setAttribute('x', '4');
      bar.setAttribute('y', '6.75');
      bar.setAttribute('width', '8');
      bar.setAttribute('height', '2.5');
      bar.setAttribute('rx', '1');
      bar.setAttribute('fill', '#ffffff');
      svg.appendChild(bar);
    }
    return svg;
  };
  const draftStatusEl = h('button', {
    type: 'button',
    class: `${DRAFT_BOX_BASE} text-strong`,
    'aria-live': 'polite',
    'data-draft-status': 'idle',
  });
  let draftTipTimer: ReturnType<typeof setTimeout> | null = null;
  const closeDraftTip = () => {
    draftStatusEl.removeAttribute('data-tip-open');
    if (draftTipTimer !== null) {
      clearTimeout(draftTipTimer);
      draftTipTimer = null;
    }
  };
  draftStatusEl.addEventListener('click', () => {
    const open = draftStatusEl.getAttribute('data-tip-open') === 'true';
    closeDraftTip();
    if (!open) {
      draftStatusEl.setAttribute('data-tip-open', 'true');
      draftTipTimer = setTimeout(closeDraftTip, 2600);
    }
  });
  draftStatusEl.addEventListener('blur', closeDraftTip);
  const paintDraftStatus = (st: DraftStatus): void => {
    draftStatusEl.setAttribute('data-draft-status', st);
    if (dlg) {
      closeDraftTip();
      mount(draftStatusEl);
      draftStatusEl.removeAttribute('data-tip');
      draftStatusEl.removeAttribute('aria-label');
      draftStatusEl.className = 'hidden';
      return;
    }
    const tips: Record<DraftStatus, string> = {
      idle: 'Rascunho: nenhum rascunho salvo',
      saving: 'Rascunho: salvando no servidor…',
      saved: 'Rascunho: salvo no servidor',
      error: 'Rascunho: sem conexão (mantido neste navegador)',
    };
    const tip = tips[st];
    draftStatusEl.replaceChildren(draftDotSvg(st));
    draftStatusEl.setAttribute('data-tip', tip);
    draftStatusEl.setAttribute('aria-label', tip);
    draftStatusEl.className = `${DRAFT_BOX_BASE} ${st === 'idle' ? 'draft-dot-idle' : 'text-muted'}`;
  };
  const draftSync = createDraftSync({
    sessionId,
    serverDraft: detail.session.draft_prompt ?? '',
    onStatusChange: paintDraftStatus,
  });

  function renderDock(): void {
    const hadFocus = !!dockTa && document.activeElement === dockTa;
    const selStart = dockTa?.selectionStart ?? 0;
    const selEnd = dockTa?.selectionEnd ?? 0;
    const inDialogue = !!dlg;
    const setupPending = needsBrainSetup();
    const preparingDialogue = !!ghost?.preparingDialogue;
    const multi = !!dlg && ((dlg.dialogue.participants?.length ?? 0) > 1 || dlg.dialogue.npc_name.includes(' e '));
    const ta = autoGrow(
      h('textarea', {
        class: 'composer-ta min-h-[3.25rem] font-reading',
        rows: '2',
        value: inDialogue ? dialogueInput : narrativeInFlight ? '' : draftSync.value,
        disabled: busy || (inDialogue && (dlg!.waiting || setupPending)),
        'aria-label': inDialogue ? 'Sua fala' : 'Instrução para o Narrador',
        placeholder: preparingDialogue
          ? 'Aguarde: preparando os cérebros dos personagens para o diálogo…'
          : setupPending
            ? 'Configure a direção autoral (opcional) no cartão acima e clique em “Gerar cérebros e iniciar diálogo”…'
            : inDialogue
              ? `Fale com ${dlg!.dialogue.npc_name}… (use {ação} entre chaves para realizar ações físicas)`
              : 'O que o seu personagem faz? Descreva a ação, a cena ou a direção da história…',
      }),
    );
    ta.addEventListener('input', () => {
      if (dlg) {
        dialogueInput = ta.value;
      } else {
        draftSync.onChange(ta.value);
      }
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void submit();
      }
    });

    const redoing = redoTarget();
    const dlgLocked = busy || !!dlg?.waiting;
    let bannerRow: HTMLElement | null = null;
    let toolbarEl: HTMLElement;

    if (inDialogue && !setupPending) {
      if (dlg!.wantsEnd) {
        bannerRow = h(
          'p',
          { class: 'text-xs text-hp-warn', 'aria-live': 'polite' },
          `${dlg!.dialogue.npc_name} ${multi ? 'desejam' : 'deseja'} encerrar a conversa.`,
        );
      }
      const concludeLabel = redoing ? `Substituir pág. ${redoing.order_index}` : 'Encerrar diálogo';
      const concludeBtn = h(
        'button',
        {
          class: `btn tip tip-up tip-start h-10 w-10 sm:h-9 sm:w-auto sm:px-3 p-0 text-xs sm:text-sm whitespace-nowrap ${dlg!.wantsEnd ? 'btn-primary btn-pulse' : ''}`,
          type: 'button',
          disabled: dlgLocked,
          'aria-label': concludeLabel,
          'data-tip': redoing
            ? `Encerrar e substituir a página ${redoing.order_index}`
            : 'Encerrar diálogo e gerar página',
          onClick: () => void concludeDialogue(),
        },
        icon('check', 16),
        h('span', { class: 'hidden sm:inline' }, redoing ? `Substituir pág. ${redoing.order_index}` : 'Encerrar'),
      );
      const cancelBtn = h(
        'button',
        {
          class: 'btn btn-danger tip tip-up tip-start h-10 w-10 sm:h-9 sm:w-9 p-0',
          type: 'button',
          disabled: dlgLocked,
          'aria-label': 'Cancelar diálogo',
          'data-tip': 'Cancelar diálogo',
          onClick: () => void cancelDialogue(),
        },
        icon('close', 16),
      );
      const passBtn = h(
        'button',
        {
          class: 'btn tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 p-0',
          type: 'button',
          disabled: dlgLocked,
          'aria-label': 'Passar a vez',
          'data-tip': multi
            ? 'Passar a vez (deixar os personagens conversarem)'
            : `Passar a vez (deixar ${dlg!.dialogue.npc_name} reagir)`,
          onClick: () => void passDialogueTurn(),
        },
        icon('skipForward', 16),
      );
      const speakBtn = h(
        'button',
        {
          class: 'btn btn-primary tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 rounded-full p-0',
          type: 'button',
          disabled: dlgLocked,
          'aria-label': busy ? 'Narrando…' : 'Falar',
          'data-tip': busy ? 'Narrando…' : 'Falar (Ctrl+Enter)',
          onClick: () => void submit(),
        },
        busy || dlg!.waiting ? icon('loader', 16) : icon('sendUp', 16),
      );
      toolbarEl = h(
        'div',
        { class: 'composer-bar', 'data-dialogue-actions': 'true' },
        h('div', { class: 'flex items-center gap-1.5' }, concludeBtn, cancelBtn),
        h('div', { class: 'flex items-center gap-1.5' }, passBtn, speakBtn),
      );
    } else if (inDialogue && setupPending) {
      toolbarEl = h(
        'div',
        { class: 'composer-bar' },
        h('span', { class: 'font-display text-xs text-accent sm:text-sm' }, `Preparando diálogo — ${dlg!.dialogue.npc_name}`),
        h(
          'button',
          {
            class: 'btn btn-danger tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-auto sm:px-3 p-0 text-xs sm:text-sm',
            type: 'button',
            disabled: dlgLocked,
            'aria-label': 'Cancelar diálogo',
            'data-tip': 'Cancelar diálogo',
            onClick: () => void cancelDialogue(),
          },
          icon('close', 16),
          h('span', { class: 'hidden sm:inline' }, 'Cancelar diálogo'),
        ),
      );
    } else {
      if (preparingDialogue) {
        bannerRow = h(
          'div',
          { class: 'flex items-center gap-2 text-xs text-accent', 'aria-live': 'polite' },
          icon('loader', 14),
          h('span', { class: 'font-display uppercase tracking-wider' }, ghost!.status),
        );
      } else if (isHpAlertActive()) {
        bannerRow = h(
          'button',
          {
            class: 'btn btn-danger btn-pulse w-full sm:w-auto h-9 px-3 py-0 text-xs whitespace-nowrap',
            type: 'button',
            disabled: busy,
            'data-hp-alert': 'true',
            title: `HP do contexto em ${Math.round(tokens!.hp_percent)}% (limite de alerta: ${hpAlertPercent()}%). Clique para compactar a crônica.`,
            onClick: () => void compactChronicle(),
          },
          `HP baixo (${Math.round(tokens!.hp_percent)}%) — Compactar`,
        );
      }
      const sendLabel = preparingDialogue ? 'Preparando diálogo…' : busy ? 'Narrando…' : 'Enviar';
      const sendBtn = h(
        'button',
        {
          class: 'btn btn-primary tip tip-up tip-end h-10 w-10 sm:h-9 sm:w-9 rounded-full p-0',
          type: 'button',
          disabled: busy,
          'aria-label': sendLabel,
          'data-tip': busy ? sendLabel : 'Enviar (Ctrl+Enter)',
          onClick: () => void submit(),
        },
        busy || preparingDialogue ? icon('loader', 16) : icon('sendUp', 16),
      );
      toolbarEl = h(
        'div',
        { class: 'composer-bar' },
        draftStatusEl,
        h(
          'div',
          { class: 'flex items-center gap-2' },
          h('span', { class: 'hidden text-xs text-muted sm:inline' }, 'Ctrl+Enter'),
          sendBtn,
        ),
      );
    }

    paintDraftStatus(draftSync.status);
    drawer.refreshIndex();
    const composerClass = restorePulse ? 'composer composer-restore-pulse' : 'composer';
    restorePulse = false;
    mount(
      dock,
      h('div', { class: 'mx-auto max-w-3xl space-y-2' }, bannerRow, h('div', { class: composerClass }, ta, toolbarEl)),
    );
    // Preserva foco e cursor quando a doca é reconstruída (ex.: HP recalculado enquanto o jogador digita).
    if (hadFocus) {
      ta.focus();
      ta.setSelectionRange(selStart, selEnd);
    } else if (!busy && !(inDialogue && dlg!.waiting) && document.activeElement === document.body && !editingId && !document.querySelector('[role=dialog]')) {
      focusFieldOnDesktop(ta);
    }
    dockTa = ta;
  }

  // --- Ações ----------------------------------------------------------------------------------------
  /** Executa um turno narrativo (SSE). Retorna true se uma página foi persistida. */
  async function runTurn(url: string, body: unknown, replaceId?: string, keepLater = false, sparkOrigin?: SendOrigin | null): Promise<boolean> {
    if (busy) return false;
    controller = new AbortController();
    const isDialogueNarration = url.endsWith('/conclude') || url.endsWith('/narrate-dialogue');
    ghost = {
      text: '',
      status: isDialogueNarration ? 'Transformando as falas do diálogo em prosa literária…' : 'Escrevendo a página…',
      replaceId,
      keepLater,
    };
    ghostTextEl = null;
    ghostStatusEl = null;
    setBusy(true);
    renderTome(true);
    if (sparkOrigin) {
      launchSendSpark(
        sparkOrigin,
        () => dockTa,
        () => ghostTextEl ?? ghostStatusEl ?? tomePage,
      );
    }

    let gotPage = false;
    let newDialogue = false;
    try {
      await streamTurn(
        url,
        body,
        {
          onChunk: (text) => {
            if (!ghost) return;
            ghost.text += text;
            const follow = nearBottom();
            if (ghostTextEl) ghostTextEl.textContent = ghost.text;
            if (follow) scrollToEnd();
          },
          onStatus: (st) => {
            if (!ghost) return;
            ghost.status = st.message;
            if (st.phase === 'generating_brain') {
              ghost.preparingDialogue = true;
              if (st.npc_names && st.npc_names.length > 0) ghost.dialogueNpcs = st.npc_names;
              else if (st.npc_name && !ghost.dialogueNpcs) ghost.dialogueNpcs = [st.npc_name];
              if (st.index !== undefined) ghost.brainIndex = st.index;
              if (st.total !== undefined) ghost.brainTotal = st.total;
              renderTome(true);
              renderDock();
              return;
            }
            if (ghostStatusEl) ghostStatusEl.textContent = st.message;
          },
          onRetry: (attempt, of) => {
            // O Narrador alterou alguma fala: a prosa anterior foi descartada e ele escreve de novo.
            if (ghost) {
              ghost.text = '';
              ghost.status = `Reescrevendo a página para preservar as falas (tentativa ${attempt} de ${of})…`;
            }
            if (ghostTextEl) ghostTextEl.textContent = '';
            if (ghostStatusEl && ghost) ghostStatusEl.textContent = ghost.status;
            toast(`O Narrador alterou uma fala; reescrevendo a página (tentativa ${attempt} de ${of})…`, 'info');
          },
          onPage: (_page, _discarded, narration) => {
            gotPage = true;
            if (narration === 'fallback') {
              toast('O Narrador não conseguiu manter as falas intactas; a conversa foi salva como transcrição. Use “Narrar diálogo” na página para tentar de novo.', 'info');
            }
          },
          onDialogueTrigger: () => {
            newDialogue = true;
          },
          onError: (message) => toast(message, 'error'),
        },
        controller.signal,
      );
    } catch (err) {
      toast(err instanceof ApiError ? (err.code === 'missing_api_key' ? 'Configure a chave da API em “Opções”, no menu inicial.' : err.message) : 'Falha inesperada.', 'error');
    }
    controller = null;
    if (disposed) return gotPage;

    ghost = null;
    try {
      if (gotPage) {
        await reloadDetail();
        if (newDialogue || dlg) await loadDialogue();
      }
    } catch (err) {
      toast((err as Error).message, 'error');
    }
    busy = false;
    renderTome(gotPage);
    renderDock();
    if (gotPage) void refreshTokens(); // evento: página gerada/regenerada
    return gotPage;
  }

  async function submit(): Promise<void> {
    if (busy) return;
    if (dlg) {
      const text = dialogueInput.trim();
      if (text === '') return;
      const origin = captureSendOrigin(dockTa);
      const savedInput = dialogueInput;
      dialogueInput = '';
      await sendDialogueMessage(text, origin, savedInput);
      return;
    }
    const text = draftSync.value.trim();
    if (text === '') return;
    const origin = captureSendOrigin(dockTa);
    narrativeInFlight = true;
    const ok = await runTurn(`/api/sessions/${sessionId}/narrative/next`, { player_instruction: text }, undefined, false, origin);
    narrativeInFlight = false;
    if (ok) {
      draftSync.clearConfirmed();
    } else {
      restorePulse = true;
    }
    if (!disposed) renderDock();
  }

  function openRegenerate(b: Page): void {
    const later = detail.pages.filter((x) => x.order_index > b.order_index).length;
    const ta = autoGrow(
      h('textarea', {
        class: 'composer-ta min-h-[8rem] font-reading',
        'aria-label': 'Instrução do jogador',
        value: b.player_instruction ?? '',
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
            go,
          ),
        ),
      ),
    );
    go.addEventListener('click', () => {
      const instruction = ta.value.trim();
      if (instruction === '') {
        toast('Informe a instrução do jogador.', 'error');
        return;
      }
      modal.close();
      void runTurn(`/api/narrative/pages/${b.id}/regenerate`, { player_instruction: instruction, confirm_truncate: later > 0 }, b.id);
    });
  }

  async function branchFrom(b: Page, later: number): Promise<void> {
    if (later === 0) {
      toast('Esta já é a última página; continue a história na Doca.', 'info');
      return;
    }
    const ok = await confirmModal(
      'Ramificar a partir daqui',
      `A história volta a este ponto e ${later === 1 ? 'a página seguinte será descartada' : `as ${countPages(later)} seguintes serão descartadas`} definitivamente. Deseja continuar?`,
      { danger: true, confirmLabel: 'Descartar e ramificar' },
    );
    if (!ok) return;
    try {
      await api('POST', `/api/narrative/pages/${b.id}/branch`, { confirm_truncate: true });
      await reloadDetail();
      renderTome(true);
      void refreshTokens();
      toast('Ramificação criada. Continue a história a partir desta página.', 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  async function compactChronicle(): Promise<void> {
    if (busy || dlg) return;
    const ok = await openCompaction(sessionId, detail.pages, detail.archives.length + 1);
    if (!ok) return;
    try {
      await reloadDetail();
      renderTome(false);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
    void refreshTokens(); // evento: compactação consolidada
  }

  // --- Diálogo ----------------------------------------------------------------------------------------
  async function runDialogueRound(
    payload: { message?: string; pass_turn?: boolean; retry_pending?: boolean },
    sparkOrigin?: SendOrigin | null,
    restoreOnFailure?: string,
  ): Promise<void> {
    if (!dlg || dlg.waiting) return;
    const state = dlg;
    state.waiting = true;
    state.respondingNpc = null;
    state.lastError = null;
    let playerTurnAccepted = false;
    renderTome(true);
    renderDock();
    if (sparkOrigin) {
      launchSendSpark(
        sparkOrigin,
        () => dockTa,
        () => tomePage.querySelector<HTMLElement>('[data-dialogue-card]') ?? tomePage,
      );
    }
    try {
      await streamDialogueRound(state.dialogue.id, payload, {
        onPlayerTurn: (playerMsg) => {
          playerTurnAccepted = true;
          state.messages = [...state.messages, playerMsg];
          if (payload.message !== undefined) dialogueInput = '';
          if (!disposed) {
            renderTome(true);
            renderDock();
          }
        },
        onStatus: (st) => {
          state.respondingNpc = st.npc_name;
          state.respondingIndex = st.index;
          state.respondingTotal = st.total;
          if (!disposed) renderTome(true);
        },
        onNpcTurn: (npcMsg, wantsEnd) => {
          state.messages = [...state.messages, npcMsg];
          if (wantsEnd) state.wantsEnd = true;
          if (!disposed) {
            renderTome(true);
            renderDock();
          }
        },
        onDone: (info) => {
          if (info.npc_wants_to_end) state.wantsEnd = true;
          state.dialogue = { ...state.dialogue, pending_participant_id: null, pending_npc_name: null };
          state.lastError = null;
        },
        onError: (err) => {
          state.dialogue = {
            ...state.dialogue,
            pending_participant_id: err.pending_participant_id,
            pending_npc_name: err.pending_npc_name,
          };
          state.lastError = err.message;
          toast(err.message, 'error');
        },
      });
    } catch (err) {
      toast((err as Error).message, 'error');
    }
    state.waiting = false;
    state.respondingNpc = null;
    if (restoreOnFailure !== undefined && !playerTurnAccepted) {
      dialogueInput = restoreOnFailure;
      restorePulse = true;
    }
    if (disposed) return;
    renderTome(true);
    renderDock();
  }

  async function sendDialogueMessage(text: string, sparkOrigin?: SendOrigin | null, restoreOnFailure?: string): Promise<void> {
    await runDialogueRound({ message: text }, sparkOrigin, restoreOnFailure);
  }

  async function passDialogueTurn(): Promise<void> {
    await runDialogueRound({ pass_turn: true });
  }

  async function retryDialogueTurn(): Promise<void> {
    await runDialogueRound({ retry_pending: true });
  }

  function openParticipantModal(p: DialogueParticipant): void {
    if (!dlg) return;
    const dId = dlg.dialogue.id;
    const canRemove = (dlg.dialogue.participants?.length ?? 0) > 1;
    const nameInput = h('input', {
      class: 'input',
      type: 'text',
      value: p.npc_name,
      'aria-label': 'Nome do personagem',
    });
    const hintInput = autoGrow(
      h('textarea', {
        class: 'input min-h-[2.375rem] w-full resize-y text-sm leading-5',
        rows: '1',
        placeholder: 'Direção autoral para editar ou gerar o cérebro com IA (ex.: está mentindo sobre a chave)…',
        'aria-label': 'Direção autoral para gerar com IA',
      }),
    );
    const brainTa = autoGrow(
      h('textarea', {
        class: 'input min-h-[10rem] font-reading text-sm leading-6',
        value: p.dynamic_system_prompt,
        'aria-label': 'Cérebro do personagem',
      }),
    );
    const editAiBtn = h(
      'button',
      {
        class: 'btn whitespace-nowrap text-xs',
        type: 'button',
        title: 'Altera o cérebro atual mantendo sua base, aplicando a conversa até agora e a direção autoral',
      },
      'Editar cérebro com IA',
    );
    const genBtn = h(
      'button',
      {
        class: 'btn whitespace-nowrap text-xs',
        type: 'button',
        title: 'Gera um cérebro novo do zero a partir da história, da conversa e da direção autoral',
      },
      'Gerar cérebro com IA',
    );
    const genStatusText = h('span', null, 'Analisando a história e gerando os 6 pilares do cérebro…');
    const genStatus = h(
      'p',
      { class: 'hidden items-center gap-2 text-xs text-accent', 'data-brain-loading': 'true', 'aria-live': 'polite' },
      icon('loader', 14),
      genStatusText,
    );
    const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Salvar cérebro');
    const removeBtn = canRemove
      ? h('button', { class: 'btn btn-danger mr-auto', type: 'button' }, 'Remover da conversa')
      : null;

    const modal = openModal(
      `Cérebro — ${p.npc_name}`,
      h(
        'div',
        { class: 'space-y-3' },
        h('p', { class: 'text-sm text-muted' }, 'Veja ou altere a persona, segredos, humor e objetivos deste personagem durante o diálogo.'),
        h(
          'label',
          { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
          'Nome do personagem',
          nameInput,
        ),
        h(
          'div',
          { class: 'space-y-2' },
          hintInput,
          h('div', { class: 'flex flex-wrap items-center justify-end gap-2' }, editAiBtn, genBtn),
        ),
        genStatus,
        h(
          'label',
          { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
          'Cérebro (dynamic_system_prompt)',
          brainTa,
        ),
        h(
          'div',
          { class: 'flex flex-wrap items-center justify-end gap-2 pt-1' },
          removeBtn,
          h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Cancelar'),
          saveBtn,
        ),
      ),
    );

    const setAiBusy = (mode: 'edit' | 'generate' | null): void => {
      const active = mode !== null;
      editAiBtn.disabled = active;
      genBtn.disabled = active;
      saveBtn.disabled = active;
      editAiBtn.textContent = mode === 'edit' ? 'Editando…' : 'Editar cérebro com IA';
      genBtn.textContent = mode === 'generate' ? 'Gerando…' : 'Gerar cérebro com IA';
      if (mode === 'edit') {
        genStatusText.textContent = 'Atualizando o cérebro atual com a conversa e a direção autoral…';
      } else if (mode === 'generate') {
        genStatusText.textContent = 'Analisando a história e gerando os 6 pilares do cérebro…';
      }
      genStatus.classList.toggle('hidden', !active);
      genStatus.classList.toggle('flex', active);
    };

    editAiBtn.addEventListener('click', async () => {
      const npcName = nameInput.value.trim();
      const currentBrain = brainTa.value.trim();
      if (!npcName) {
        toast('Informe o nome do personagem antes de editar o cérebro.', 'error');
        return;
      }
      if (!currentBrain) {
        toast('Não há cérebro atual para editar. Use “Gerar cérebro com IA” para criar um do zero.', 'error');
        return;
      }
      setAiBusy('edit');
      try {
        const res = await api<{ dynamic_system_prompt: string }>(
          'POST',
          `/api/dialogue/${dId}/participants/edit-brain`,
          {
            npc_name: npcName,
            current_brain: currentBrain,
            ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}),
          },
        );
        brainTa.value = res.dynamic_system_prompt;
        syncAutoGrow(brainTa);
        toast('Cérebro atualizado pela IA. Revise e clique em “Salvar cérebro”.', 'info');
      } catch (err) {
        toast((err as Error).message, 'error');
      } finally {
        setAiBusy(null);
      }
    });

    genBtn.addEventListener('click', async () => {
      const npcName = nameInput.value.trim();
      if (!npcName) {
        toast('Informe o nome do personagem antes de gerar o cérebro.', 'error');
        return;
      }
      setAiBusy('generate');
      try {
        const res = await api<{ dynamic_system_prompt: string }>(
          'POST',
          `/api/dialogue/${dId}/participants/generate-brain`,
          { npc_name: npcName, ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}) },
        );
        brainTa.value = res.dynamic_system_prompt;
        syncAutoGrow(brainTa);
        toast('Cérebro gerado pela IA. Revise e clique em “Salvar cérebro”.', 'info');
      } catch (err) {
        toast((err as Error).message, 'error');
      } finally {
        setAiBusy(null);
      }
    });

    saveBtn.addEventListener('click', async () => {
      const npcName = nameInput.value.trim();
      const prompt = brainTa.value.trim();
      if (!npcName || !prompt) {
        toast('O nome e o cérebro do personagem não podem ficar vazios.', 'error');
        return;
      }
      saveBtn.disabled = true;
      try {
        const res = await api<{
          participant: DialogueParticipant;
          dialogue: Dialogue;
          messages: DialogueMessage[];
        }>('PUT', `/api/dialogue/${dId}/participants/${p.id}`, {
          npc_name: npcName,
          dynamic_system_prompt: prompt,
        });
        if (dlg && dlg.dialogue.id === dId) {
          dlg.dialogue = res.dialogue;
          dlg.messages = res.messages;
          renderTome(false);
          renderDock();
        }
        modal.close();
        toast(`Cérebro de ${res.participant.npc_name} atualizado.`, 'success');
      } catch (err) {
        saveBtn.disabled = false;
        toast((err as Error).message, 'error');
      }
    });

    removeBtn?.addEventListener('click', async () => {
      removeBtn.disabled = true;
      try {
        const res = await api<{ dialogue: Dialogue }>('DELETE', `/api/dialogue/${dId}/participants/${p.id}`);
        if (dlg && dlg.dialogue.id === dId) {
          dlg.dialogue = res.dialogue;
          renderTome(false);
          renderDock();
        }
        modal.close();
        toast(`${p.npc_name} saiu da conversa.`, 'info');
      } catch (err) {
        removeBtn.disabled = false;
        toast((err as Error).message, 'error');
      }
    });
  }

  function openAddParticipantModal(): void {
    if (!dlg) return;
    const dId = dlg.dialogue.id;
    const nameInput = h('input', {
      class: 'input',
      type: 'text',
      placeholder: 'Ex.: Guarda Real, Mercador…',
      'aria-label': 'Nome do novo personagem',
    });
    const hintInput = autoGrow(
      h('textarea', {
        class: 'input min-h-[2.375rem] flex-1 resize-y text-sm leading-5',
        rows: '1',
        placeholder: 'Opcional: quem é este personagem ou o que quer na cena…',
        'aria-label': 'Direção autoral para gerar com IA',
      }),
    );
    const brainTa = autoGrow(
      h('textarea', {
        class: 'input min-h-[10rem] font-reading text-sm leading-6',
        placeholder:
          'Descreva quem é o personagem, sua personalidade, humor atual, o que sabe sobre a cena e seus objetivos (ou clique em “Gerar cérebro com IA”)…',
        'aria-label': 'Cérebro do novo personagem',
      }),
    );
    const genBtn = h('button', { class: 'btn whitespace-nowrap text-xs', type: 'button' }, 'Gerar cérebro com IA');
    const genStatus = h(
      'p',
      { class: 'hidden items-center gap-2 text-xs text-accent', 'data-brain-loading': 'true', 'aria-live': 'polite' },
      icon('loader', 14),
      h('span', null, 'Analisando a história e gerando os 6 pilares do cérebro…'),
    );
    const addBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Adicionar ao diálogo');

    const modal = openModal(
      'Adicionar personagem ao diálogo',
      h(
        'div',
        { class: 'space-y-3' },
        h(
          'p',
          { class: 'text-sm text-muted' },
          'Inclua mais um personagem na roda de conversa para participar da fila sequencial de turnos.',
        ),
        h(
          'label',
          { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
          'Nome do personagem',
          nameInput,
        ),
        h('div', { class: 'flex flex-wrap items-end gap-2' }, hintInput, genBtn),
        genStatus,
        h(
          'label',
          { class: 'block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
          'Cérebro (dynamic_system_prompt)',
          brainTa,
        ),
        h(
          'div',
          { class: 'flex justify-end gap-2 pt-1' },
          h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, 'Cancelar'),
          addBtn,
        ),
      ),
    );

    genBtn.addEventListener('click', async () => {
      const npcName = nameInput.value.trim();
      if (!npcName) {
        toast('Informe o nome do personagem antes de gerar o cérebro.', 'error');
        return;
      }
      genBtn.disabled = true;
      genBtn.textContent = 'Gerando…';
      genStatus.classList.remove('hidden');
      genStatus.classList.add('flex');
      try {
        const res = await api<{ dynamic_system_prompt: string }>(
          'POST',
          `/api/dialogue/${dId}/participants/generate-brain`,
          { npc_name: npcName, ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}) },
        );
        brainTa.value = res.dynamic_system_prompt;
        syncAutoGrow(brainTa);
        toast('Cérebro sugerido pela IA.', 'info');
      } catch (err) {
        toast((err as Error).message, 'error');
      } finally {
        genBtn.disabled = false;
        genBtn.textContent = 'Gerar cérebro com IA';
        genStatus.classList.add('hidden');
        genStatus.classList.remove('flex');
      }
    });

    addBtn.addEventListener('click', async () => {
      const npcName = nameInput.value.trim();
      const prompt = brainTa.value.trim();
      if (!npcName || !prompt) {
        toast('Informe o nome e o cérebro do personagem.', 'error');
        return;
      }
      addBtn.disabled = true;
      try {
        const res = await api<{ participant: DialogueParticipant; dialogue: Dialogue }>(
          'POST',
          `/api/dialogue/${dId}/participants`,
          { npc_name: npcName, dynamic_system_prompt: prompt },
        );
        if (dlg && dlg.dialogue.id === dId) {
          dlg.dialogue = res.dialogue;
          renderTome(false);
          renderDock();
        }
        modal.close();
        toast(`${res.participant.npc_name} entrou na conversa.`, 'success');
      } catch (err) {
        addBtn.disabled = false;
        toast((err as Error).message, 'error');
      }
    });
  }

  async function concludeDialogue(): Promise<void> {
    if (!dlg || busy) return;
    if (dlg.messages.length === 0) {
      toast('Troque ao menos uma fala antes de encerrar, ou use “Descartar”.', 'info');
      return;
    }
    // O Narrador escreve a página em prosa em volta das falas (literais). Num "Refazer", o fantasma
    // ocupa o lugar da página antiga; se a narração falhar, o diálogo continua ativo e nada muda.
    await runTurn(`/api/dialogue/${dlg.dialogue.id}/conclude`, {}, redoTarget()?.id);
  }

  /** "Narrar diálogo": reescreve em prosa uma página de diálogo crua, mantendo as falas e as páginas seguintes. */
  async function narrateDialogue(b: Page): Promise<void> {
    if (busy || dlg) return;
    const ok = await confirmModal(
      'Narrar diálogo',
      'O Narrador escreverá a prosa em volta das falas, que ficam exatamente como estão. As demais páginas não mudam. Isso consome tokens, e a página só é trocada se o resultado mantiver as falas intactas.',
      { confirmLabel: 'Narrar diálogo' },
    );
    if (!ok) return;
    await runTurn(`/api/narrative/pages/${b.id}/narrate-dialogue`, {}, b.id, true);
  }

  /** "Refazer diálogo": abre um novo diálogo; a página só é substituída ao encerrá-lo (descartar mantém tudo). */
  async function redoDialogue(b: Page, later: number): Promise<void> {
    if (busy || dlg) return;
    const ok = await confirmModal(
      'Refazer diálogo',
      `Você conversará de novo com ${b.npc_name ?? 'o interlocutor'}, e a página ${b.order_index} só é substituída quando encerrar o novo diálogo; se descartar, tudo continua como está.${
        later > 0 ? ` Ao encerrar, ${later === 1 ? 'a página seguinte será descartada' : `as ${countPages(later)} seguintes serão descartadas`} definitivamente.` : ''
      }`,
      { danger: later > 0, confirmLabel: 'Refazer diálogo' },
    );
    if (!ok) return;
    try {
      const r = await api<{ dialogue: Dialogue; messages: DialogueMessage[] }>('POST', `/api/narrative/pages/${b.id}/redo-dialogue`, { confirm_truncate: later > 0 });
      dlg = { dialogue: r.dialogue, messages: r.messages, wantsEnd: false, waiting: false };
      dialogueInput = '';
      renderTome(true);
      renderDock();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  async function cancelDialogue(): Promise<void> {
    if (!dlg) return;
    const redoing = redoTarget();
    const yes = await confirmModal(
      'Descartar diálogo',
      redoing ? `Descartar esta nova conversa? A página ${redoing.order_index} continua como está.` : 'Descartar esta conversa? Nada dela será salvo na crônica.',
      { danger: true, confirmLabel: 'Descartar' },
    );
    if (!yes) return;
    try {
      await api('POST', `/api/dialogue/${dlg.dialogue.id}/cancel`);
      dlg = null;
      renderTome(false);
      renderDock();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  // --- Início ------------------------------------------------------------------------------------------
  if (detail.active_dialogue) await loadDialogue(); // reconexão pós-reload
  renderTome(true);
  renderDock();
  void refreshTokens(); // evento: abrir a sessão

  return () => {
    disposed = true;
    closeDraftTip();
    draftSync.dispose();
    controller?.abort();
    continuous.dispose();
    bar.dispose();
    setQuietReadyToasts(false);
    audioPlayer.stop();
    document.title = 'Chronicler Engine';
  };
}
