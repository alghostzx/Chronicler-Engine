# TASKS.md — diário para agentes de IA

> **Público:** agentes (LLMs) que trabalham neste repositório. Não é documentação para usuários (isso é o [README](README.md) e a pasta [`docs/`](docs)). Aqui está tudo que um agente precisa saber para continuar o projeto: o que existe, o que foi feito, o que falta, as regras de trabalho e as armadilhas conhecidas.
>
> **Mantenha este arquivo atualizado** ao final de cada fase: atualize o "Estado atual", acrescente uma linha ao histórico e mova pendências. Conteúdo técnico detalhado vai no documento do tema em `docs/`, **não aqui**.

## Resumo do projeto

**Chronicler Engine**: app web local de escrita/RPG narrativo. O jogador escreve instruções; o Gemini é o **Narrador** e responde em prosa, uma **página** por instrução, num *Tome*. Fastify + `better-sqlite3` no servidor; TypeScript puro + Tailwind 3 no cliente (bundle esbuild em `public/assets/`, ignorado pelo git); SQLite como único armazenamento (inclusive áudio). Interface em pt-BR. Repositório público (`github.com/alghostzx/Chronicler-Engine`, MIT), 100% gerado por IA; cada *push* em `main` reconstrói a imagem do GHCR. Schema atual: **v10**. Node ≥ 22.

## Mapa de documentação (fonte da verdade)

| Assunto | Documento |
| --- | --- |
| Visão geral, stack, estrutura do código, ciclo de geração, SSE, Docker | [`docs/arquitetura.md`](docs/arquitetura.md) |
| Payload do Narrador, regras, saída estruturada, páginas, HP, compactação, export | [`docs/narrador.md`](docs/narrador.md) |
| Modo Diálogo (persona, conclusão narrada, fidelidade, refazer, reprocessar) | [`docs/modo-dialogo.md`](docs/modo-dialogo.md) |
| Prompts, schemas e payloads enviados à API do Gemini em cada chamada | [`docs/prompts-e-chamadas-llm.md`](docs/prompts-e-chamadas-llm.md) |
| Schema, migrações, histórico de versões | [`docs/modelo-de-dados.md`](docs/modelo-de-dados.md) |
| Rotas REST/SSE (**verificadas por `check:docs`**) | [`docs/api.md`](docs/api.md) |
| Narração por voz e reprodução contínua | [`docs/narracao-por-voz.md`](docs/narracao-por-voz.md) |
| Permalinks (`/share/`), capas PNG, Authelia, EPUB e ElevenReader | [`docs/compartilhamento-e-elevenreader.md`](docs/compartilhamento-e-elevenreader.md) |
| Interface, temas, cartão de página, celular | [`docs/interface.md`](docs/interface.md), [`docs/celular-pwa.md`](docs/celular-pwa.md) |
| Instalação, segurança, backup, variáveis de ambiente | [`docs/instalacao-e-operacao.md`](docs/instalacao-e-operacao.md) |
| Comandos, testes, verificações visuais, convenções | [`docs/desenvolvimento.md`](docs/desenvolvimento.md) |
| Por quês, **invariantes e seus testes**, limites conhecidos | [`docs/decisoes.md`](docs/decisoes.md) |

O antigo *design document* (um arquivo único com especificação + diário de decisões numerado) foi **desmembrado nesses documentos e removido**; não procure por referências de seção numerada.

## Regras de trabalho (acordadas com o autor)

