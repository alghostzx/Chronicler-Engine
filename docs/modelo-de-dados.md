# Modelo de dados e migrações

O SQLite roda localmente (por padrão em `./data/chronicler.db`; `/data/chronicler.db` no contêiner) com o driver síncrono `better-sqlite3`. A fonte da verdade do schema é [`src/db/schema.ts`](../src/db/schema.ts) (`SCHEMA_VERSION = 14`); este documento explica o que cada parte significa. Todos os IDs usam **UUIDv7** (RFC 9562).

## Tabelas

```mermaid
erDiagram
  sessions ||--o{ narrative_pages : tem
  sessions ||--o{ chronicle_archives : tem
  sessions ||--o{ dialogue_sessions : tem
  sessions ||--o{ share_covers : tem
  sessions ||--o{ session_pending_work : tem
  narrative_pages ||--o{ narrative_page_parts : tem
  narrative_pages ||--o| page_audio : "tem (BLOB MP3)"
  narrative_pages ||--o{ page_audio_chunks : "tem (BLOBs WAV)"
  dialogue_sessions ||--o{ dialogue_participants : tem
  dialogue_sessions ||--o{ dialogue_messages : tem
  narrative_pages |o--o| dialogue_sessions : "page_id / redo_page_id"
```

Todas as tabelas filhas usam `ON DELETE CASCADE`: excluir uma sessão apaga páginas, volumes, diálogos e áudios.

| Tabela | Papel |
| --- | --- |
| `app_settings` | Configurações globais em chave/valor: chave da API, modelo padrão, padrões de voz (`tts_*`), `narrator_cache` e `hp_alert_percent` |
| `sessions` | Uma crônica: `title`, `system_rules`, `world_context`, `active_theme` (`medieval`, `aventura`, `cyberpunk`, `pos-apocaliptico`, `contemporaneo`), `token_limit` (1.000.000), `model` (`NULL` = padrão global), `tts_auto` (`NULL` = herda o padrão global; vale para páginas de prosa e de diálogo), `share_enabled` (`0`/`1`, irreversível depois de ligado), `draft_prompt` (rascunho salvo automaticamente do prompt de página nova na Doca) e `draft_updated_at` (timestamp em ms da última edição do rascunho) |
| `narrative_pages` | As páginas do Tome (abaixo) |
| `narrative_page_parts` | Sub-partes persistidas de páginas compostas (`part_index`, `title`, `prompt`, `generated_text`), permitindo edição direta por parte e regeneração em cascata |
| `chronicle_archives` | Um volume por compactação: `volume_number`, `title` (título opcional do volume), `summary_text` (a sinopse revisada, injetada dinamicamente no contexto da IA) e a faixa `covered_page_start_index`…`covered_page_end_index`. `UNIQUE (session_id, volume_number)` |
| `dialogue_sessions` | Diálogos com NPC(s): `npc_name` (resumo formatado dos nomes dos participantes), `player_name`, `dynamic_system_prompt`, `status` (`active`/`concluded`), `page_id` (a página em que virou), `redo_page_id` (página que um *Refazer* vai substituir), `pending_participant_id` e `pending_pass_turn` (ponto de retomada caso o turno de um NPC falhe no meio da rodada) |
| `dialogue_participants` | NPCs participantes de cada diálogo em ordem de turno (`order_index`), com `npc_name` e `dynamic_system_prompt` individual (editável pelo autor durante o diálogo e preservado para *Refazer*) |
| `dialogue_messages` | Falas da conversa em andamento (`sender` `player`/`npc`, `speaker_name` para identificar qual NPC falou). **Apagadas ao encerrar**: a página é a fonte da verdade |
| `page_audio` | O MP3 de cada página narrada (BLOB), em tabela separada para que listar páginas nunca carregue áudio |
| `page_audio_chunks` | Cache dos trechos individuais sintetizados (WAV) de cada página, permitindo síntese incremental após edições pontuais de texto |
| `share_covers` | Cache das capas PNG (`800×1200`, BLOB) geradas para permalinks de páginas e EPUBs de volumes, invalidadas automaticamente via `fingerprint` quando o tema ou o título muda |
| `session_pending_work` | Trabalhos de IA pendentes por sessão `(session_id, kind)` com `kind` em `composed`, `decompose`, `compaction` ou `npc_brain`, preservando checkpoints incrementais de páginas compostas e rascunhos de modais contra fechamento de aba, F5 e reinício do contêiner |

### `narrative_pages`

