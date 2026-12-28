import {
  api,
  deletePendingWork,
  savePendingWork,
  streamActiveJob,
  type Dialogue,
  type DialogueMessage,
  type DialogueParticipant,
  type PendingNpcBrainPayload,
} from '../../api';
import { autoGrow, confirmModal, h, openModal, syncAutoGrow, toast } from '../../dom';
import { icon } from '../../icons';

export interface ParticipantModalCallbacks {
  sessionId: string;
  dialogueId: string;
  canRemove: boolean;
  initialPending?: PendingNpcBrainPayload;
  initialRunning?: boolean;
  onDiscarded?: () => void;
  onUpdated: (dialogue: Dialogue, messages?: DialogueMessage[]) => void;
}

export function openParticipantModal(p: DialogueParticipant, cb: ParticipantModalCallbacks): void {
  const { sessionId, dialogueId: dId, canRemove, onUpdated } = cb;
  let hasPendingAi = Boolean(cb.initialPending);
  let closed = false;
  let discarded = false;
  let dirty = false;
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let streamController: AbortController | null = null;

  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    value: cb.initialPending?.npc_name ?? p.npc_name,
    'aria-label': 'Nome do personagem',
  });
  const hintInput = autoGrow(
    h('textarea', {
      class: 'input min-h-[2.375rem] w-full resize-y text-sm leading-5',
      rows: '1',
      value: cb.initialPending?.hint ?? '',
      placeholder: 'Direção autoral para editar ou gerar o cérebro com IA (ex.: está mentindo sobre a chave)…',
      'aria-label': 'Direção autoral para gerar com IA',
    }),
  );
  const brainTa = autoGrow(
    h('textarea', {
      class: 'input min-h-[10rem] font-reading text-sm leading-6',
      value: cb.initialPending?.generated_brain ?? p.dynamic_system_prompt,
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

  const cancelAutosave = (): void => {
    if (autosaveTimer !== null) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }
  };

  const flushAutosave = (keepalive = false): void => {
    cancelAutosave();
    if (!dirty || discarded || !hasPendingAi) return;
    dirty = false;
    void savePendingWork(
      sessionId,
      'npc_brain',
      {
        dialogue_id: dId,
        mode: 'edit',
        participant_id: p.id,
        npc_name: nameInput.value.trim() || p.npc_name,
        ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}),
        generated_brain: brainTa.value,
      },
      { keepalive },
    ).catch(() => undefined);
  };

  const scheduleAutosave = (): void => {
    if (!hasPendingAi || discarded) return;
    dirty = true;
    cancelAutosave();
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      flushAutosave(false);
    }, 600);
  };

  brainTa.addEventListener('input', scheduleAutosave);
  nameInput.addEventListener('input', scheduleAutosave);

  const onPageHide = (): void => flushAutosave(true);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  const cancelBtn = h('button', { class: 'btn', type: 'button' }, 'Cancelar');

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
        cancelBtn,
        saveBtn,
      ),
    ),
    {
      onClose: () => {
        closed = true;
        streamController?.abort();
        streamController = null;
        if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
        flushAutosave(true);
      },
    },
  );

  cancelBtn.addEventListener('click', async () => {
    if (hasPendingAi) {
      const ok = await confirmModal(
        'Descartar cérebro gerado?',
        'O cérebro gerado pela IA e suas edições pendentes serão descartados.',
        { confirmLabel: 'Descartar', danger: true },
      );
      if (!ok) return;
      discarded = true;
      dirty = false;
      cancelAutosave();
      void deletePendingWork(sessionId, 'npc_brain').catch(() => undefined);
      cb.onDiscarded?.();
    }
    modal.close();
  });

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
          participant_id: p.id,
          ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}),
        },
      );
      if (closed) return;
      hasPendingAi = true;
      dirty = false;
      brainTa.value = res.dynamic_system_prompt;
      syncAutoGrow(brainTa);
      toast('Cérebro atualizado pela IA. Revise e clique em “Salvar cérebro”.', 'info');
    } catch (err) {
      if (!closed) toast((err as Error).message, 'error');
    } finally {
      if (!closed) setAiBusy(null);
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
        {
          npc_name: npcName,
          participant_id: p.id,
          mode: 'edit',
          ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}),
        },
      );
      if (closed) return;
      hasPendingAi = true;
      dirty = false;
      brainTa.value = res.dynamic_system_prompt;
      syncAutoGrow(brainTa);
      toast('Cérebro gerado pela IA. Revise e clique em “Salvar cérebro”.', 'info');
    } catch (err) {
      if (!closed) toast((err as Error).message, 'error');
    } finally {
      if (!closed) setAiBusy(null);
    }
  });

  if (cb.initialRunning) {
    setAiBusy('edit');
    streamController = new AbortController();
    let gotBrain: string | null = null;
    void streamActiveJob(
      sessionId,
      {
        onResult: (res) => {
          const obj = res as { dynamic_system_prompt?: string } | null;
          if (obj && typeof obj.dynamic_system_prompt === 'string') gotBrain = obj.dynamic_system_prompt;
        },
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
        setAiBusy(null);
        if (gotBrain) {
          hasPendingAi = true;
          dirty = false;
          brainTa.value = gotBrain;
          syncAutoGrow(brainTa);
          toast('Cérebro atualizado pela IA. Revise e clique em “Salvar cérebro”.', 'info');
        }
      });
  }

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
      discarded = true;
      dirty = false;
      cancelAutosave();
      onUpdated(res.dialogue, res.messages);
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
      onUpdated(res.dialogue);
      modal.close();
      toast(`${p.npc_name} saiu da conversa.`, 'info');
    } catch (err) {
      removeBtn.disabled = false;
      toast((err as Error).message, 'error');
    }
  });
}