- **Idioma:** responder ao autor em **pt-BR**, de forma concisa, em Markdown. Código em inglês/português como já está; interface e docs em pt-BR.
- **Git:** funcionalidade nova em ramo `feature/...` (ou de tópico: `docs/...`) com **commits parciais**; depois *merge* em `main` com `--no-ff`. Bugfixes e pequenos patches (ex.: ajustes pontuais ou atualização de documentação) podem ser commitados diretamente em `main`. **`git push` está autorizado automaticamente** ao concluir e validar a entrega (portão de qualidade verde). Comandos de escrita do git, vitest, navegadores, npm e `tsx` com rede precisam rodar **fora do sandbox**.
- **Segredos:** nunca imprimir nem versionar a chave do Gemini. `GEMINIKEY.txt`, `data/`, `*.db*` e `public/assets/` são ignorados pelo git. Apagar artefatos temporários locais.
- **Honestidade:** declarar o que não pôde ser verificado (celular real, áudio ouvido, iOS). Ver [Limites conhecidos](docs/decisoes.md#limites-conhecidos).
- **Comentários:** preservar comentários e docstrings que não tenham relação com a mudança. Comentários de código apontam para `docs/*.md`.
- **Documentação:** cada mudança de comportamento atualiza **só o documento do tema** (e este arquivo, se mudar o estado). Rode `npm run check:docs` (também roda no `npm test`).
- **Migrações:** mudou o schema? Crie a migração ([como](docs/modelo-de-dados.md#como-criar-uma-migração)); só quebrar o banco quando migrar for muito trabalhoso.
- **Fim de cada fase:** `npm run typecheck:all`, `npm test`, `npm run build`, `npm run check:docs`; e, se mexeu na UI, as verificações visuais relevantes.

### Armadilhas conhecidas (de sessões anteriores)

- Em *shell*, crase dentro de aspas duplas é substituída por comando: para edições multilinha, use *heredocs* de Python/arquivos, não `echo "...`x`..."`.
- `npm run check:*` abrem Chromium e levam 1–3 min: rode em segundo plano e consulte depois. Eles **regravam dezenas de PNGs** com diferenças irrelevantes: reverta com `git checkout -- docs/screenshots/<pasta>` e mantenha só as capturas novas e significativas.
- A saída das ferramentas pode dobrar barras invertidas; confira o arquivo real antes de concluir que há um erro.
- Não há `GET /api/audio/usage`: o `usage` do armazenamento de áudio vem dentro de `GET`/`PUT /api/settings/tts` e de `DELETE /api/audio`.
- `countTokens` da Developer API **rejeita** `systemInstruction`: as regras são contadas como texto somado ao conteúdo.
- Podman: `up -d --build` pode manter o contêiner antigo; use `--force-recreate`.

## Estado atual (capacidades)

Tudo abaixo está **implementado e testado** (suíte Vitest; `check:*` em Chromium, alguns também em Firefox):

- **Núcleo narrativo:** payload isolado (só prosa), saída JSON estruturada com `propertyOrdering`, SSE com parse incremental, edição direta, regeneração com truncamento atômico, ramificar, trava de concorrência por sessão.
- **HP e compactação:** `countTokens` real com cache por hash; seleção explícita de até qual página compactar (pré-selecionada na sugestão de 75/25 por peso) e minuta de sinopse sob demanda revisável; volumes (`chronicle_archives`); páginas arquivadas legíveis e exportáveis.
- **Modo Diálogo:** suporte a múltiplos NPCs na mesma roda (`dialogue_participants`) em turnos sequenciais com persistência e transmissão SSE **turno a turno** (`player_turn`, `status`, `npc_turn`, `done`, `error`), ponto de retomada persistido no banco (`pending_participant_id`, botão *Tentar novamente* para o NPC que falhou), opção de pular (`pass_turn`) e botão *Passar a vez* para o jogador; etapa inicial de Direção Autoral antes de gerar cérebros, visualização e edição autoral em tempo real do "cérebro" (`dynamic_system_prompt`) de cada participante, além de adição/remoção de NPCs e geração de cérebro com IA; ações físicas intercaladas `{...}`; conclusão **narrada** (prosa com falas literais, verificação de fidelidade, até 3 tentativas, *fallback* para transcrição crua); *Narrar diálogo* (reprocessar crua sem tocar nas seguintes); *Refazer* não destrutivo.
- **Voz:** Gemini TTS pela Interactions API; MP3 48 kbps no SQLite; trechos de 1500 caracteres sintetizados em paralelo por página; geração automática (uma opção só, global/por crônica, para prosa e diálogo); **reprodução contínua** com modal de faltantes, geração em segundo plano; o **player mora numa barra fixa** (a página só mostra o status da geração e o menu *Opções do áudio*).
- **Interface:** tela inicial (logo Srcery), Opções, Tome em cartões de página, gaveta de contexto, leitor de volume, 5 temas × claro/escuro (incluindo *Aventura — Guilda*), app shell no celular, PWA instalável (sem service worker).
- **Entrega:** imagem multi-stage (Node 22 Alpine), Docker e Podman rootless validados, encerramento gracioso, migrações automáticas com backup (v3→v4→v5→v6→v7→v8→v9).

## Pendências e riscos abertos

Nenhuma fase está em andamento. O que resta é, em geral, **validação que só o autor pode fazer** ou decisão futura:

- [ ] Confirmar no **celular real** (Android Chrome; iOS/Safari) o layout, a instalação PWA e a reprodução contínua com a tela bloqueada.
- [ ] O autor **ouvir** a narração dos diálogos narrados e avaliar a qualidade literária/efeito no TTS.
- [ ] Modelos `gemma-*` aparecem no seletor, mas `systemInstruction`/JSON não foram testados com eles.
- [ ] `npm audit`: 7 vulnerabilidades, todas em dependências de **desenvolvimento** (produção: 0).
- [ ] A verificação de fidelidade do diálogo é heurística (palavras e ordem; ignora pontuação e não vê palavras acrescentadas dentro de uma fala).
- Ideias sem compromisso: nenhuma registrada pelo autor no momento. Antes de propor algo novo, leia [Decisões](docs/decisoes.md): várias "funcionalidades óbvias" foram recusadas de propósito (ex.: reprodução contínua automática sem confirmar custo).

## Histórico por fase (todas concluídas)

| Fase | Entrega | Onde ler hoje |
| --- | --- | --- |
| 0 | Scaffold (`package.json`, `tsconfig`, Fastify, `/api/health`, `.gitignore`) | [Arquitetura](docs/arquitetura.md) |
| 1 | Banco e repositórios (schema idempotente, WAL, `user_version`) | [Modelo de dados](docs/modelo-de-dados.md) |
| 2 | Configurações e sessões; `models.list` com cache; validação estrita de corpo | [API](docs/api.md) |
| 3 | Núcleo narrativo: `contextBuilder`, JSON estruturado, SSE, regenerar/editar | [Narrador](docs/narrador.md) |
| 4 | HP: `countTokens` real, estados verde/amarelo/vermelho, cache por hash | [Narrador](docs/narrador.md#hp-do-narrador) |
| 5 | Modo Diálogo (persona isolada, `/message`, `/conclude`, `/cancel`, reconexão) | [Modo Diálogo](docs/modo-dialogo.md) |
| 6 | Compactação (75/25, preview sem efeitos, commit transacional) | [Narrador](docs/narrador.md#compactação-livro-de-crônicas) |
| 7 | Frontend (temas, gaveta, Tome com streaming, HP, diálogo, revisão da sinopse) | [Interface](docs/interface.md) |
| 8 | Docker/Podman (multi-stage, entrypoint com `su-exec`, compose) | [Arquitetura](docs/arquitetura.md#empacotamento-docker) |
| 9 | Verificação final com a API real (`scripts/live-*.ts`) | [Desenvolvimento](docs/desenvolvimento.md#verificações-visuais) |
| 10 | Favicon, claro/escuro, **Salvar .md** | [Narrador](docs/narrador.md#exportação-em-markdown) |
| 11 | Cabeçalho só com ícones, menus de tema/modo, responsividade | [Interface](docs/interface.md#controles-tooltips-e-acessibilidade) |
| 12 | README, capturas, `SIGTERM` gracioso, Docker validado | [Capturas](docs/capturas-de-tela.md) |
| 13 | **Páginas** (bloco → página, cartão por página, volumes legíveis, export por escopo, 8 temas) | [Interface](docs/interface.md#cartão-de-página) |
| 14 | Mobile: app shell (`100dvh`, `visualViewport`), tela cheia, PWA | [Celular e PWA](docs/celular-pwa.md) |
| 15 | Narração por voz (TTS, MP3 no SQLite, geração automática) | [Narração por voz](docs/narracao-por-voz.md) |
| 16 | Tela inicial de jogo (logo Srcery, quadros, Opções) | [Interface](docs/interface.md#tela-inicial) |
| 17 | Diálogo como página + **migrações reais** (schema v4) | [Modo Diálogo](docs/modo-dialogo.md), [Modelo de dados](docs/modelo-de-dados.md#migrações) |
| 18 | Diálogo narrado + reprocessar cruas (schema v5; chunk TTS volta a 1500) | [Modo Diálogo](docs/modo-dialogo.md#narrar-diálogo-reprocessar) |
| 19 | Reprodução contínua (rotas de lote, controlador, banner, Media Session) | [Narração por voz](docs/narracao-por-voz.md#reprodução-contínua) |
| 20 | Revisão geral da documentação: README enxuto, `docs/` por tema, `check:docs`, fim do design document | [Desenvolvimento](docs/desenvolvimento.md#checkdocs) |
| 21 | Narração automática **única** (some a opção própria dos diálogos; schema v6) | [Narração por voz](docs/narracao-por-voz.md#geração-automática), [Modelo de dados](docs/modelo-de-dados.md#histórico-de-versões) |
| 22 | **Player na barra fixa**: a página só mostra o status da geração (+ menu *Opções do áudio*); controles de mídia, anterior/próxima e Interromper numa barra sempre visível (Tome, modo contínuo e leitor de volume) | [Narração por voz](docs/narracao-por-voz.md#a-barra-do-player), [Interface](docs/interface.md#barra-do-player) |
| 23 | **Paralelismo dos trechos de áudio por página**: trechos de 1500 caracteres sintetizados em paralelo (`Promise.all`) com cancelamento atômico e jitter de retentativas | [Narração por voz](docs/narracao-por-voz.md#como-o-áudio-é-feito) |
| 24 | **Uma página por vez + limite de 10 chamadas/min** (`RateLimiter` de janela deslizante, `TTS_MAX_RPM`; conta retentativas e amostras; 429 bloqueia todos; UI "Aguardando o limite da API") | [Narração por voz](docs/narracao-por-voz.md#como-o-áudio-é-feito), [Decisões](docs/decisoes.md) |
| 25 | **Cache de trechos por página (síntese incremental; schema v7)**: tabela `page_audio_chunks` para armazenar trechos em WAV; após edições pontuais de texto, compara hashes por chunk e só sintetiza via Gemini TTS os trechos alterados, economizando cota de 10 RPM | [Narração por voz](docs/narracao-por-voz.md#como-o-áudio-é-feito), [Modelo de dados](docs/modelo-de-dados.md#histórico-de-versões) |
| 26 | **Estabilidade, timeouts, travas infalíveis e higienização de rotas**: timeout de inatividade de 30 s no Gemini (e 180 s na compactação); `TurnRunner.withClaim` para evitar vazamento do lock de sessão; gate de testes e typecheck no CI; transação única atômica no áudio (`AudioRepository.save`); descarte de trechos em cache ao arquivar volumes; `src/routes/common.ts` eliminando duplicações de rota; `tsconfig.test.json` e `npm run typecheck:all` | [Arquitetura](docs/arquitetura.md#ciclo-de-uma-geração), [Desenvolvimento](docs/desenvolvimento.md#comandos) |
| 27 | **Seleção de página limite na compactação e refinamento de sinopse**: caixa de seleção (`<select>`) no modal de compactação (pré-selecionada em ~75% do peso) com geração de minuta sob demanda (`covered_page_end_index` em `/compact/preview` + `splitAtPage`); rota `/compact/refine` e botão *Revisar e enriquecer* para auditoria e enriquecimento em múltiplas passadas; remoção do conflito entre `1/8` e `2.500 palavras` no `COMPACTION_SYSTEM_PROMPT` | [Narrador](docs/narrador.md#compactação-livro-de-crônicas) |
| 28 | **Índice de páginas e abas da gaveta em ícones**: abas da gaveta de contexto representadas por ícones SVG com tooltips e `aria-label` (**Índice**, **Mundo**, **Regras**, **Modelo**, **Voz** e **Crônica**); nova aba **Índice** como primeira opção padrão listando as páginas do Tomo (com selo *Diálogo com {NPC}*) para rolar direto ao início da página (`block: 'start'`), mais switch para incluir páginas arquivadas em volumes (pulando direto para a página dentro do leitor `#/s/<id>/v/<n>?p=<idx>`) | [Interface](docs/interface.md#o-tome-e-a-doca), [Guia de uso](docs/guia-de-uso.md#contexto-e-opções-da-crônica) |
| 29 | **Reprodução contínua dentro dos volumes da crônica**: botão *Ouvir volume* no cartão de sinopse e *Reproduzir a partir daqui* em cada página do leitor de volume (`#/s/<id>/v/<n>`); rota `POST /api/archives/:id/audio/batch` para geração em lote restrita às páginas do volume; rolagem automática ao topo da página (`block: 'start'`) e barra fixa em modo contínuo no volume | [Narração por voz](docs/narracao-por-voz.md#reprodução-contínua), [API](docs/api.md#compactação-e-volumes) |
| 30 | **Diálogo multi-NPC, pipeline de cérebro em 6 pilares e edição autoral (schema v8)**: tabela `dialogue_participants` e `speaker_name` em `dialogue_messages`; o Narrador apenas sinaliza `npc_names` no `dialogue_trigger` e o backend gera o cérebro (6 pilares) de cada NPC em chamada separada via `buildNpcBrainRequest` (com feedback visual de progresso via evento SSE `status`); turnos sequenciais com `pass_turn` e botão *Passar a vez*; visualização/edição do `dynamic_system_prompt` em tempo real, inclusão/remoção de personagens e geração de cérebro com IA (`generate-brain`) | [Modo Diálogo](docs/modo-dialogo.md), [API](docs/api.md#diálogo) |
| 31 | **Atualização geral de capturas de tela e documentação**: modernização de `scripts/screenshots.ts` com suporte a diálogos multi-NPC (Elena e Guarda Real), novas capturas da gaveta de índice (`12-gaveta-indice.png`), diálogo multi-NPC (`13-dialogo-multi-npc.png`) e modal do cérebro com IA (`14-dialogo-cerebro-modal.png`); correção da asserção de ações no leitor de volume em `scripts/check-pages.ts` e atualização de `docs/capturas-de-tela.md` | [Capturas](docs/capturas-de-tela.md) |
| 32 | **Expansão automática (`autoGrow`) das caixas de digitação**: utilitário `autoGrow`/`syncAutoGrow` em `client/dom.ts` aplicado às caixas de instrução do Narrador e fala de diálogo na Doca, edição de página e prompt, cérebro do personagem, direção autoral (convertida em `<textarea>` multilinha) e *Mundo e personagens* em *Nova Crônica*, expandindo dinamicamente conforme o texto cresce até 50% da altura da tela (`50vh`) antes de ativar rolagem vertical | [Interface](docs/interface.md#controles-tooltips-e-acessibilidade) |
| 33 | **Etapa de Direção Autoral ao iniciar o Modo Diálogo, ações `{...}` e calibração dos NPCs**: o gatilho do Narrador (`dialogue_trigger`) grava a página imediatamente e abre o diálogo em estado de preparação no fim do Tome; cartão **Preparar Modo Diálogo — Direção Autoral** permite definir uma direção autoral para cada NPC, editar nomes, adicionar/remover participantes ou descartar o diálogo sem custo antes de acionar `POST /api/dialogue/:id/prepare-brains`; suporte a ações físicas intercaladas entre chaves `{ação}` (ou turnos silenciosos só de `{ação}`) para jogador e NPCs, exibidas em linhas narrativas separadas na UI e transformadas em prosa literária pelo Narrador ao concluir (enquanto `checkDialogueFidelity` cobra literalidade apenas das falas fora de `{...}`); cadência realista de conversa e documentação de todos os prompts em `docs/prompts-e-chamadas-llm.md` | [Modo Diálogo](docs/modo-dialogo.md#ativação), [Prompts LLM](docs/prompts-e-chamadas-llm.md) |
| 34 | **Exibição e persistência turno a turno no Modo Diálogo + retomada de NPC pendente (schema v9)**: `POST /api/dialogue/:id/message` grava e transmite via SSE cada turno assim que ele se encerra (`player_turn`, `status`, `npc_turn`, `done`, `error`), fazendo a fala/ação do jogador e a de cada NPC aparecerem imediatamente na página de diálogo enquanto o próximo participante formula sua resposta; colunas `pending_participant_id` e `pending_pass_turn` em `dialogue_sessions` preservam o ponto de parada se um NPC falhar no meio da rodada e habilitam o botão **Tentar novamente ({Nome do NPC})** (`retry_pending: true`), inclusive após recarregar a página | [Modo Diálogo](docs/modo-dialogo.md), [Modelo de dados](docs/modelo-de-dados.md#histórico-de-versões) |
| 35 | **Separação entre *Gerar cérebro com IA* e *Editar cérebro com IA***: nova rota `POST /api/dialogue/:id/participants/edit-brain` (`buildNpcBrainEditRequest`) e botão **Editar cérebro com IA** no modal do personagem para alterar o cérebro existente preservando identidade, voz, segredos e edições manuais, aplicando o histórico da conversa até agora e a nova direção autoral — separado de **Gerar cérebro com IA**, que cria um cérebro novo do zero | [Modo Diálogo](docs/modo-dialogo.md#o-npc-e-o-sigilo), [Prompts LLM](docs/prompts-e-chamadas-llm.md) |
| 36 | **Tema Aventura (Guilda)**: tema `aventura` (claro e escuro) em esmeralda/petróleo + dourado com fundo pedra clara (`#e6e3da`) / Srcery escuro (`#12110f`) e fontes locais OFL `Philosopher` (display) e `Literata` (leitura, alta legibilidade) empacotadas por `npm run fonts` | [Interface](docs/interface.md#temas-e-modo-claroescuro) |
| 37 | **Cores por personagem e bloco destacado do jogador no bate-papo**: paleta sequencial de 6 cores por tema (`--speaker-1` exclusiva do jogador + `--speaker-2`..`--speaker-6` para NPCs, com paleta Srcery no tema Aventura e equivalentes nos demais 4 temas, validados por WCAG ≥ 4,5:1), aplicada no `Nome:` das falas, na barra lateral das `{ações}` e em ponto indicador nos chips `🧠 Nome`; falas do jogador passam a usar texto normal (`text-ink`) dentro de um bloco de turno com fundo sutilmente destacado (`--dialogue-player-bg`) | [Modo Diálogo](docs/modo-dialogo.md) |
| 38 | **UUIDv7 global, permalinks públicos (`/share/`), capas PNG temáticas e exportação EPUB por volume (schema v10)**: todos os IDs novos e existentes (migrados retroativamente com `created_at` e `foreign_key_check`) passam a usar UUIDv7; compartilhamento irreversível por crônica (`sessions.share_enabled` + `POST /api/sessions/:id/share/enable`) na nova aba unificada **Opções da Crônica** (Modelo + Voz + Compartilhamento); permalinks HTML semânticos em `/share/p/:id` (funcionam inclusive após compactação) com capas PNG `800×1200` temáticas em `/share/cover/p/:id.png` cacheadas em `share_covers` e re-geradas ao mudar o tema; exportação **EPUB 3** por volume (páginas como capítulos, sem sinopse, com capa) combinada com Markdown em botão de download + dropdown de formato (padrão `EPUB`) | [API](docs/api.md#compartilhamento-público-permalinks), [Modelo de dados](docs/modelo-de-dados.md#histórico-de-versões) |
| 39 | **Opção global para ocultar/desativar a narração nativa (Gemini TTS)**: chave `tts_enabled` (`enabled` em `GET`/`PUT /api/settings/tts`, `tts_enabled` em `GET /api/sessions/:id`); quando desligada em *Opções → Narração por voz*, oculta todos os botões de áudio das páginas, volumes e aba *Opções da Crônica*, recolhe os campos de voz em *Opções* (preservando os áudios já salvos e a opção de apagá-los) e bloqueia a geração automática no servidor | [API](docs/api.md#narração-por-voz) |
| 40 | **Autosave do rascunho de prompt de página nova (schema v11)**: coluna `sessions.draft_prompt` e rota `PUT /api/sessions/:id/draft` (0–20.000 chars); `client/draftSync.ts` sincroniza com o servidor com debounce de 500 ms + fallback imediato em `localStorage` e flush `keepalive` ao sair, preservando o rascunho durante o Modo Diálogo, exibindo indicador discreto (`Salvando rascunho…` / `Rascunho salvo`) na Doca e zerando automaticamente na mesma transação quando a nova página é gerada | [API](docs/api.md#sessões), [Modelo de dados](docs/modelo-de-dados.md#histórico-de-versões) |
| 41 | **Reordenação de conversas paralelas e checagem de fidelidade independente de ordem no Modo Diálogo**: `buildDialoguePageRequest` detecta diálogos multi-NPC (≥ 3 participantes) e autoriza o Narrador a agrupar/intercalar conversas paralelas preservando causa e efeito e levando `{ações}` com suas falas; `checkDialogueFidelity` valida cada fala integralmente em qualquer ordem com consumo de ocorrências (falas longas primeiro), encaixe compacto com até 3 interrupções (≤ 45 palavras) e retry citando os trechos exatos das falas reprovadas | [Modo Diálogo](docs/modo-dialogo.md#encerrar-a-conversa-vira-uma-página-narrada), [Prompts LLM](docs/prompts-e-chamadas-llm.md#4-narrar-diálogo-concluído-em-prosa) |
| 42 | **Otimização de Prompt Caching para Gemini 4**: suporte a `disableCache` em `GeminiGateway` (`httpOptions.extraBody.cacheControl.mode = "OFF"` em `generateContentStream` e `cache_control.mode = "off"` em `synthesize`); toggle global `narrator_cache` em *Opções* (`PUT /api/settings/narrator-cache`, padrão desligado para evitar taxa de escrita de 1.25x em leitura pausada > 5 min); política automática OFF em single-turn (`prepare-brains` 1 NPC, `generate-brain`, `edit-brain`, TTS) e ON onde há reuso (turnos de NPC, `prepare-brains` ≥ 2 NPCs, `conclude` e compactação); prefixo unificado entre `compact/preview` e `compact/refine` para 95% de desconto ao refinar | [API](docs/api.md#saúde-e-configurações), [Prompts LLM](docs/prompts-e-chamadas-llm.md#5-compactação-minuta-da-sinopse) |
| 43 | **Nova Doca full-width, HP/Compactação no Índice e Alerta de HP configurável**: caixa de texto ocupa 100% da largura com barra superior limpa (`Rascunho: ⚪/⚫/🟡/🟢/⛔` + `Enviar` no modo normal; grade de 4 botões iguais `Encerrar diálogo`, `Cancelar diálogo`, `Passar a vez`, `Falar` em `grid-cols-2 sm:grid-cols-4` no Modo Diálogo, sem a linha `Falando com:`); barra de HP e `Compactar Crônica` movidos para o topo da aba **Índice** na gaveta; alerta persistente de HP baixo na Doca configurável em *Opções* (`hp_alert_percent`, `PUT /api/settings/hp-alert`, padrão 20%, 0 desativa) | [API](docs/api.md#saúde-e-configurações), [Capturas](docs/capturas-de-tela.md) |
| 44 | **Compositor Unificado Ultra-limpo (Doca + editores de campo único)**: caixa única `.composer` (texto full-width em cima + barra integrada `.composer-bar` na base, eliminando espaço morto acima da Doca) aplicada à Doca (Modo Narração com bolinha SVG de rascunho à esquerda + `Ctrl+Enter` e botão circular `↑` à direita; Modo Diálogo com `✓ Encerrar` / `✕` à esquerda e `⏭` / `↑` à direita em 1 única linha no desktop e no mobile), edição inline de página no Tome, abas **Mundo** e **Regras** da gaveta, modal **Prompt de Origem** e sinopse na **Compactação** | [Capturas](docs/capturas-de-tela.md) |
| 45 | **Animação de envio (orbe luminosa) + esvaziamento imediato da Doca**: ao enviar no Modo Narração ou Modo Diálogo, a caixa de texto esvazia e encolhe imediatamente (liberando metade da tela enquanto a IA gera) e `client/sendAnimation.ts` condensa o texto em uma orbe luminosa na cor `--accent` do tema que voa em arco com rastro curto até o cartão fantasma/diálogo (respeitando `prefers-reduced-motion`); em caso de erro de rede/IA, o texto é restaurado integralmente na caixa com pulso de atenção | [Interface](docs/interface.md) |
| 46 | **Otimização e modularização geral**: build de produção minificado sem sourcemap no Docker (`NODE_ENV=production npm run build`, `app.js` 230 KB → 132 KB, removendo `app.js.map` de 430 KB) e `Cache-Control: immutable` para `.woff2`; `vitest.config.ts` (`isolate: false`, ~18,4 s → ~15 s); modularização de `client/views/session.ts` (2.008 → 700 linhas, `views/session/`), `src/routes/dialogue.ts` (662 → 278 linhas, `dialogueService.ts`) e `client/views/drawer.ts` (617 → 278 linhas, `views/drawer/`); atualização de `@google/genai` para `3.9.0` com tipagem nativa de `cacheControl` e Interactions API (zero `as never` no código) | [Arquitetura](docs/arquitetura.md) |

As fases de funcionalidades seguiram o ritmo: rascunho aprovado pelo autor → ramo `feature/...` → commits parciais → testes + verificação visual → *merge* `--no-ff` → *push* automático após validação (bugfixes e pequenos patches podem ir direto em `main`).

## Verificação (comandos)

```bash
npm test                    # Vitest (inclui test/docs.test.ts = check:docs)
npm run typecheck:all       # Verificação completa de tipos (servidor, cliente, testes e scripts)
npm run build               # servidor (dist/) + cliente (public/assets/)
npm run check:docs          # links, âncoras e rotas da documentação
npm run check:paginas       # 8 temas, cartão de página (Chromium)
npm run check:mobile        # layout 390 px, 3 alturas, 8 temas
npm run check:audio         # voz e reprodução contínua
npm run check:inicio        # tela inicial e Opções, 320–1920 px
```

Estado da suíte ao fim da Fase 46: **458 testes** (33 arquivos) passando; `check:audio`, `check:paginas` e `check:mobile` sem problemas.
