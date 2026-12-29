# API REST e SSE

Todas as rotas da aplicação ficam sob `/api` e falam JSON, exceto as de SSE (geração de texto), áudio (MP3) e exportação (Markdown e EPUB 3); as rotas públicas de compartilhamento sob `/share/` devolvem HTML semântico e capas PNG. Não há autenticação (veja [Segurança](arquitetura.md#segurança-e-privacidade)). Erros voltam como `{ error }` com a mensagem em pt-BR (mais `code`, como `missing_api_key` ou `truncation_required`, quando a interface precisa distinguir o caso); corpos inválidos ou com campos desconhecidos geram `400`.

> [!NOTE]
> A lista de rotas deste documento é conferida contra o código por `npm run check:docs`: uma rota nova (ou removida) sem entrada aqui faz a verificação falhar.

Eventos SSE e o ciclo de geração: [Arquitetura](arquitetura.md#ciclo-de-uma-geração). Códigos de erro recorrentes: `404` (recurso inexistente), `409` (conflito de estado: geração concorrente, diálogo ativo, `missing_api_key`, `truncation_required`), `502` (falha da API do Gemini).

## Saúde e configurações

| Rota | Descrição |
| --- | --- |
| `GET /api/health` | `{ status: "ok" }` (usado pelo `HEALTHCHECK`) |
| `GET /api/settings` | `{ api_key_configured, default_model, default_system_rules, narrator_cache, narrator_thinking_level, hp_alert_percent }` (o texto padrão das regras serve ao *Restaurar padrão*; `narrator_cache` controla o prompt caching do Narrador no Gemini 4; `narrator_thinking_level` define o nível de raciocínio do Narrador `minimal`/`low`/`medium`/`high`, padrão `low`; `hp_alert_percent` define o limite do alerta persistente de HP na Doca) |
| `POST /api/settings/key` | `{ api_key }`: **valida** chamando `models.list` antes de gravar; chave inválida → `400` e nada é salvo. A chave nunca é devolvida |
| `DELETE /api/settings/key` | Remove a chave |
| `PUT /api/settings/model` | `{ default_model }`: modelo padrão global |
| `PUT /api/settings/narrator-cache` | `{ narrator_cache }`: ativa ou desativa o prompt caching nas chamadas do Narrador (`narrative/next` e `regenerate`); desligado por padrão para evitar taxa de escrita de `1.25x` no Gemini 4 quando o intervalo entre páginas passa de 5 min |
| `PUT /api/settings/thinking-level` | `{ narrator_thinking_level }` (`minimal` \| `low` \| `medium` \| `high`, padrão `low`): define o `thinkingLevel` do Gemini 4 para a narração principal (`narrative/next`, `regenerate`, `composed`, `conclude`, `narrate-dialogue`); tarefas auxiliares (compactação, decomposição, falas de diálogo e cérebros de NPC) usam sempre `minimal` |
| `PUT /api/settings/hp-alert` | `{ hp_alert_percent }` (inteiro `0–80`, padrão `20`; `0` desativa): define o percentual de HP restante a partir do qual o alerta persistente com atalho para compactar aparece na Doca |
| `GET /api/models` | `{ models, default_model, effective_default_model, available }`. Lista de `models.list` com suporte a `generateContent`, filtrada exclusivamente para **texto da família Gemini 4** (sem legados <4, imagem, TTS, música, transcrição, agentes e multimodais de saída) e em cache por 10 min (`?refresh=true` força). `effective_default_model` aplica o *fallback* (Helium → Hydrogen → primeiro Gemini 4) |

## Sessões

| Rota | Descrição |
| --- | --- |
| `GET /api/sessions` | `{ sessions }`: as crônicas salvas |
| `POST /api/sessions` | Cria (`201 { session }`). `title` obrigatório; `system_rules`, `world_context`, `active_theme`, `token_limit` (1.000–10.000.000), `model`, `tts_auto` opcionais |
| `GET /api/sessions/:id` | `{ session, pages, archives, archived_pages, active_dialogue, known_npcs, active_job, pending_work, state_rev, tts_enabled, hp_alert_percent }`: páginas ativas já com `audio` (só metadados), o diálogo ativo (com `participants` e seus cérebros), `known_npcs` (nomes canônicos de NPCs já usados na crônica para autocomplete), `active_job` (job assíncrono em andamento ou retido em memória), `pending_work` (trabalhos de IA persistidos em SQLite: `composed`, `decompose`, `compaction`, `npc_brain`), `state_rev` (revisão monotônica para o espelho SSE), se a narração nativa está habilitada e o limite do alerta de HP |
| `GET /api/sessions/:id/events` | SSE (`?since=<rev>` opcional): canal de espelhamento dirigido pelo servidor; emite `hello { rev }` ao conectar e `sync { rev, reason }` a cada mutação de estado da sessão (com catch-up automático se `since < rev`), permitindo que todos os clientes espelhem a máquina de estados do servidor independentemente de `visibilitychange` |
| `GET /api/sessions/:id/active-job/stream` | SSE: reconecta ao job assíncrono em andamento na sessão (reenvia snapshot acumulado `start`/`chunk`/`status` e continua em tempo real até `done`; `404` se não houver job) |
| `POST /api/sessions/:id/active-job/cancel` | `{ cancelled }`: cancela explicitamente em 1 clique o job em andamento na sessão (atômico, sem gravar nada parcial) |
| `DELETE /api/sessions/:id/active-job` | `{ dismissed }`: dispensa um resultado pronto de modal (`decompose` / `compaction_preview`) ou erro retido em memória |
| `PUT /api/sessions/:id/pending-work/:kind` | `{ payload }` (`kind` = `decompose` \| `compaction` \| `npc_brain`): persiste autosave de edições manuais feitas nos modais de revisão no SQLite |
| `DELETE /api/sessions/:id/pending-work/:kind` | `{ deleted }` (`kind` = `composed` \| `decompose` \| `compaction` \| `npc_brain`): descarta explicitamente um trabalho pendente persistido em SQLite |
| `PUT /api/sessions/:id/context` | Atualiza os mesmos campos de `POST` (ao menos um) |
| `PUT /api/sessions/:id/draft` | `{ draft_prompt, updated_at? }` (0–20.000 chars): salva (ou limpa, com `""`) o rascunho de prompt de página nova da Doca com timestamp `draft_updated_at`, sincronizado entre aparelhos; zerado automaticamente quando `POST /api/sessions/:id/narrative/next` grava uma nova página |
| `POST /api/sessions/:id/share/enable` | Ativa irreversivelmente o compartilhamento por permalink (`share_enabled = true`) nesta crônica |
| `DELETE /api/sessions/:id` | Exclui (cascata) e cancela os jobs de áudio |
| `GET /api/sessions/:id/export` | Markdown da crônica: `?scope=all\|active\|archived` e `?include_context=true` ([Narrador](narrador.md#exportação-em-markdown)) |
| `GET /api/sessions/:id/stats` | `{ totals, volumes, pages, timeline, top_npcs, models }`: painel completo de estatísticas da crônica (palavras, tempo estimado, evolução por página, comparativo de volumes, ritmo de escrita, NPCs em diálogo e modelos usados) |
| `GET /api/sessions/:id/token-count` | `{ tokens_used, token_limit, model, hp_percent, state }` ([HP](narrador.md#hp-do-narrador)) |

## Ciclo narrativo (SSE)

| Rota | Descrição |
| --- | --- |
| `POST /api/sessions/:id/narrative/decompose` | `{ player_instruction, guidance?, before_page_id?, target_parts?, include_recent_context?, expected_last_page_id? }` → `{ shared_context, parts: [{ title, prompt }] }`: decompõe um esboço longo em contexto compartilhado (extraído apenas do esboço) + sub-prompts focados (`disableCache: true`; persiste o resultado em `session_pending_work`; na primeira decomposição inclui páginas recentes inteiras até 20.000 chars com regra de >50% na fronteira; com `include_recent_context: false` — usado em **Re-fatiar** — omite o contexto recente; `target_parts` 2–10 opcional) |
| `POST /api/sessions/:id/narrative/composed/resume` | SSE: retoma uma página composta interrompida a partir do checkpoint salvo em `session_pending_work` (`kind = 'composed'`), reaproveitando todas as partes já geradas sem pagá-las novamente |
| `POST /api/sessions/:id/narrative/next` | `{ player_instruction, composed_parts?, composed_part_titles?, composed_shared_context?, expected_last_page_id? }`: gera a próxima página por SSE (`start`, `chunk`, `status`, `page`, `dialogue_trigger`, `error`, `done`); com `composed_parts` (2–12), executa em sequência com cache ativo no lote, salva checkpoint incremental por parte em `session_pending_work`, grava as sub-partes em `narrative_page_parts` e consolida em 1 página atômica (`409 stale_state` se `expected_last_page_id` divergir da última página do servidor) |
| `PUT /api/narrative/pages/:id` | `{ generated_text }`: edição direta; preserva as seguintes; descarta o MP3 da página (preservando trechos em cache para sintetizar só as mudanças) |
| `GET /api/narrative/pages/:id/parts` | `{ page_id, shared_context, parts: [{ id, part_index, title, prompt, generated_text }] }`: lista o contexto compartilhado e as sub-partes persistidas de uma página composta |
| `PUT /api/narrative/pages/:id/parts` | `{ parts: [{ id, generated_text }] }`: edita diretamente o texto de uma ou mais sub-partes, reconstrói `generated_text` preservando páginas seguintes e invalida o MP3 consolidado |
| `POST /api/narrative/pages/:id/regenerate` | `{ player_instruction, confirm_truncate?, composed_parts?, composed_part_titles?, composed_shared_context?, start_part_index? }` (SSE): refaz a página (normal, composta ou cascata a partir da Parte `start_part_index`, preservando `1..(K-1)`); `409 truncation_required` com `pages_to_discard` se houver seguintes e faltar a confirmação |
| `POST /api/narrative/pages/:id/branch` | `{ confirm_truncate? }`: descarta as seguintes (sem gerar); `{ discarded, last_page_id }` |

## Diálogo

| Rota | Descrição |
| --- | --- |
| `POST /api/sessions/:id/dialogue/start` | `{ player_name? }` → `201 { dialogue, messages: [] }`: inicia o Modo Diálogo manualmente (exige ≥ 1 página e nenhum diálogo ativo), reaproveitando o último `player_name` usado na crônica e abrindo diretamente na etapa de preparação dos cérebros |
| `GET /api/sessions/:id/dialogue/active` | `{ dialogue, messages }` (reconexão após recarregar; `dialogue.participants` traz os NPCs em ordem de turno com seu `dynamic_system_prompt`) |
| `POST /api/dialogue/:id/prepare-brains` | `{ participants?: [{ npc_name, hint? }], player_name? }` → `{ dialogue }`: gera os cérebros iniciais (6 pilares) dos personagens do diálogo incorporando a direção autoral (`hint`) de cada um antes da troca de falas (e atualizando `player_name`, se informado) |
| `POST /api/dialogue/:id/message` | `{ message?, pass_turn?, retry_pending? }` → SSE (`Accept: text/event-stream`, eventos `player_turn`, `status`, `npc_turn`, `done`, `error`) ou JSON `{ player_message, npc_message, npc_messages, npc_wants_to_end }`: grava e transmite cada turno assim que ele se encerra (fala do jogador e cada NPC em sequência) ou retoma a rodada a partir do NPC pendente (`retry_pending: true`) |
| `POST /api/dialogue/:id/participants` | `{ npc_name, dynamic_system_prompt }` → `201 { participant, dialogue }`: adiciona mais um NPC à roda de conversa |
| `PUT /api/dialogue/:id/participants/:participantId` | `{ npc_name?, dynamic_system_prompt? }` → `{ participant, dialogue, messages }`: altera o nome e/ou o cérebro (`dynamic_system_prompt`) de um NPC durante o diálogo |
| `DELETE /api/dialogue/:id/participants/:participantId` | `{ dialogue }`: remove o NPC da conversa (`409` se restar apenas 1 participante) |
| `POST /api/dialogue/:id/participants/generate-brain` | `{ npc_name, hint? }` → `{ dynamic_system_prompt }`: pede à IA para gerar um cérebro novo do zero com base na história, nas falas da cena e na direção autoral |
| `POST /api/dialogue/:id/participants/edit-brain` | `{ npc_name, current_brain, hint? }` → `{ dynamic_system_prompt }`: pede à IA para editar o cérebro existente preservando sua base, incorporando o histórico da conversa até agora e a nova direção autoral |
| `POST /api/dialogue/:id/conclude` | SSE: o Narrador escreve a página em prosa (até 3 tentativas; *fallback* cru); eventos `start`, `chunk`, `status`, `retry`, `page { page, discarded, narration }`, `error`, `done` |
| `POST /api/dialogue/:id/cancel` | Descarta o diálogo e as mensagens, sem narrar |
| `POST /api/narrative/pages/:id/narrate-dialogue` | SSE: reprocessa uma página de diálogo **crua** em prosa; não toca nas seguintes |
| `POST /api/narrative/pages/:id/redo-dialogue` | `{ confirm_truncate? }` → `201 { dialogue, messages: [] }`: abre um novo diálogo com os mesmos participantes e personas; a página só muda ao encerrar |

Detalhes: [Modo Diálogo](modo-dialogo.md).

## Compactação e volumes

| Rota | Descrição |
| --- | --- |
| `POST /api/sessions/:id/compact/preview` | `{ covered_page_end_index? }`: gera a minuta da sinopse até a página escolhida (ou ~75% do peso se omitido; não grava nada) |
| `POST /api/sessions/:id/compact/refine` | `{ current_summary, covered_page_end_index }`: audita a sinopse atual contra o texto original e retorna versão refinada/enriquecida (não grava nada) |
| `POST /api/sessions/:id/compact/commit` | `{ title?, summary_text, covered_page_start_index, covered_page_end_index }`: cria o volume (sem anexar ao `world_context`; as sinopses passam a ser injetadas dinamicamente) e arquiva as páginas numa transação; em seguida descarta os trechos WAV em cache das páginas arquivadas |
| `PUT /api/archives/:id` | `{ title?, summary_text? }` → `{ archive }`: renomeia o volume e/ou edita sua sinopse, invalidando o cache da capa quando o título muda |
| `GET /api/archives/:id/pages` | `{ archive, pages }`: as páginas de um volume, sob demanda |
| `POST /api/archives/:id/audio/batch` | `{ from_page_id }`: agenda, em ordem, o áudio das páginas do volume dali até a última do volume que ainda não têm áudio válido nem job; `{ started, pages }` |
| `GET /api/archives/:id/export` | Exporta um volume em Markdown (`?format=md&include_summary=true\|false`, padrão) ou em **EPUB 3** (`?format=epub`, com capa temática destacando o título do volume, metadados `series`/`series_part` e cada página como capítulo, sem sinopse) |

## Compartilhamento público (permalinks)

Rotas sob `/share/` (projetadas para *bypass* isolado em proxies como Authelia; sem listagem, `X-Robots-Tag: noindex, nofollow`; respondem `404` se a crônica não tiver `share_enabled = true`). Detalhes, configuração do Authelia e fluxo com o ElevenReader em [Compartilhamento e ElevenReader](compartilhamento-e-elevenreader.md).

| Rota | Descrição |
| --- | --- |
| `GET /share/p/:id` | HTML semântico limpo da página (funciona inclusive após compactação em volume), com Open Graph (`og:image`, `og:title`), Twitter Card e JSON-LD `Article` para importação em leitores como o ElevenReader |
| `GET /share/cover/p/:id.png` | Capa PNG (`800×1200`) gerada na paleta escura do tema da crônica (título, número da página e selo de diálogo), cacheada em `share_covers` e re-gerada automaticamente se o tema/título mudar |

## Narração por voz

Funcionamento em [Narração por voz](narracao-por-voz.md).

| Rota | Descrição |
| --- | --- |
| `POST /api/narrative/pages/:id/audio` | `202`: gera (ou gera de novo) o áudio da página em segundo plano; `409 missing_api_key` sem chave |
| `GET /api/narrative/pages/:id/audio/status` | Estado do job/áudio da página (`generating` com `done`/`total`, `ready`, `error`) |
| `POST /api/narrative/pages/:id/audio/cancel` | Cancela a geração da página |
| `GET /api/narrative/pages/:id/audio` | O MP3, com `Range` (`206`/`416`), `ETag`, `Cache-Control: private, no-cache`; `?download=true` baixa como anexo |
| `DELETE /api/narrative/pages/:id/audio` | Apaga o áudio da página e seus trechos em cache |
| `GET /api/sessions/:id/audio` | `{ pages: [{ page_id, order_index, kind, audio }] }`: estado do áudio de todas as páginas ativas, sem bytes (reprodução contínua) |
| `POST /api/sessions/:id/audio/batch` | `{ from_page_id }`: agenda, em ordem, as páginas dali até a última que não têm áudio válido nem job (retenta as com erro); `{ started, pages }`; `409 missing_api_key` antes de agendar; idempotente |
| `POST /api/sessions/:id/audio/cancel` | `{ page_ids }`: cancela jobs só de páginas dessa sessão; `{ cancelled, pages }` |
| `GET /api/settings/tts` | Configuração (`enabled`, `auto_default`, `model`, `voice`, `style`) mais `defaults`, `models`, `voices`, `style_max` e `usage` (soma de `page_audio` e `page_audio_chunks`) |
| `PUT /api/settings/tts` | Atualiza a configuração (ao menos um campo) |
| `POST /api/settings/tts/sample` | Gera uma amostra de voz (MP3) com a configuração atual ou a informada; não é guardada |
| `DELETE /api/audio` | Apaga **todos** os áudios e trechos em cache; `{ deleted, usage }` |

As listagens de páginas e o evento SSE `page` já trazem `audio` (metadados; os blobs nunca vão em listagens). `tts_auto` entra no `PUT /api/sessions/:id/context`.
