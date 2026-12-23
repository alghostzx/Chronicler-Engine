import { api, type ModelsInfo, type Session, type TtsSettingsInfo } from '../../api';
import { confirmModal, formatNumber, h, mount, toast } from '../../dom';
import { icon } from '../../icons';
import { modelOptions } from '../options';

export interface OptionsTabProps {
  container: HTMLElement;
  getSession: () => Session;
  isActive: () => boolean;
  getModels: () => ModelsInfo | null;
  setModels: (m: ModelsInfo) => void;
  save: (patch: Partial<Session>, okMessage: string) => Promise<void>;
  onSessionSaved: (session: Session) => void;
  onOpenStats?: () => void;
}

/** Aba unificada "Opções da Crônica": Modelo, Narração por voz e Compartilhamento por permalink. */
export async function renderOptionsTabContent(props: OptionsTabProps): Promise<void> {
  mount(props.container, h('p', { class: 'text-sm text-muted' }, 'Carregando opções da crônica…'));
  const [, tts] = await Promise.all([
    (async () => {
      if (props.getModels()) return;
      try {
        props.setModels(await api<ModelsInfo>('GET', '/api/models'));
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
  if (!props.isActive()) return;

  const latest = props.getSession();
  const models = props.getModels();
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
            props.onSessionSaved(updated);
            toast('Compartilhamento ativado. O botão de copiar permalink já aparece nas páginas.', 'success');
            void renderOptionsTabContent(props);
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

  mount(
    props.container,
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
              void props.save({ model: modelSelect.value || null, token_limit: n }, 'Modelo e limite salvos.');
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
                  void props.save(
                    { tts_auto: voiceSelect.value === 'inherit' ? null : voiceSelect.value === 'on' },
                    'Narração automática salva.',
                  ),
              },
              'Salvar voz',
            ),
            h('p', { class: 'text-xs text-muted' }, 'A voz, o estilo, o modelo de voz e o padrão global ficam em “Narração por voz”, em “Opções” no menu inicial.'),
          ),
      shareSection,
      props.onOpenStats
        ? h(
            'section',
            { class: 'space-y-3 border-t border-line pt-5', 'data-options-stats': 'true' },
            h('h3', { class: 'font-display text-xs uppercase tracking-wider text-strong' }, 'Estatísticas da crônica'),
            h(
              'p',
              { class: 'text-xs text-muted' },
              'Veja a contagem total de palavras, evolução por página, comparativo entre volumes, ritmo de escrita, NPCs mais presentes e modelos utilizados.',
            ),
            h(
              'button',
              {
                class: 'btn w-full',
                type: 'button',
                'data-open-stats': 'true',
                onClick: () => props.onOpenStats?.(),
              },
              icon('barChart', 15),
              'Mostrar estatísticas da crônica',
            ),
          )
        : null,
    ),
  );
}
