import {
  api,
  ApiError,
  cancelActiveJob,
  deletePendingWork,
  dismissActiveJob,
  streamActiveJob,
  streamDialogueRound,
  streamTurn,
  type ActiveJobSnapshot,
  type CompactionPreview,
  type Page,
  type Dialogue,
  type DialogueMessage,
  type DialogueParticipant,
  type PendingComposedPayload,
  type PendingCompactionPayload,
  type PendingNpcBrainPayload,
  type SessionDetail,
  type TokenInfo,
  type Session,
} from '../api';
import {
  autoGrow,
  confirmModal,
  countPages,
  focusFieldOnDesktop,
  formatVolumeLabel,
  h,
  mount,
  openModal,
  paragraphs,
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
import { createDraftSync } from '../draftSync';
import { captureSendOrigin, launchSendSpark, type SendOrigin } from '../sendAnimation';
import { pageCard, pageHeader } from '../pageCard';
import { openCompaction } from './compaction';
import { createDrawer } from './drawer';
import { openStatsModal } from './statsModal';
import { openComposedPromptModal, openEditPartsModal } from './session/composedPartsModals';
import { openDecomposeModal, type DecomposePlan } from './session/decomposeModal';
import { renderDialogueCard } from './session/dialogueCard';
import { createDraftStatusWidget, renderDockView } from './session/dock';
import { openExportModal, openRegenerateModal } from './session/modals';
import { openAddParticipantModal, openParticipantModal } from './session/participantModals';
import type { BrainSetupDraft, DialogueState, Ghost } from './session/types';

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
  let brainSetupDraft: BrainSetupDraft | null = null;
  let editingId: string | null = null;
  let drawerOpen = false;
  let controller: AbortController | null = null;
  let disposed = false;
  /** Controla qual modal de trabalho pendente está aberto para nunca abrir duplicatas via espelho SSE. */
  let activeModal: 'decompose' | 'compaction' | 'npc_brain' | null = null;
  let closeActiveModal: (() => void) | null = null;
  /** ID do job assíncrono já anexado neste cliente (evita reconexão duplicada). */
  let attachedJobId: string | null = null;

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
    getTtsEnabled: () => detail.tts_enabled !== false,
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
    onPlayFromHere: (page) => void playFromHere(page),
    onOpenStats: () => {
      openStatsModal({
        sessionId,
        sessionTitle: session().title,
        onJumpToPage: (ref) => {
          if (ref.is_archived && ref.volume_number !== null) {
            window.location.hash = `#/s/${sessionId}/v/${ref.volume_number}?p=${ref.order_index}`;
            return;
          }
          const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
          const isDesktop = typeof matchMedia === 'function' && matchMedia('(min-width: 1024px)').matches;
          if (drawerOpen && !isDesktop) toggleDrawer();
          tomeScroll.querySelector<HTMLElement>(`[data-page-id="${ref.id}"]`)?.scrollIntoView?.({
            block: 'start',
            behavior: reduce ? 'auto' : 'smooth',
          });
        },
      });
    },
    onSessionSaved: (s) => {
      const shareChanged = detail.session.share_enabled !== s.share_enabled;
      detail = { ...detail, session: s };
      titleEl.textContent = s.title;
      if (shareChanged) {
        renderTome(false);
        drawer.refreshIndex();
      }
      void refreshTokens(); // evento: contexto salvo → recalcula o HP
    },
    onArchiveSaved: (a) => {
      detail = { ...detail, archives: detail.archives.map((x) => (x.id === a.id ? a : x)) };
      drawer.refresh();
      renderTome(false);
      void refreshTokens(); // sinopse/título alterado → recalcula o HP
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
  const exportBtn = iconButton({ icon: 'download', label: 'Salvar em Markdown', tip: 'Salvar a crônica como arquivo Markdown (.md)', align: 'end', onClick: () => openExportModal(sessionId, detail) });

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
    const cancelJobBtn = h(
      'button',
      {
        class: 'btn btn-danger ml-auto px-2.5 py-0.5 text-xs',
        type: 'button',
        'data-cancel-job': 'true',
        onClick: () => {
          void cancelActiveJob(sessionId).catch(() => undefined);
        },
      },
      'Cancelar',
    );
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
        cancelJobBtn,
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
        if ((b.parts_count ?? 0) > 0) {
          openEditPartsModal(b, (updated) => {
            const idx = detail.pages.findIndex((p) => p.id === updated.id);
            if (idx >= 0) detail.pages[idx] = updated;
            renderTome(false);
            void refreshTokens();
          });
          return;
        }
        editingId = b.id;
        renderTome(false);
      },
      onEditPrompt: () => {
        const handleDecompose = (instruction: string) => {
          openDecomposeModal({
            sessionId,
            playerInstruction: instruction,
            beforePageId: b.id,
            laterCount,
            onConfirm: ({ parts, partTitles, sharedContext }) => {
              void runTurn(
                `/api/narrative/pages/${b.id}/regenerate`,
                {
                  player_instruction: instruction,
                  confirm_truncate: laterCount > 0,
                  composed_parts: parts,
                  composed_part_titles: partTitles,
                  ...(sharedContext ? { composed_shared_context: sharedContext } : {}),
                },
                b.id,
              );
            },
          });
        };
        const handleRegenNormal = (instruction: string, confirmTruncate: boolean) => {
          void runTurn(
            `/api/narrative/pages/${b.id}/regenerate`,
            { player_instruction: instruction, confirm_truncate: confirmTruncate },
            b.id,
          );
        };
        if ((b.parts_count ?? 0) > 0) {
          openComposedPromptModal(b, laterCount, {
            onRegenerateNormal: handleRegenNormal,
            onDecompose: handleDecompose,
            onCascade: ({ instruction, parts, partTitles, sharedContext, startPartIndex, confirmTruncate }) => {
              void runTurn(
                `/api/narrative/pages/${b.id}/regenerate`,
                {
                  player_instruction: instruction,
                  confirm_truncate: confirmTruncate,
                  composed_parts: parts,
                  composed_part_titles: partTitles,
                  ...(sharedContext ? { composed_shared_context: sharedContext } : {}),
                  start_part_index: startPartIndex,
                },
                b.id,
              );
            },
          });
          return;
        }
        openRegenerateModal(b, laterCount, handleRegenNormal, handleDecompose);
      },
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

  function ensureBrainSetupDraft(): BrainSetupDraft | null {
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
      brainSetupDraft = {
        dialogueId: dlg.dialogue.id,
        playerName: dlg.dialogue.player_name ?? '',
        items,
        generating: false,
      };
    }
    return brainSetupDraft;
  }

  async function startManualDialogue(): Promise<void> {
    if (busy || dlg || detail.pages.length === 0) return;
    try {
      const res = await api<{ dialogue: Dialogue; messages: DialogueMessage[] }>(
        'POST',
        `/api/sessions/${sessionId}/dialogue/start`,
        {},
      );
      if (disposed) return;
      dlg = { dialogue: res.dialogue, messages: res.messages, wantsEnd: false, waiting: false };
      detail = { ...detail, active_dialogue: res.dialogue };
      brainSetupDraft = null;
      renderTome(true);
      renderDock();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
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
          player_name: draft.playerName.trim(),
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

  function handleOpenParticipant(p: DialogueParticipant, extra?: { initialPending?: PendingNpcBrainPayload; initialRunning?: boolean }): void {
    if (!dlg) return;
    const dId = dlg.dialogue.id;
    openParticipantModal(p, {
      sessionId,
      dialogueId: dId,
      canRemove: (dlg.dialogue.participants?.length ?? 0) > 1,
      initialPending: extra?.initialPending,
      initialRunning: extra?.initialRunning,
      onDiscarded: () => {
        if (detail.pending_work) delete detail.pending_work.npc_brain;
      },
      onUpdated: (dialogue, messages) => {
        if (detail.pending_work) delete detail.pending_work.npc_brain;
        if (dlg && dlg.dialogue.id === dId) {
          dlg.dialogue = dialogue;
          if (messages) dlg.messages = messages;
          renderTome(false);
          renderDock();
        }
      },
    });
  }

  function handleOpenAddParticipant(extra?: { initialPending?: PendingNpcBrainPayload; initialRunning?: boolean; initialNpcName?: string }): void {
    if (!dlg) return;
    const dId = dlg.dialogue.id;
    openAddParticipantModal(
      sessionId,
      dId,
      (dialogue) => {
        if (detail.pending_work) delete detail.pending_work.npc_brain;
        if (dlg && dlg.dialogue.id === dId) {
          dlg.dialogue = dialogue;
          renderTome(false);
          renderDock();
        }
      },
      {
        initialPending: extra?.initialPending,
        initialRunning: extra?.initialRunning,
        initialNpcName: extra?.initialNpcName,
        onDiscarded: () => {
          if (detail.pending_work) delete detail.pending_work.npc_brain;
        },
      },
    );
  }

  async function resumeComposedCheckpoint(): Promise<void> {
    const cp = detail.pending_work?.composed?.payload;
    if (!cp || busy) return;
    const replaceId = cp.mode === 'regenerate' ? cp.target_page_id : undefined;
    narrativeInFlight = cp.mode === 'next';
    const ok = await runTurn(`/api/sessions/${sessionId}/narrative/composed/resume`, {}, replaceId);
    narrativeInFlight = false;
    if (ok && cp.mode === 'next') draftSync.clearConfirmed();
    if (!disposed) renderDock();
  }

  async function discardComposedCheckpoint(): Promise<void> {
    const cp = detail.pending_work?.composed?.payload;
    if (!cp || busy) return;
    const done = cp.generated_parts.length;
    const ok = await confirmModal(
      'Descartar página composta interrompida?',
      `As ${done} ${done === 1 ? 'parte já gerada' : 'partes já geradas'} pela IA serão descartadas permanentemente.`,
      { confirmLabel: 'Descartar', danger: true },
    );
    if (!ok) return;
    try {
      await deletePendingWork(sessionId, 'composed');
      if (detail.pending_work) delete detail.pending_work.composed;
      renderTome(false);
      toast('Progresso da página composta descartado.', 'info');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  function openInspectComposedPartsModal(cp: PendingComposedPayload): void {
    const nextPart = Math.min(cp.generated_parts.length + 1, cp.parts.length);
    const total = cp.parts.length;
    const cards = cp.generated_parts.map((text, idx) =>
      h(
        'section',
        { class: 'rounded border border-line bg-main p-3 space-y-2' },
        h(
          'div',
          { class: 'font-display text-xs uppercase tracking-wider text-accent' },
          `Parte ${idx + 1} de ${total}${cp.parts[idx]?.title ? ` — ${cp.parts[idx]!.title}` : ''}`,
        ),
        h('div', { class: 'space-y-2 font-reading text-sm leading-6 text-ink' }, ...paragraphs(text)),
      ),
    );
    const modal = openModal(
      `Partes já geradas (${cp.generated_parts.length} de ${total})`,
      h(
        'div',
        { class: 'space-y-3' },
        cp.error_message
          ? h('p', { class: 'rounded border border-hp-low p-2 text-xs text-hp-low' }, `Interrompida por: ${cp.error_message}`)
          : null,
        h('div', { class: 'max-h-[55vh] space-y-3 overflow-y-auto pr-1' }, ...cards),
        h(
          'div',
          { class: 'flex flex-wrap justify-end gap-2 border-t border-line pt-3' },
          h(
            'button',
            {
              class: 'btn btn-danger',
              type: 'button',
              onClick: () => {
                modal.close();
                void discardComposedCheckpoint();
              },
            },
            'Descartar',
          ),
          h(
            'button',
            {
              class: 'btn btn-primary',
              type: 'button',
              onClick: () => {
                modal.close();
                void resumeComposedCheckpoint();
              },
            },
            icon('layers', 15),
            cp.generated_parts.length >= total ? 'Finalizar página composta' : `Retomar da parte ${nextPart}`,
          ),
        ),
      ),
      { wide: true },
    );
  }

  function renderComposedCheckpointBanner(): HTMLElement | null {
    const cp = detail.pending_work?.composed?.payload;
    if (!cp || busy || ghost || cp.generated_parts.length === 0) return null;
    const done = cp.generated_parts.length;
    const total = cp.parts.length;
    const nextPart = Math.min(done + 1, total);
    return h(
      'section',
      {
        class: 'rounded-lg border border-accent/50 bg-panel p-4 font-sans space-y-2.5 shadow-sm',
        'data-composed-checkpoint-banner': 'true',
      },
      h(
        'div',
        { class: 'flex flex-wrap items-center justify-between gap-2' },
        h(
          'div',
          { class: 'space-y-0.5' },
          h(
            'p',
            { class: 'font-display text-sm uppercase tracking-wider text-strong' },
            `Página composta interrompida — ${done} de ${total} ${done === 1 ? 'parte pronta' : 'partes prontas'}`,
          ),
          cp.error_message
            ? h('p', { class: 'text-xs text-muted' }, cp.error_message)
            : h('p', { class: 'text-xs text-muted' }, 'As partes já geradas estão salvas no servidor e não serão pagas novamente.'),
        ),
      ),
      h(
        'div',
        { class: 'flex flex-wrap items-center gap-2' },
        h(
          'button',
          {
            class: 'btn btn-primary text-xs',
            type: 'button',
            'data-composed-resume': 'true',
            onClick: () => void resumeComposedCheckpoint(),
          },
          icon('layers', 14),
          done >= total ? 'Finalizar página composta' : `Retomar da parte ${nextPart}`,
        ),
        h(
          'button',
          {
            class: 'btn text-xs',
            type: 'button',
            'data-composed-inspect': 'true',
            onClick: () => openInspectComposedPartsModal(cp),
          },
          'Inspecionar partes',
        ),
        h(
          'button',
          {
            class: 'btn btn-danger text-xs',
            type: 'button',
            'data-composed-discard': 'true',
            onClick: () => void discardComposedCheckpoint(),
          },
          'Descartar',
        ),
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
            h('a', { href: `#/s/${sessionId}/v/${a.volume_number}`, class: 'rounded border border-line px-2 py-0.5 text-ink hover:border-accent hover:text-accent' }, `${formatVolumeLabel(a.volume_number, a.title)} · páginas ${a.covered_page_start_index} a ${a.covered_page_end_index}`),
          ),
        ),
      );
    }
    for (const b of detail.pages) {
      if (ghost && ghost.replaceId === b.id) items.push(ghostArticle());
      else items.push(pageArticle(b, !!target && b.order_index > target.order_index));
    }
    if (ghost && !ghost.replaceId) items.push(ghostArticle());
    items.push(renderComposedCheckpointBanner());
    items.push(
      renderDialogueCard({
        ghost,
        dlg,
        busy,
        redoing: redoTarget(),
        needsBrainSetup: needsBrainSetup(),
        knownNpcs: detail.known_npcs ?? [],
        ensureBrainSetupDraft,
        onDraftChanged: () => renderTome(false),
        onCancelDialogue: () => void cancelDialogue(),
        onPrepareBrains: () => void prepareDialogueBrains(),
        onOpenParticipant: handleOpenParticipant,
        onOpenAddParticipant: handleOpenAddParticipant,
        onRetryTurn: () => void retryDialogueTurn(),
      }),
    );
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
  const draftWidget = createDraftStatusWidget();
  const draftSync = createDraftSync({
    sessionId,
    serverDraft: detail.session.draft_prompt ?? '',
    serverUpdatedAt: detail.session.draft_updated_at ?? 0,
    onStatusChange: (st) => draftWidget.paint(st, !!dlg),
  });

  function renderDock(): void {
    drawer.refreshIndex();
    const shouldPulse = restorePulse;
    restorePulse = false;
    dockTa = renderDockView({
      container: dock,
      prevTextarea: dockTa,
      dlg,
      ghost,
      busy,
      editingId,
      setupPending: needsBrainSetup(),
      redoing: redoTarget(),
      dialogueInput,
      draftValue: draftSync.value,
      draftStatus: draftSync.status,
      narrativeInFlight,
      restorePulse: shouldPulse,
      hpAlertActive: isHpAlertActive(),
      hpAlertPercent: hpAlertPercent(),
      tokens,
      draftWidget,
      hasPages: detail.pages.length > 0,
      onInput: (val) => {
        if (dlg) dialogueInput = val;
        else draftSync.onChange(val);
      },
      onSubmit: () => void submit(),
      onDecompose: () => openDecomposeFromDock(),
      onStartDialogue: () => void startManualDialogue(),
      onConcludeDialogue: () => void concludeDialogue(),
      onCancelDialogue: () => void cancelDialogue(),
      onPassTurn: () => void passDialogueTurn(),
      onCompact: () => void compactChronicle(),
    });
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
    const prevCount = detail.pages.length;
    const prevLastId = detail.pages.at(-1)?.id ?? null;
    const prevReplaceUpdated = replaceId ? detail.pages.find((p) => p.id === replaceId)?.updated_at ?? null : null;
    const prevDialogueId = detail.active_dialogue?.id ?? null;

    const makeHandlers = (resetTextOnStart: boolean) => {
      let pendingReset = resetTextOnStart;
      return {
        onStart: () => {
          if (pendingReset && ghost) {
            pendingReset = false;
            ghost.text = '';
            if (ghostTextEl) ghostTextEl.textContent = '';
          }
        },
        onChunk: (text: string) => {
          if (!ghost) return;
          ghost.text += text;
          const follow = nearBottom();
          if (ghostTextEl) ghostTextEl.textContent = ghost.text;
          if (follow) scrollToEnd();
        },
        onStatus: (st: {
          phase: string;
          message: string;
          npc_name?: string;
          npc_names?: string[];
          index?: number;
          total?: number;
        }) => {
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
        onRetry: (attempt: number, of: number) => {
          // O Narrador alterou alguma fala: a prosa anterior foi descartada e ele escreve de novo.
          if (ghost) {
            ghost.text = '';
            ghost.status = `Reescrevendo a página para preservar as falas (tentativa ${attempt} de ${of})…`;
          }
          if (ghostTextEl) ghostTextEl.textContent = '';
          if (ghostStatusEl && ghost) ghostStatusEl.textContent = ghost.status;
          toast(`O Narrador alterou uma fala; reescrevendo a página (tentativa ${attempt} de ${of})…`, 'info');
        },
        onPage: (_page: Page, _discarded: number, narration?: 'narrated' | 'fallback') => {
          gotPage = true;
          if (narration === 'fallback') {
            toast('O Narrador não conseguiu manter as falas intactas; a conversa foi salva como transcrição. Use “Narrar diálogo” na página para tentar de novo.', 'info');
          }
        },
        onDialogueTrigger: () => {
          newDialogue = true;
        },
        onCancelled: () => toast('Geração cancelada.', 'info'),
        onError: (message: string) => toast(message, 'error'),
      };
    };

    try {
      let res = await streamTurn(url, body, makeHandlers(false), controller.signal, { suppressDisconnectError: true });
      const backoffs = [500, 1200, 2000, 3000, 4000];
      for (let attempt = 0; res.disconnected && !disposed && !controller.signal.aborted && attempt < backoffs.length; attempt++) {
        if (ghost) {
          ghost.status = 'Conexão oscilou — reconectando ao servidor…';
          const el = ghostStatusEl as HTMLElement | null;
          if (el) el.textContent = ghost.status;
        }
        await new Promise((r) => setTimeout(r, backoffs[attempt]));
        if (disposed || controller.signal.aborted) break;
        let fresh: SessionDetail;
        try {
          fresh = await api<SessionDetail>('GET', `/api/sessions/${sessionId}`);
        } catch {
          continue;
        }
        if (fresh.active_job?.status === 'running') {
          res = await streamActiveJob(sessionId, makeHandlers(true), controller.signal, { suppressDisconnectError: true });
          continue;
        }
        if (fresh.active_job?.status === 'error') {
          toast(fresh.active_job.error ?? 'A geração falhou.', 'error');
          void dismissActiveJob(sessionId).catch(() => undefined);
          res = { ok: false, cancelled: false, disconnected: false };
          break;
        }
        const changed =
          fresh.pages.length !== prevCount ||
          (fresh.pages.at(-1)?.id ?? null) !== prevLastId ||
          (replaceId !== undefined && fresh.pages.find((p) => p.id === replaceId)?.updated_at !== prevReplaceUpdated) ||
          (fresh.active_dialogue?.id ?? null) !== prevDialogueId;
        if (changed) {
          gotPage = true;
          if (fresh.active_dialogue) newDialogue = true;
          res = { ok: true, cancelled: false, disconnected: false };
        }
        break;
      }
      if (res.disconnected && !disposed && !controller.signal.aborted && !gotPage) {
        toast('A conexão com o servidor foi interrompida.', 'error');
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'stale_state') {
        toast(err.message, 'info');
        void syncWithServer(true);
      } else {
        toast(err instanceof ApiError ? (err.code === 'missing_api_key' ? 'Configure a chave da API em “Opções”, no menu inicial.' : err.message) : 'Falha inesperada.', 'error');
      }
    }
    controller = null;
    if (disposed) return gotPage;

    ghost = null;
    try {
      await reloadDetail();
      if (gotPage && (newDialogue || dlg)) await loadDialogue();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
    busy = false;
    renderTome(gotPage);
    renderDock();
    if (gotPage) void refreshTokens(); // evento: página gerada/regenerada
    return gotPage;
  }

  function openDecomposeFromDock(): void {
    if (busy || dlg || activeModal === 'decompose') return;
    const text = draftSync.value.trim();
    if (text === '') return;
    activeModal = 'decompose';
    const handle = openDecomposeModal({
      sessionId,
      playerInstruction: text,
      expectedLastPageId: detail.pages.at(-1)?.id ?? null,
      onDiscarded: () => {
        activeModal = null;
        closeActiveModal = null;
        if (detail.pending_work) delete detail.pending_work.decompose;
      },
      onStaleState: () => {
        activeModal = null;
        closeActiveModal = null;
        void syncWithServer(true);
      },
      onClose: () => {
        activeModal = null;
        closeActiveModal = null;
      },
      onConfirm: async ({ parts, partTitles, sharedContext }) => {
        activeModal = null;
        closeActiveModal = null;
        narrativeInFlight = true;
        const ok = await runTurn(`/api/sessions/${sessionId}/narrative/next`, {
          player_instruction: text,
          composed_parts: parts,
          composed_part_titles: partTitles,
          ...(sharedContext ? { composed_shared_context: sharedContext } : {}),
          expected_last_page_id: detail.pages.at(-1)?.id ?? null,
        });
        narrativeInFlight = false;
        if (ok) {
          draftSync.clearConfirmed();
        } else {
          restorePulse = true;
        }
        if (!disposed) renderDock();
      },
    });
    closeActiveModal = handle.closeSilently;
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
    const ok = await runTurn(
      `/api/sessions/${sessionId}/narrative/next`,
      { player_instruction: text, expected_last_page_id: detail.pages.at(-1)?.id ?? null },
      undefined,
      false,
      origin,
    );
    narrativeInFlight = false;
    if (ok) {
      draftSync.clearConfirmed();
    } else {
      restorePulse = true;
    }
    if (!disposed) renderDock();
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
    if (busy || dlg || activeModal === 'compaction') return;
    activeModal = 'compaction';
    const saved = detail.pending_work?.compaction?.payload;
    let ok = false;
    try {
      ok = await openCompaction(sessionId, detail.pages, detail.archives.length + 1, {
        ...(saved ? { initialPreview: saved, coveredPageEndIndex: saved.covered_page_end_index } : {}),
        expectedLastPageId: detail.pages.at(-1)?.id ?? null,
        onDiscarded: () => {
          if (detail.pending_work) delete detail.pending_work.compaction;
        },
        onStaleState: () => void syncWithServer(true),
      });
    } finally {
      activeModal = null;
    }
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

  /** Retoma automaticamente um job assíncrono em andamento ou concluído no servidor após F5 / troca de dispositivo. */
  async function resumeActiveJob(job: ActiveJobSnapshot): Promise<void> {
    if (job.status === 'running' && attachedJobId === job.id) return;
    if (job.status === 'error') {
      toast(job.error ?? 'A geração anterior falhou.', 'error');
      void dismissActiveJob(sessionId).catch(() => undefined);
      return;
    }

    if (job.kind === 'decompose') {
      if (activeModal === 'decompose' || document.querySelector('[role="dialog"]')) return;
      activeModal = 'decompose';
      attachedJobId = job.status === 'running' ? job.id : null;
      const instruction = job.meta.player_instruction ?? draftSync.value.trim();
      const beforePageId = job.meta.before_page_id;
      const targetPage = beforePageId ? detail.pages.find((p) => p.id === beforePageId) : undefined;
      const laterCount = targetPage
        ? detail.pages.filter((p) => p.order_index > targetPage.order_index).length
        : 0;
      const handle = openDecomposeModal({
        sessionId,
        playerInstruction: instruction,
        beforePageId,
        laterCount,
        initialPlan: job.status === 'completed' ? (job.result as DecomposePlan) : undefined,
        initialRunning: job.status === 'running',
        initialTargetParts: job.meta.target_parts,
        initialGuidance: job.meta.guidance,
        onDiscarded: () => {
          activeModal = null;
          closeActiveModal = null;
          attachedJobId = null;
          if (detail.pending_work) delete detail.pending_work.decompose;
        },
        onClose: () => {
          activeModal = null;
          closeActiveModal = null;
          attachedJobId = null;
        },
        onConfirm: async ({ parts, partTitles, sharedContext }) => {
          activeModal = null;
          closeActiveModal = null;
          attachedJobId = null;
          if (beforePageId) {
            void runTurn(
              `/api/narrative/pages/${beforePageId}/regenerate`,
              {
                player_instruction: instruction,
                confirm_truncate: laterCount > 0,
                composed_parts: parts,
                composed_part_titles: partTitles,
                ...(sharedContext ? { composed_shared_context: sharedContext } : {}),
              },
              beforePageId,
            );
            return;
          }
          narrativeInFlight = true;
          const ok = await runTurn(`/api/sessions/${sessionId}/narrative/next`, {
            player_instruction: instruction,
            composed_parts: parts,
            composed_part_titles: partTitles,
            ...(sharedContext ? { composed_shared_context: sharedContext } : {}),
          });
          narrativeInFlight = false;
          if (ok) draftSync.clearConfirmed();
          else restorePulse = true;
          if (!disposed) renderDock();
        },
      });
      closeActiveModal = handle.closeSilently;
      return;
    }

    if (job.kind === 'compaction_preview' || job.kind === 'compaction_refine') {
      if (activeModal === 'compaction' || document.querySelector('[role="dialog"]')) return;
      activeModal = 'compaction';
      attachedJobId = job.status === 'running' ? job.id : null;
      const saved = detail.pending_work?.compaction?.payload;
      let ok = false;
      try {
        ok = await openCompaction(sessionId, detail.pages, detail.archives.length + 1, {
          initialPreview:
            job.status === 'completed'
              ? ((job.result as PendingCompactionPayload) ?? saved)
              : saved,
          initialRunning: job.status === 'running',
          coveredPageEndIndex: job.meta.covered_page_end_index ?? saved?.covered_page_end_index,
          expectedLastPageId: detail.pages.at(-1)?.id ?? null,
          onDiscarded: () => {
            if (detail.pending_work) delete detail.pending_work.compaction;
          },
          onStaleState: () => void syncWithServer(true),
        });
      } finally {
        activeModal = null;
        attachedJobId = null;
      }
      if (ok && !disposed) {
        await reloadDetail();
        renderTome(true);
        renderDock();
        void refreshTokens();
      }
      return;
    }

    if (job.kind === 'dialogue_generate_brain' || job.kind === 'dialogue_edit_brain') {
      if (activeModal === 'npc_brain' || document.querySelector('[role="dialog"]')) return;
      if (!dlg || (job.meta.dialogue_id && dlg.dialogue.id !== job.meta.dialogue_id)) return;
      activeModal = 'npc_brain';
      attachedJobId = job.status === 'running' ? job.id : null;
      const saved = detail.pending_work?.npc_brain?.payload;
      if (job.meta.brain_mode === 'edit' && job.meta.participant_id) {
        const part = dlg.dialogue.participants?.find((x) => x.id === job.meta.participant_id);
        if (part) {
          handleOpenParticipant(part, {
            initialPending: job.status === 'completed' ? saved : undefined,
            initialRunning: job.status === 'running',
          });
        }
      } else {
        handleOpenAddParticipant({
          initialPending: job.status === 'completed' ? saved : undefined,
          initialRunning: job.status === 'running',
          initialNpcName: job.meta.npc_name,
        });
      }
      return;
    }

    if (job.status !== 'running') return;
    attachedJobId = job.id;

    if (job.kind === 'dialogue_message' || job.kind === 'dialogue_prepare_brains') {
      if (dlg) {
        dlg.waiting = true;
        renderTome(true);
        renderDock();
      }
      controller = new AbortController();
      try {
        await streamActiveJob(
          sessionId,
          {
            onStatus: (st) => {
              if (dlg && st.npc_name) {
                dlg.respondingNpc = st.npc_name;
                dlg.respondingIndex = st.index;
                dlg.respondingTotal = st.total;
                renderTome(false);
              }
            },
            onCancelled: () => toast('Operação cancelada.', 'info'),
            onError: (msg) => toast(msg, 'error'),
          },
          controller.signal,
        );
      } catch {
        /* tratado via reload */
      }
      controller = null;
      attachedJobId = null;
      if (disposed) return;
      await loadDialogue();
      if (dlg) {
        dlg.waiting = false;
        dlg.respondingNpc = null;
      }
      renderTome(true);
      renderDock();
      return;
    }

    // Turnos do Narrador (narrative_next, narrative_regenerate, narrative_composed, dialogue_conclude, dialogue_narrate)
    controller = new AbortController();
    const statusMsg =
      typeof job.status_event?.message === 'string' && job.status_event.message
        ? job.status_event.message
        : job.kind === 'dialogue_conclude' || job.kind === 'dialogue_narrate'
          ? 'Transformando as falas do diálogo em prosa literária…'
          : 'Escrevendo a página…';
    ghost = {
      text: job.text,
      status: statusMsg,
      replaceId: job.meta.replace_id,
      keepLater: job.meta.keep_later,
    };
    ghostTextEl = null;
    ghostStatusEl = null;
    narrativeInFlight = job.kind === 'narrative_next' || job.kind === 'narrative_composed';
    setBusy(true);
    renderTome(true);

    let gotPage = false;
    let newDialogue = false;
    const prevCount = detail.pages.length;
    const prevLastId = detail.pages.at(-1)?.id ?? null;
    const replaceId = job.meta.replace_id;
    const prevReplaceUpdated = replaceId ? detail.pages.find((p) => p.id === replaceId)?.updated_at ?? null : null;
    const prevDialogueId = detail.active_dialogue?.id ?? null;

    const makeResumeHandlers = () => {
      let resetOnReplay = true;
      return {
        onStart: () => {
          if (resetOnReplay && ghost) {
            resetOnReplay = false;
            ghost.text = '';
            if (ghostTextEl) ghostTextEl.textContent = '';
          }
        },
        onChunk: (chunk: string) => {
          if (!ghost) return;
          ghost.text += chunk;
          const follow = nearBottom();
          if (ghostTextEl) ghostTextEl.textContent = ghost.text;
          if (follow) scrollToEnd();
        },
        onStatus: (st: { message: string }) => {
          if (!ghost) return;
          ghost.status = st.message;
          if (ghostStatusEl) ghostStatusEl.textContent = st.message;
        },
        onRetry: (attempt: number, of: number) => {
          if (ghost) {
            ghost.text = '';
            ghost.status = `Reescrevendo a página para preservar as falas (tentativa ${attempt} de ${of})…`;
          }
          if (ghostTextEl) ghostTextEl.textContent = '';
          if (ghostStatusEl && ghost) ghostStatusEl.textContent = ghost.status;
        },
        onPage: (_page: Page, _discarded: number, narration?: 'narrated' | 'fallback') => {
          gotPage = true;
          if (narration === 'fallback') {
            toast('O Narrador não conseguiu manter as falas intactas; a conversa foi salva como transcrição. Use “Narrar diálogo” na página para tentar de novo.', 'info');
          }
        },
        onDialogueTrigger: () => {
          newDialogue = true;
        },
        onCancelled: () => toast('Geração cancelada.', 'info'),
        onError: (msg: string) => toast(msg, 'error'),
      };
    };

    try {
      let res = await streamActiveJob(sessionId, makeResumeHandlers(), controller.signal, { suppressDisconnectError: true });
      const backoffs = [500, 1200, 2000, 3000, 4000];
      for (let attempt = 0; res.disconnected && !disposed && !controller.signal.aborted && attempt < backoffs.length; attempt++) {
        if (ghost) {
          ghost.status = 'Conexão oscilou — reconectando ao servidor…';
          const el = ghostStatusEl as HTMLElement | null;
          if (el) el.textContent = ghost.status;
        }
        await new Promise((r) => setTimeout(r, backoffs[attempt]));
        if (disposed || controller.signal.aborted) break;
        let fresh: SessionDetail;
        try {
          fresh = await api<SessionDetail>('GET', `/api/sessions/${sessionId}`);
        } catch {
          continue;
        }
        if (fresh.active_job?.status === 'running') {
          res = await streamActiveJob(sessionId, makeResumeHandlers(), controller.signal, { suppressDisconnectError: true });
          continue;
        }
        if (fresh.active_job?.status === 'error') {
          toast(fresh.active_job.error ?? 'A geração falhou.', 'error');
          void dismissActiveJob(sessionId).catch(() => undefined);
          res = { ok: false, cancelled: false, disconnected: false };
          break;
        }
        const changed =
          fresh.pages.length !== prevCount ||
          (fresh.pages.at(-1)?.id ?? null) !== prevLastId ||
          (replaceId !== undefined && fresh.pages.find((p) => p.id === replaceId)?.updated_at !== prevReplaceUpdated) ||
          (fresh.active_dialogue?.id ?? null) !== prevDialogueId;
        if (changed) {
          gotPage = true;
          if (fresh.active_dialogue) newDialogue = true;
          res = { ok: true, cancelled: false, disconnected: false };
        }
        break;
      }
      if (res.disconnected && !disposed && !controller.signal.aborted && !gotPage) {
        toast('A conexão com o servidor foi interrompida.', 'error');
      }
    } catch (err) {
      if (!disposed) toast((err as Error).message, 'error');
    }
    controller = null;
    attachedJobId = null;
    narrativeInFlight = false;
    if (disposed) return;

    ghost = null;
    try {
      await reloadDetail();
      if (gotPage && (job.kind === 'narrative_next' || job.kind === 'narrative_composed')) {
        draftSync.clearConfirmed();
      }
      if (newDialogue || dlg || detail.active_dialogue) await loadDialogue();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
    setBusy(false);
    renderTome(gotPage);
    renderDock();
    if (gotPage) void refreshTokens();
  }

  /** Reabre automaticamente rascunhos de IA persistidos em SQLite (`decompose`, `compaction`, `npc_brain`). */
  async function resumePendingWork(): Promise<void> {
    const pw = detail.pending_work;
    if (!pw || busy) return;

    if (pw.decompose) {
      if (activeModal === 'decompose' || document.querySelector('[role="dialog"]')) return;
      activeModal = 'decompose';
      const p = pw.decompose.payload;
      const beforePageId = p.before_page_id;
      const targetPage = beforePageId ? detail.pages.find((x) => x.id === beforePageId) : undefined;
      const laterCount = targetPage
        ? detail.pages.filter((x) => x.order_index > targetPage.order_index).length
        : (p.later_count ?? 0);
      const handle = openDecomposeModal({
        sessionId,
        playerInstruction: p.player_instruction,
        beforePageId,
        laterCount,
        initialPlan: { shared_context: p.shared_context, parts: p.parts },
        initialTargetParts: p.target_parts,
        initialGuidance: p.guidance,
        expectedLastPageId: detail.pages.at(-1)?.id ?? null,
        onDiscarded: () => {
          activeModal = null;
          closeActiveModal = null;
          if (detail.pending_work) delete detail.pending_work.decompose;
        },
        onClose: () => {
          activeModal = null;
          closeActiveModal = null;
        },
        onStaleState: () => {
          activeModal = null;
          closeActiveModal = null;
          void syncWithServer(true);
        },
        onConfirm: async ({ parts, partTitles, sharedContext }) => {
          activeModal = null;
          closeActiveModal = null;
          if (beforePageId) {
            void runTurn(
              `/api/narrative/pages/${beforePageId}/regenerate`,
              {
                player_instruction: p.player_instruction,
                confirm_truncate: laterCount > 0,
                composed_parts: parts,
                composed_part_titles: partTitles,
                ...(sharedContext ? { composed_shared_context: sharedContext } : {}),
              },
              beforePageId,
            );
            return;
          }
          narrativeInFlight = true;
          const ok = await runTurn(`/api/sessions/${sessionId}/narrative/next`, {
            player_instruction: p.player_instruction,
            composed_parts: parts,
            composed_part_titles: partTitles,
            ...(sharedContext ? { composed_shared_context: sharedContext } : {}),
            expected_last_page_id: detail.pages.at(-1)?.id ?? null,
          });
          narrativeInFlight = false;
          if (ok) draftSync.clearConfirmed();
          else restorePulse = true;
          if (!disposed) renderDock();
        },
      });
      closeActiveModal = handle.closeSilently;
      return;
    }

    if (pw.compaction && !dlg && detail.pages.length >= 2) {
      const saved = pw.compaction.payload;
      const ok = await openCompaction(sessionId, detail.pages, detail.archives.length + 1, {
        initialPreview: saved,
        coveredPageEndIndex: saved.covered_page_end_index,
        expectedLastPageId: detail.pages.at(-1)?.id ?? null,
        onDiscarded: () => {
          if (detail.pending_work) delete detail.pending_work.compaction;
        },
        onStaleState: () => void syncWithServer(true),
      });
      if (ok && !disposed) {
        await reloadDetail();
        renderTome(true);
        renderDock();
        void refreshTokens();
      }
      return;
    }

    if (pw.npc_brain && dlg && pw.npc_brain.payload.dialogue_id === dlg.dialogue.id) {
      const nb = pw.npc_brain.payload;
      if (nb.mode === 'edit' && nb.participant_id) {
        const part = dlg.dialogue.participants?.find((x) => x.id === nb.participant_id);
        if (part) handleOpenParticipant(part, { initialPending: nb });
      } else {
        handleOpenAddParticipant({ initialPending: nb });
      }
    }
  }

  // --- Espelho SSE dirigido pelo servidor (independente de visibilitychange / focusin) --------
  let syncing = false;
  let pendingSyncAgain = false;
  let lastStateRev = detail.state_rev ?? 0;
  let eventSource: EventSource | null = null;

  async function syncWithServer(_force = false): Promise<void> {
    if (disposed || busy) return;
    if (syncing) {
      pendingSyncAgain = true;
      return;
    }
    syncing = true;
    try {
      const fresh = await api<SessionDetail>('GET', `/api/sessions/${sessionId}`);
      if (disposed || busy) return;
      if (typeof fresh.state_rev === 'number' && fresh.state_rev > lastStateRev) {
        lastStateRev = fresh.state_rev;
      }

      const pagesChanged =
        fresh.pages.length !== detail.pages.length ||
        (fresh.pages.at(-1)?.id ?? null) !== (detail.pages.at(-1)?.id ?? null) ||
        (fresh.pages.at(-1)?.updated_at ?? '') !== (detail.pages.at(-1)?.updated_at ?? '');
      const archivesChanged = fresh.archives.length !== detail.archives.length;
      const dialogueChanged = (fresh.active_dialogue?.id ?? null) !== (detail.active_dialogue?.id ?? null);
      const composedChanged =
        JSON.stringify(fresh.pending_work?.composed ?? null) !==
        JSON.stringify(detail.pending_work?.composed ?? null);
      const sessionMetaChanged =
        fresh.session.title !== detail.session.title ||
        fresh.session.updated_at !== detail.session.updated_at;

      const draftAdopted = draftSync.reconcileWithServer(
        fresh.session.draft_prompt ?? '',
        fresh.session.draft_updated_at ?? 0,
      );

      const hadDecomposeOnServer = Boolean(detail.pending_work?.decompose) || detail.active_job?.kind === 'decompose';
      const hasDecomposeNow = Boolean(fresh.pending_work?.decompose) || fresh.active_job?.kind === 'decompose';
      if (activeModal === 'decompose' && hadDecomposeOnServer && !hasDecomposeNow) {
        closeActiveModal?.();
      }

      if (pagesChanged || archivesChanged || dialogueChanged || composedChanged || sessionMetaChanged) {
        detail = fresh;
        titleEl.textContent = fresh.session.title;
        if (dialogueChanged) {
          if (fresh.active_dialogue) await loadDialogue();
          else dlg = null;
        }
        if (editingId === null && (pagesChanged || archivesChanged || dialogueChanged || composedChanged)) {
          renderTome(false);
        }
        if (pagesChanged || archivesChanged || sessionMetaChanged) {
          drawer.refresh();
        }
        if (pagesChanged || archivesChanged) void refreshTokens();
      } else {
        detail = { ...detail, session: fresh.session, active_job: fresh.active_job, pending_work: fresh.pending_work };
      }

      if (draftAdopted && !dlg && dockTa) {
        dockTa.value = draftSync.value;
        syncAutoGrow(dockTa);
        draftWidget.paint(draftSync.status, false);
      } else if (dialogueChanged || pagesChanged) {
        renderDock();
      }

      if (fresh.active_job?.status === 'running' && fresh.active_job.id !== attachedJobId && !document.querySelector('[role="dialog"]')) {
        void resumeActiveJob(fresh.active_job);
      }
    } catch {
      // Falha silenciosa em sync oportunista (ex.: rede oscilou)
    } finally {
      syncing = false;
      if (pendingSyncAgain && !disposed && !busy) {
        pendingSyncAgain = false;
        void syncWithServer(false);
      }
    }
  }

  function startEventMirror(): void {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events?since=${lastStateRev}`);
    eventSource = es;
    const handleRev = (raw: string) => {
      try {
        const data = JSON.parse(raw) as { rev?: number };
        if (typeof data.rev === 'number' && data.rev > lastStateRev) {
          lastStateRev = data.rev;
          void syncWithServer(false);
        }
      } catch {
        // Ignora evento malformado
      }
    };
    es.addEventListener('hello', (ev) => handleRev((ev as MessageEvent<string>).data));
    es.addEventListener('sync', (ev) => handleRev((ev as MessageEvent<string>).data));
  }

  // --- Início ------------------------------------------------------------------------------------------
  if (detail.active_dialogue) await loadDialogue(); // reconexão pós-reload
  renderTome(true);
  renderDock();
  void refreshTokens(); // evento: abrir a sessão
  startEventMirror();
  if (detail.active_job) {
    void resumeActiveJob(detail.active_job);
  } else if (detail.pending_work) {
    void resumePendingWork();
  }

  return () => {
    disposed = true;
    eventSource?.close();
    eventSource = null;
    draftWidget.dispose();
    draftSync.dispose();
    controller?.abort();
    continuous.dispose();
    bar.dispose();
    setQuietReadyToasts(false);
    audioPlayer.stop();
    document.title = 'Chronicler Engine';
  };
}