| Coluna | Significado |
| --- | --- |
| `order_index` | Número da página (`Página N`). Absoluto: começa em 1 e **nunca é reaproveitado**, nem depois de compactar. `UNIQUE (session_id, order_index)` |
| `player_instruction` | O prompt que originou a página (auditoria e re-geração). Nunca vai ao corpus da IA nem à exportação. Em páginas de diálogo guarda a transcrição crua |
| `generated_text` | A prosa (original ou editada) |
| `model_identifier` | Modelo que gerou (`NULL` no *fallback* cru do diálogo) |
| `is_archived` | `1` depois de consumida por um volume: sai do contexto da IA, do HP e da próxima compactação, mas continua legível e exportável |
| `kind`, `npc_name` | `narrative` ou `dialogue`; nome do NPC nas páginas de diálogo |
| `raw_dialogue` | `1` = página de diálogo que ainda guarda a transcrição crua (antigas ou *fallback*); só essas ganham *Narrar diálogo* |
| `shared_context` | Contexto compartilhado de uma página composta (vazio em páginas normais e anteriores à v13) |

### `page_audio`

`page_id` (PK), `text_sha256` (hash do texto de quando o áudio foi gerado), `voice`, `model`, `style`, `mime`, `duration_ms`, `bytes`, `audio`. A leitura **confere o hash**: o áudio de um texto que já mudou é tratado como inexistente.

### `page_audio_chunks`

`(page_id, chunk_index)` (PK), `chunk_sha256` (hash do texto do trecho), `voice`, `model`, `style`, `duration_ms`, `audio` (WAV mono), `created_at`.
Índice `idx_audio_chunks_lookup` em `(page_id, chunk_sha256, voice, model, style)`.
Quando uma página tem o texto editado, os trechos individuais são preservados; a próxima narração compara os hashes do novo particionamento e só requisita à API do Gemini os trechos que realmente mudaram ou foram adicionados. Exclusão explícita de áudio ou exclusão em cascata da página remove os registros.

### Índices e invariantes impostos pelo banco

- `idx_pages_order` em `(session_id, order_index)`; `idx_dialogue_msgs` em `(dialogue_session_id, created_at)`.
- `idx_one_active_dialogue`: índice único parcial que impõe **no máximo um diálogo `active` por sessão**.
- `idx_dialogue_page`: índice único parcial em `page_id` (uma página de diálogo pertence a um só diálogo).
- `idx_audio_chunks_lookup`: busca rápida de trechos por página, hash e parâmetros de voz.

## `auto_vacuum` e o tamanho do arquivo

Áudios são grandes (≈ 360 KB por minuto). Para o arquivo do banco realmente **encolher** quando um áudio é descartado, o banco novo é criado com `auto_vacuum = INCREMENTAL` (definido em `openDatabase` antes do pragma WAL, só quando `user_version = 0`) e o `AudioRepository.reclaim()` roda `incremental_vacuum` fora de transações. Bancos criados antes dessa versão não têm essa propriedade.

## Migrações

O controle de versão usa `PRAGMA user_version`. Política do projeto (alpha): **bancos existentes são migrados**; só se quebra o banco (exigindo apagar `./data`) quando migrar for muito trabalhoso ou inflaria o programa com migrações demais. Quando isso acontecer, o README e a mensagem de erro dizem.

O *runner* vive em [`src/db/connection.ts`](../src/db/connection.ts) e a lista ordenada `MIGRATIONS` vive em [`src/db/migrations.ts`](../src/db/migrations.ts):

- Cada passo de migração roda numa **transação própria** (`db.transaction`), junto com a troca do `user_version`; se um passo falhar, aquele passo é revertido (em uma cadeia ex.: v3 → v7 que falhe na v7, o banco para na v6 e a cópia `.v3.bak` preserva o estado inicial).
- Antes de migrar um banco em arquivo, `openDatabase` faz `wal_checkpoint(TRUNCATE)` e copia o arquivo para `<banco>.v<versão-antiga>.bak`.
- `MIN_MIGRATABLE_VERSION = 3`: bancos v1/v2 (de antes de `page_audio` e de `auto_vacuum`) e bancos de versão **mais nova** que a do programa são recusados na abertura, com mensagem explicando.
- `SCHEMA_SQL` ([`src/db/schema.ts`](../src/db/schema.ts)) descreve o schema de um banco **novo**; a ordem das colunas acrescentadas é a mesma dos `ALTER TABLE` das migrações, e [`test/migrations.test.ts`](../test/migrations.test.ts) confere que os dois caminhos geram o mesmo schema.

### Histórico de versões

