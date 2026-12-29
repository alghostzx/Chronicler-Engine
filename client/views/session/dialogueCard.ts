import type { DialogueParticipant, Page } from '../../api';
import { autoGrow, formatActionLine, h, splitDialogueSegments } from '../../dom';
import { icon } from '../../icons';
import type { BrainSetupDraft, DialogueState, Ghost } from './types';

export interface DialogueCardProps {
  ghost: Ghost | null;
  dlg: DialogueState | null;
  busy: boolean;
  redoing: Page | undefined;
  needsBrainSetup: boolean;
  knownNpcs?: string[];
  ensureBrainSetupDraft: () => BrainSetupDraft | null;
  onDraftChanged: () => void;
  onCancelDialogue: () => void;
  onPrepareBrains: () => void;
  onOpenParticipant: (p: DialogueParticipant) => void;
  onOpenAddParticipant: () => void;
  onRetryTurn: () => void;
}

export function renderDialogueCard(props: DialogueCardProps): HTMLElement | null {
  const { ghost, dlg, busy, redoing } = props;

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

  if (props.needsBrainSetup) {
    const draft = props.ensureBrainSetupDraft()!;
    const locked = busy || draft.generating;
    const knownNpcs = props.knownNpcs ?? [];
    const datalistId = knownNpcs.length > 0 ? 'known-npcs-datalist' : null;
    const datalistEl =
      datalistId !== null
        ? h(
            'datalist',
            { id: datalistId },
            ...knownNpcs.map((name) => h('option', { value: name })),
          )
        : null;
    const playerNameInput = h('input', {
      class: 'input text-sm',
      type: 'text',
      value: draft.playerName,
      disabled: locked,
      placeholder: 'Protagonista',
      'aria-label': 'Nome do protagonista',
    });
    playerNameInput.addEventListener('input', () => {
      draft.playerName = playerNameInput.value;
    });
    return h(
      'section',
      {
        class: 'card border-accent font-sans text-base',
        'data-dialogue-setup': 'true',
        'aria-label': dlg.dialogue.npc_name ? `Preparar diálogo com ${dlg.dialogue.npc_name}` : 'Preparar Modo Diálogo',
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
              props.onDraftChanged();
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
        'label',
        { class: 'mb-3 block space-y-1 text-xs font-semibold uppercase tracking-wider text-muted' },
        'Nome do protagonista (opcional)',
        playerNameInput,
      ),
      datalistEl,
      h(
        'div',
        { class: 'space-y-3' },
        ...draft.items.map((item, idx) => {
          const nameInput = h('input', {
            class: 'input flex-1 text-sm',
            type: 'text',
            value: item.npc_name,
            disabled: locked,
            list: datalistId,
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
                      props.onDraftChanged();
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
            onClick: props.onCancelDialogue,
          },
          'Cancelar diálogo',
        ),
        h(
          'button',
          {
            class: 'btn btn-primary',
            type: 'button',
            disabled: locked,
            onClick: props.onPrepareBrains,
          },
          draft.generating ? 'Gerando cérebros…' : 'Gerar cérebros e iniciar diálogo',
        ),
      ),
    );
  }

  const playerLabel = dlg.dialogue.player_name ?? 'Protagonista';
  const participants = dlg.dialogue.participants ?? [];
  const multi = participants.length > 1 || dlg.dialogue.npc_name.includes(' e ');
  const controlsDisabled = busy || dlg.waiting;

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
  for (const m of dlg.messages) {
    if (m.sender === 'npc') assignNpcSlot(m.speaker_name || dlg.dialogue.npc_name);
  }

  return h(
    'section',
    {
      class: 'card border-accent font-sans text-base',
      'data-dialogue-card': 'true',
      'aria-label': `${redoing ? 'Refazendo diálogo' : 'Diálogo'} com ${dlg.dialogue.npc_name}`,
    },
    h(
      'div',
      { class: 'mb-3 flex flex-wrap items-center justify-between gap-2' },
      h(
        'h3',
        { class: 'font-display text-sm uppercase tracking-wider text-accent' },
        `${redoing ? 'Refazendo diálogo' : 'Diálogo'} — ${dlg.dialogue.npc_name}`,
      ),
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
              onClick: () => props.onOpenParticipant(p),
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
            onClick: props.onOpenAddParticipant,
          },
          '+ Personagem',
        ),
      ),
    ),
    redoing
      ? h(
          'p',
          { class: 'mb-3 text-xs text-muted' },
          `A página ${redoing.order_index} só é substituída quando você encerrar este novo diálogo. Descartar mantém tudo como estava.`,
        )
      : null,
    dlg.messages.length === 0
      ? h('p', { class: 'text-sm text-muted' }, `Diga algo a ${dlg.dialogue.npc_name} (ou use {ação} entre chaves) para começar a conversa, ou passe a vez.`)
      : null,
    h(
      'div',
      { class: 'space-y-2' },
      ...dlg.messages.flatMap((m) => {
        const isPlayer = m.sender === 'player';
        const speaker = isPlayer ? playerLabel : m.speaker_name || dlg.dialogue.npc_name;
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
      dlg.waiting
        ? h(
            'p',
            {
              class: 'flex items-center gap-2 text-sm text-accent',
              'data-dialogue-status': 'waiting',
              'aria-live': 'polite',
            },
            icon('loader', 14),
            dlg.respondingNpc
              ? (dlg.respondingTotal ?? 1) > 1
                ? `${dlg.respondingNpc} está respondendo (${dlg.respondingIndex ?? 1} de ${dlg.respondingTotal})…`
                : `${dlg.respondingNpc} está respondendo…`
              : multi
                ? `${dlg.dialogue.npc_name} estão respondendo (${participants.map((p) => p.npc_name).join(' → ')})…`
                : `${dlg.dialogue.npc_name} está respondendo…`,
          )
        : dlg.dialogue.pending_participant_id
          ? (() => {
              const pendingName =
                dlg.dialogue.pending_npc_name ||
                participants.find((p) => p.id === dlg.dialogue.pending_participant_id)?.npc_name ||
                dlg.dialogue.npc_name;
              return h(
                'div',
                {
                  class:
                    'mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-hp-low bg-main px-3 py-2 text-xs text-hp-low',
                  'data-dialogue-retry': 'true',
                },
                h('span', null, dlg.lastError || `O turno de ${pendingName} falhou e aguarda nova tentativa.`),
                h(
                  'button',
                  {
                    class: 'btn btn-primary px-3 py-1 text-xs',
                    type: 'button',
                    disabled: controlsDisabled,
                    'aria-label': 'Tentar novamente',
                    onClick: props.onRetryTurn,
                  },
                  `Tentar novamente (${pendingName})`,
                ),
              );
            })()
          : null,
    ),
  );
}
