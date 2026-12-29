# O Narrador: contexto, páginas, HP e compactação

Como o Chronicler Engine fala com o Gemini e o que acontece com o texto gerado: o payload de contexto, as regras, a edição e a regeneração (que descartam o futuro), o HP, a compactação em volumes e a exportação. O Modo Diálogo tem [documento próprio](modo-dialogo.md).

## Pipeline do payload

A cada turno, o payload enviado ao Gemini segue esta ordem (função pura em [`src/ai/contextBuilder.ts`](../src/ai/contextBuilder.ts)):

```
┌─────────────────────────────────────────────────────────────┐
│ 1. SYSTEM INSTRUCTION  = sessions.system_rules              │
├─────────────────────────────────────────────────────────────┤
│ 2. # CONTEXTO DO MUNDO     (sessions.world_context)         │
│ 3. # CRÔNICA ANTERIOR      (sinopses de chronicle_archives, │
│                             injetadas dinamicamente)        │
│ 4. # CORPUS NARRATIVO      (generated_text das páginas      │
│                             ativas, em ordem)               │
│ 5. # AÇÃO / ESBOÇO DO JOGADOR PARA A PRÓXIMA CENA           │
└─────────────────────────────────────────────────────────────┘
   (2 a 5 formam um único turno de usuário, nessa ordem)
```

- O modelo usado é `sessions.model` → padrão global → *fallback* (o primeiro Flash listado, com aviso na UI). O identificador fica em `narrative_pages.model_identifier`.
- O `token_limit` é configurável por sessão (padrão 1.000.000).

### Isolamento das meta-instruções