| Versão | O que mudou | Migração |
| --- | --- | --- |
| 1 | Schema original (tabela `narrative_blocks`) | — |
| 2 | "Blocos" viraram "páginas" (`narrative_pages`, `covered_page_*`, rotas e JSON `pages`) | Recusada (apague `./data`) |
| 3 | Narração por voz: `page_audio`, `sessions.tts_auto`, `auto_vacuum` | Recusada se a origem for < 3 |
| 4 | Diálogo como página: `kind`, `npc_name`, `dialogue_sessions.player_name/page_id/redo_page_id`, `sessions.tts_auto_dialogue` (removida na v6) | v3 → v4: `ALTER TABLE`s; apaga diálogos já concluídos (não há página para ligá-los) |
| 5 | Diálogo narrado: `narrative_pages.raw_dialogue` | v4 → v5: marca como cruas (`1`) todas as páginas `kind = 'dialogue'` já existentes |
| 6 | Narração automática única: **remove** `sessions.tts_auto_dialogue` | v5 → v6: `DROP COLUMN` e apaga a configuração global `tts_auto_dialogue_default`; `tts_auto` e o padrão global passam a valer também para os diálogos |
| 7 | Cache de trechos de áudio por página: tabela `page_audio_chunks` | v6 → v7: `CREATE TABLE` e `CREATE INDEX`; preserva o áudio existente em `page_audio` e viabiliza síntese incremental em edições pontuais |
| 8 | Diálogo multi-NPC: tabela `dialogue_participants` e coluna `speaker_name` em `dialogue_messages` | v7 → v8: cria `dialogue_participants` (copiando o NPC de cada `dialogue_sessions` existente como participante `order_index = 1`) e preenche `speaker_name` nas mensagens `sender = 'npc'` |
| 9 | Retomada de turno de NPC pendente no Modo Diálogo: `pending_participant_id` e `pending_pass_turn` em `dialogue_sessions` | v8 → v9: `ALTER TABLE dialogue_sessions ADD COLUMN` para guardar o NPC cujo turno falhou e permitir *Tentar novamente* mesmo após recarregar a página |
| 10 | UUIDv7 em todo o banco, compartilhamento por crônica (`sessions.share_enabled`) e cache de capas (`share_covers`) | v9 → v10: cria `share_enabled` e `share_covers`, converte retroativamente todos os UUIDv4 existentes em todas as tabelas para UUIDv7 preservando `created_at` e valida integridade com `PRAGMA foreign_key_check` |
| 11 | Autosave do rascunho de prompt de página nova (`sessions.draft_prompt`) | v10 → v11: `ALTER TABLE sessions ADD COLUMN draft_prompt TEXT NOT NULL DEFAULT ''` |
| 12 | Título opcional dos volumes (`chronicle_archives.title`) | v11 → v12: `ALTER TABLE chronicle_archives ADD COLUMN title TEXT NOT NULL DEFAULT ''` (sem alterar `world_context` existente) |
| 13 | Sub-partes persistidas de páginas compostas (`narrative_pages.shared_context` + tabela `narrative_page_parts`) | v12 → v13: `ALTER TABLE narrative_pages ADD COLUMN shared_context TEXT NOT NULL DEFAULT ''` e cria `narrative_page_parts` + índice `idx_narrative_page_parts_page` (páginas existentes seguem como simples) |

### Como criar uma migração

1. **Schema e tipos:** aumente `SCHEMA_VERSION` em [`src/db/schema.ts`](../src/db/schema.ts), atualize o comentário do cabeçalho e o `SCHEMA_SQL` (respeitando a ordem exata das colunas de um `ALTER TABLE`), e ajuste [`src/db/types.ts`](../src/db/types.ts) (e os repositórios afetados em `src/db/repositories/`).
2. **Passo de migração:** acrescente `{ version, description, up }` ao array `MIGRATIONS` em [`src/db/migrations.ts`](../src/db/migrations.ts).
3. **Testes ([`test/migrations.test.ts`](../test/migrations.test.ts)):**
   - Se adicionou ou removeu uma tabela, atualize o array fixo de nomes de tabelas no teste `migrar o v3 produz o mesmo schema de um banco novo` (senão as colunas da nova tabela não serão comparadas).
   - Adicione um teste específico `v(N-1) → vN` montando um banco na versão anterior a partir da fixture [`test/fixtures/schemaV3.ts`](../test/fixtures/schemaV3.ts) seguida de `MIGRATIONS[0..k].up(raw)`, abrindo com `openDatabase` e verificando a transformação de dados e a criação do `.v(N-1).bak`.
4. **Documentação:** atualize a tabela de histórico acima, o número do schema em [`TASKS.md`](../TASKS.md) e o aviso de [Instalação e operação](instalacao-e-operacao.md#atualizar-e-migrar-o-banco) se algo mudar para o usuário.
5. **Verificação:** rode `npm run typecheck:all` e `npm test`.