export function openAddParticipantModal(
  sessionId: string,
  dialogueId: string,
  onAdded: (dialogue: Dialogue) => void,
  opts?: { initialPending?: PendingNpcBrainPayload; initialRunning?: boolean; initialNpcName?: string; onDiscarded?: () => void },
): void {
  let hasPendingAi = Boolean(opts?.initialPending);
  let closed = false;
  let discarded = false;
  let dirty = false;
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let streamController: AbortController | null = null;

  const nameInput = h('input', {
    class: 'input',
    type: 'text',
    value: opts?.initialPending?.npc_name ?? opts?.initialNpcName ?? '',
    placeholder: 'Ex.: Guarda Real, Mercador…',
    'aria-label': 'Nome do novo personagem',
  });
  const hintInput = autoGrow(
    h('textarea', {
      class: 'input min-h-[2.375rem] flex-1 resize-y text-sm leading-5',
      rows: '1',
      value: opts?.initialPending?.hint ?? '',
      placeholder: 'Opcional: quem é este personagem ou o que quer na cena…',
      'aria-label': 'Direção autoral para gerar com IA',
    }),
  );
  const brainTa = autoGrow(
    h('textarea', {
      class: 'input min-h-[10rem] font-reading text-sm leading-6',
      value: opts?.initialPending?.generated_brain ?? '',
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
  const cancelBtn = h('button', { class: 'btn', type: 'button' }, 'Cancelar');

  const cancelAutosave = (): void => {
    if (autosaveTimer !== null) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }
  };

  const flushAutosave = (keepalive = false): void => {
    cancelAutosave();
    if (!dirty || discarded || !hasPendingAi) return;
    dirty = false;
    void savePendingWork(
      sessionId,
      'npc_brain',
      {
        dialogue_id: dialogueId,
        mode: 'create',
        npc_name: nameInput.value.trim(),
        ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}),
        generated_brain: brainTa.value,
      },
      { keepalive },
    ).catch(() => undefined);
  };

  const scheduleAutosave = (): void => {
    if (!hasPendingAi || discarded) return;
    dirty = true;
    cancelAutosave();
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      flushAutosave(false);
    }, 600);
  };

  brainTa.addEventListener('input', scheduleAutosave);
  nameInput.addEventListener('input', scheduleAutosave);

  const onPageHide = (): void => flushAutosave(true);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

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
        cancelBtn,
        addBtn,
      ),
    ),
    {
      onClose: () => {
        closed = true;
        streamController?.abort();
        streamController = null;
        if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
        flushAutosave(true);
      },
    },
  );

  cancelBtn.addEventListener('click', async () => {
    if (hasPendingAi) {
      const ok = await confirmModal(
        'Descartar cérebro gerado?',
        'O cérebro gerado pela IA e suas edições pendentes serão descartados.',
        { confirmLabel: 'Descartar', danger: true },
      );
      if (!ok) return;
      discarded = true;
      dirty = false;
      cancelAutosave();
      void deletePendingWork(sessionId, 'npc_brain').catch(() => undefined);
      opts?.onDiscarded?.();
    }
    modal.close();
  });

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
        `/api/dialogue/${dialogueId}/participants/generate-brain`,
        { npc_name: npcName, mode: 'create', ...(hintInput.value.trim() ? { hint: hintInput.value.trim() } : {}) },
      );
      if (closed) return;
      hasPendingAi = true;
      dirty = false;
      brainTa.value = res.dynamic_system_prompt;
      syncAutoGrow(brainTa);
      toast('Cérebro sugerido pela IA.', 'info');
    } catch (err) {
      if (!closed) toast((err as Error).message, 'error');
    } finally {
      if (!closed) {
        genBtn.disabled = false;
        genBtn.textContent = 'Gerar cérebro com IA';
        genStatus.classList.add('hidden');
        genStatus.classList.remove('flex');
      }
    }
  });

  if (opts?.initialRunning) {
    genBtn.disabled = true;
    genBtn.textContent = 'Gerando…';
    genStatus.classList.remove('hidden');
    genStatus.classList.add('flex');
    streamController = new AbortController();
    let gotBrain: string | null = null;
    void streamActiveJob(
      sessionId,
      {
        onResult: (res) => {
          const obj = res as { dynamic_system_prompt?: string } | null;
          if (obj && typeof obj.dynamic_system_prompt === 'string') gotBrain = obj.dynamic_system_prompt;
        },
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
        genBtn.disabled = false;
        genBtn.textContent = 'Gerar cérebro com IA';
        genStatus.classList.add('hidden');
        genStatus.classList.remove('flex');
        if (gotBrain) {
          hasPendingAi = true;
          dirty = false;
          brainTa.value = gotBrain;
          syncAutoGrow(brainTa);
          toast('Cérebro sugerido pela IA.', 'info');
        }
      });
  }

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
        `/api/dialogue/${dialogueId}/participants`,
        { npc_name: npcName, dynamic_system_prompt: prompt },
      );
      discarded = true;
      dirty = false;
      cancelAutosave();
      onAdded(res.dialogue);
      modal.close();
      toast(`${res.participant.npc_name} entrou na conversa.`, 'success');
    } catch (err) {
      addBtn.disabled = false;
      toast((err as Error).message, 'error');
    }
  });
}