Cada página guarda o `player_instruction` que a originou, para auditoria e re-geração. Mas ao gerar a página N+1, **só o `generated_text` das páginas 1…N entra no corpus**: os prompts anteriores do jogador são omitidos. Páginas arquivadas em volumes também ficam fora (as sinopses delas são injetadas dinamicamente em `# CRÔNICA ANTERIOR`). Isso é um invariante testado (ver [Decisões](decisoes.md#invariantes-e-os-testes-que-os-protegem)).

## Regras do Narrador

As regras padrão ([`src/prompts/narrator.ts`](../src/prompts/narrator.ts)) ficam em `sessions.system_rules` e são editáveis por sessão na Gaveta de Contexto (com *Restaurar padrão*). Em essência:

1. **Não avançar a história além do esboço do jogador.** Narrar a ação e parar quando ela terminar.
2. Manter o tom e o estilo do Contexto do Mundo, em parágrafos curtos, sem paredes de texto.
3. **Modo Diálogo:** se a cena chegar a um confronto interpessoal intenso, ou se o jogador pedir um diálogo direto, preencher o `dialogue_trigger` apenas indicando `activate: true`, `player_name` e a lista `npc_names` (o briefing de cada personagem é gerado em chamadas separadas após a cena).
4. **Responder exclusivamente no JSON estruturado.**

### Saída estruturada

A chamada usa `responseMimeType: application/json` + `responseJsonSchema` ([`src/ai/narratorSchema.ts`](../src/ai/narratorSchema.ts)) e `propertyOrdering: ["narrative_text", "dialogue_trigger"]`, para a prosa chegar primeiro e o *streaming* começar logo:

```json
{
  "narrative_text": "A expansão literária em prosa do turno atual.",
  "dialogue_trigger": {
    "activate": true,
    "player_name": "…",
    "npc_names": ["Elena Vance", "Guarda Real"]
  }
}
```

`dialogue_trigger` com `activate: true` mas sem nenhum nome válido em `npc_names` é tratado como inativo. Quando ativo, a página narrativa é gravada imediatamente e o diálogo abre em estado de preparação (Direção Autoral) para que o autor possa opcionalmente orientar cada personagem antes de disparar `POST /api/dialogue/:id/prepare-brains` (`buildNpcBrainRequest`), que gera o `dynamic_system_prompt` de 6 pilares levando em conta toda a história (inclusive a página recém-escrita) e a direção autoral.

## Páginas

O texto gerado por cada prompt é uma **página** do Tome. O título do cartão é `Página N`, com `N = order_index`: começa em 1, é **absoluto e nunca reaproveitado**. Depois de compactar, o Tome pode começar na "Página 4".

### Edição direta ("na unha")

`PUT /api/narrative/pages/:id` altera só o `generated_text` e **preserva as páginas seguintes** (a história permanece coerente se a edição for textual). O áudio da página é descartado. Páginas arquivadas não são editáveis (`409`).

### Regeneração com truncamento

`POST /api/narrative/pages/:id/regenerate` refaz a página com um novo `player_instruction`. O corpus enviado contém só as páginas ativas **anteriores** à página K.

- Se K é a **última página**, o texto é substituído.
- Se K é **intermediária**, a API responde `409 { code: "truncation_required", pages_to_discard }` sem tocar em nada, até receber `confirm_truncate: true`. Com a confirmação, o `DELETE … WHERE order_index > K` e a atualização da página K ocorrem numa **única transação, depois** da geração bem-sucedida: uma falha nunca apaga dados.
- Páginas de diálogo respondem `409` (use *Refazer diálogo*).

### Ramificar

`POST /api/narrative/pages/:id/branch` descarta as páginas ativas posteriores (sem gerar nada) para o autor continuar dali. Exige `confirm_truncate` se houver posteriores (`409 truncation_required`) e responde `{ discarded, last_page_id }`. É recusado com diálogo ativo ou geração concorrente. Na UI, fica desabilitado na última página.

### Decompositor de Prompt (Página Composta)

Para esboços muito longos com múltiplas cenas, o autor pode usar o botão **Decompor** na Doca (que ganha destaque a partir de 1.500 caracteres e passa a ser acionado por padrão com `Ctrl+Enter` no modo de narração normal) ou no modal *Prompt de Origem*:

1. Ao abrir o modal, o autor escolhe a quantidade de partes (**Auto** ou **2 a 10**, opcional) e uma orientação inicial (opcional) antes de clicar em **Decompor**. `POST /api/sessions/:id/narrative/decompose` envia páginas recentes inteiras até o teto de 20.000 caracteres (sem nunca cortar uma página ao meio — a página de fronteira entra inteira apenas se mais de 50% dela couber no orçamento restante) como prosa contínua + o esboço longo (`disableCache: true`) e retorna `{ shared_context, parts: [{ title, prompt }] }` (onde `shared_context` contém apenas fatos/condições recorrentes extraídos do esboço, sem regras de estilo).
2. O modal permite revisar/editar `shared_context`, cada sub-prompt, adicionar/remover partes ou clicar em **Re-fatiar** com o mesmo seletor `Auto / 2..10` e orientação opcional (enviando `include_recent_context: false`, sem contexto recente, para economizar tokens).
3. Ao confirmar, `narrative/next` (ou `regenerate`) recebe `composed_parts`, `composed_part_titles` e `composed_shared_context` e executa `TurnRunner.runComposed`: cada parte roda em sequência no mesmo stream SSE (`Narrando parte X de N…`), posicionando `# CONTEXTO COMPARTILHADO DESTA PÁGINA COMPOSTA` **antes** de `# PARTES JÁ NARRADAS DESTA PÁGINA COMPOSTA` para manter o prefixo idêntico e maximizar o **prompt cache ativo automaticamente no lote** (`disableCache: false` → 95% de desconto nas partes 2..N), proibindo Modo Diálogo nas partes intermediárias e gravando **1 única página** atômica (com o prompt original em `player_instruction`, o `shared_context` e cada sub-parte em `narrative_page_parts`; se qualquer parte falhar, nada é gravado).
4. **Edição posterior de páginas compostas:**
   - **Editar texto (`Editar`):** abre um modal em acordeão listando cada sub-parte com título, prévia e contagem de caracteres; salvar (`PUT /api/narrative/pages/:id/parts`) atualiza apenas as sub-partes editadas e reconstrói `generated_text` preservando as páginas posteriores.
   - **Prompt de Origem:** abre um modal com **duas abas** — **Prompt Original** (para re-gerar como página simples ou re-decompor do zero) e **Sub-prompts (N)** (para editar `shared_context` e cada sub-prompt, com detecção automática da primeira parte alterada e botão **Re-gerar daqui** por parte, disparando regeneração em cascata a partir de `start_part_index` que preserva as partes `1..(K-1)` e descarta páginas posteriores).

## HP do Narrador

A barra de HP (no topo da aba **Índice** da gaveta) mostra quanto do `token_limit` já foi consumido pelo payload real que seria enviado (regras + mundo + sinopses dos volumes + corpus ativo, **sem** o input pendente do jogador):

```
HP (%) = 100 × (limite − usados) / limite      (limitado a [0, 100], uma casa decimal)
```

`GET /api/sessions/:id/token-count` responde `{ tokens_used, token_limit, model, hp_percent, state }`:

| `state` | HP | Efeito na interface |
| --- | --- | --- |
| `green` | ≥ 50% | Indicador estável |
| `yellow` | ≥ 20% e < 50% | Aviso sutil de saturação |
| `red` | < 20% | O botão **Compactar Crônica** pulsa; também exibe alerta persistente na Doca quando o HP atinge o limite configurável `hp_alert_percent` (padrão `20%`, `0` desativa) |

- **Limitação da API:** a Developer API do Gemini **rejeita `systemInstruction` em `countTokens`**; as regras são contadas como texto somado ao conteúdo (diferença de poucos tokens).
- **Cache em memória** por hash (modelo + regras + conteúdo): reabrir uma sessão sem alterações não chama a API.
- **Sem polling, sem recálculo por tecla.** O cliente consulta só em eventos: abrir a sessão, página gerada/regenerada, edição de texto ou contexto, compactação e ramificação.
- Erros: `404` (sessão), `409 missing_api_key`, `502` (falha da API de contagem).

## Compactação (Livro de Crônicas)

Quando o HP está baixo, a compactação transforma as páginas antigas em um **volume**, sem perdê-las.

1. **Escolha da página limite (com sugestão 75/25 por peso)** ([`src/ai/compaction.ts`](../src/ai/compaction.ts)). Por padrão, o *Corpus Passado* sugerido é o maior prefixo cronológico das páginas ativas cujo peso (tamanho do texto, aproximando tokens) não passa de 75% do total (`splitForCompaction`), mas o autor pode selecionar qualquer página ativa da primeira até a penúltima (`splitAtPage`); o resto é o *Corpus Ativo*. Sempre sobra ao menos 1 página de cada lado; com menos de 2 páginas ativas a API responde `409`.
2. **Minuta.** `POST /api/sessions/:id/compact/preview` aceita opcionalmente `{ covered_page_end_index }` (ou usa o corte padrão de 75% se omitido) e envia ao modelo (texto livre, sem JSON, com timeout de inatividade estendido de 300 s em `COMPACTION_IDLE_TIMEOUT_MS` para suportar centenas de milhares de tokens de entrada) só o Corpus Passado e o mundo (como referência de grafia), sob o prompt do "Arquivista Editorial" (sinopse factual densa e concisa, guiada integralmente pelos fatos da Regra 2, sem fração nem teto de palavras fixos). Responde `{ summary_text, covered_page_start_index, covered_page_end_index, pages_to_archive, pages_to_keep, next_volume_number, model }`. **Não grava nada.**
3. **Revisão humana e refinamento opcional.** No modal, o autor escolhe até qual página compactar no `<select>`, clica em **Gerar minuta** e revisa a sinopse no campo de texto. Se desejar que a IA confira se algum fato ou detalhe relevante ficou para trás, pode clicar em **Revisar e enriquecer** (`POST /api/sessions/:id/compact/refine`), que audita o texto original contra a sinopse atual e devolve uma versão integrada, preservando edições manuais.
4. **Consolidação.** `POST /api/sessions/:id/compact/commit` recebe a sinopse editada, um `title` opcional e a faixa; valida que é exatamente um prefixo das páginas ativas e que a última página é preservada (senão `409`: gere nova minuta). Numa única transação: cria o volume em `chronicle_archives`, marca as páginas como `is_archived` e atualiza o `updated_at` da sessão (qualquer falha desfaz tudo), **sem** alterar `world_context` — as sinopses dos volumes são injetadas dinamicamente no contexto das chamadas de IA (`# CRÔNICA ANTERIOR (volumes compactados)`). Logo após o commit da transação, os trechos em cache de áudio (`page_audio_chunks`) das páginas arquivadas são liberados com `incremental_vacuum` (mantendo o MP3 final em `page_audio`).

Preview e commit exigem a trava da sessão e ausência de diálogo ativo. O HP volta a subir porque as páginas arquivadas saem do corpus e dão lugar à sinopse (bem menor) do volume. Título e sinopse podem ser editados depois via `PUT /api/archives/:id`.

### Páginas consumidas continuam legíveis

Páginas arquivadas **permanecem no banco**: saem do contexto da IA, do HP e da próxima compactação, mas o jogador pode relê-las e exportá-las. `GET /api/archives/:id/pages` devolve `{ archive, pages }` sob demanda. Elas não são editáveis nem pontos de ramificação (`409`), mas **continuam narráveis** em voz. A interface de leitura está em [Interface](interface.md#leitor-de-volume).

## Exportação em Markdown

[`src/export.ts`](../src/export.ts) gera `text/markdown` como anexo (`Content-Disposition` com `filename` ASCII e `filename*` UTF-8):

- `GET /api/sessions/:id/export?scope=all|active|archived&include_context=` — `all` (padrão) é a crônica completa, `active` só o que está no Tome, `archived` só as páginas já em volumes (`409` se não houver; o nome ganha o sufixo "no Tome" ou "volumes"). Saída: `# Título`, metadados (data e "N páginas"), as páginas separadas por `---` e, com `include_context`, as seções `## Mundo e personagens` e `## Crônica — Volumes` (com as sinopses) seguidas de `## Narrativa`.
- `GET /api/archives/:id/export?format=md|epub&include_summary=` — um volume em Markdown (`# Título — Volume N — Nome do volume`, faixa de páginas, `## Sinopse` opcional e as páginas) ou em **EPUB 3** (`format=epub`, com capa temática, tags `series`/`series_part` e páginas como capítulos, sem sinopse).

Os `player_instruction` **nunca** são exportados. Na UI, o download usa `fetch` + `Blob`.
