# Modo Diálogo

O Modo Diálogo é uma sub-rotina transitória: o Narrador abre uma conversa com um ou mais NPCs, jogador e personagens trocam falas numa sessão isolada, e ao encerrar **a conversa vira uma página** do Tome. Cada NPC é uma persona que não conhece o resto da história nem o cérebro secreto dos demais presentes.

## Ativação

Não existe botão para "entrar em modo diálogo". O gatilho vem **só do Narrador**, no `dialogue_trigger` do turno regular (por pedido do jogador, como *"assim que encontro Elena, iniciamos um diálogo direto"*, ou por decisão do próprio Narrador).

- O Narrador **não** redige o briefing dos personagens: ele apenas sinaliza `activate: true`, `player_name` (como o jogador será chamado na cena; sem nome, **"Protagonista"**) e `npc_names` (a lista dos personagens que participarão da conversa, em ordem de turno).
- A página narrativa é gravada e exibida imediatamente no Tome, e o diálogo nasce em estado de **preparação (Direção Autoral)**: os participantes são registrados com o cérebro ainda vazio (`dynamic_system_prompt = ''`), sem gastar tokens gerando cérebros antes da revisão do autor.
- No fim do Tome, o cartão **Preparar Modo Diálogo — Direção Autoral** permite ao autor:
  - Escrever opcionalmente uma **Direção Autoral** para cada personagem (ex.: *"Você irá oferecer um pouco do seu suco para Sicrano no meio da conversa"*);
  - Ajustar os nomes, adicionar novos personagens (`+ Personagem`) ou remover participantes antes mesmo de gerar os cérebros;
  - Clicar em **Cancelar diálogo** caso não queira conversar naquela cena (descartando o diálogo sem gastar nenhum token);
  - Clicar em **Gerar cérebros e iniciar diálogo** (`POST /api/dialogue/:id/prepare-brains`), que faz **uma chamada separada por personagem** via `buildNpcBrainRequest` ([`src/ai/dialogue.ts`](../src/ai/dialogue.ts)), passando o contexto do mundo, as sinopses dos volumes compactados, toda a história ativa (incluindo a página recém-escrita) e a direção autoral de cada NPC (incorporada com prioridade máxima no Pilar 3), liberando em seguida o chat da conversa.
- **No máximo um diálogo ativo por sessão** (índice único parcial no banco). Enquanto houver um, `narrative/next`, `regenerate`, ramificar e compactar respondem `409`.
- Ao recarregar a página, o cliente retoma a cena por `GET /api/sessions/:id/dialogue/active`; `GET /api/sessions/:id` também traz `active_dialogue` com a lista ordenada `participants`.

## O NPC e o sigilo

O `dynamic_system_prompt`, gerado por `buildNpcBrainRequest` para cada personagem (ou ajustado/regenerado sob demanda pelo autor), é redigido de forma objetiva e enxuta (2 a 3 frases diretas por pilar, para não induzir monólogos prolixos) em **6 pilares**:

1. **Identidade e Voz:** tiques verbais, vocabulário, cadência, como reage sob pressão.
2. **Postura e Emoção Atual:** o que está sentindo fisicamente e emocionalmente neste instante da cena.
3. **Intenção ou Interesse na Cena:** o que o personagem tem em mente ou gostaria de tratar agora (se houver; pode ser apenas conversar ou observar), sem rigidez obsessiva.
4. **Segredos e Linhas Vermelhas:** o que ele jamais admitirá ou o que esconde a qualquer custo.
5. **Conhecimento e Opinião sobre os Presentes:** o que efetivamente sabe (ou acredita) e o que pensa do protagonista e dos outros personagens na roda (omitindo tudo o que o personagem desconhece, sem nunca listar fatos da trama aos quais ele não teve acesso).
6. **Conhecimento e Opinião sobre assuntos recentes do local/ambiente:** o que sabe e pensa sobre os últimos acontecimentos relevantes a ele, ou sobre o que ocorreu recentemente no local.

- **Isolamento entre modelos:** o `dynamic_system_prompt` de cada NPC **nunca** é enviado ao Narrador depois do gatilho e **nunca** é incluído no `systemInstruction` dos outros NPCs da roda.
- **Direção autoral pelo jogador:** na interface, cada NPC aparece como um chip `🧠 Nome` no cabeçalho do cartão de diálogo (ao lado de `+ Personagem`). O autor pode abrir o cérebro de qualquer NPC para ver/editar seu nome e `dynamic_system_prompt` em tempo real (`PUT /api/dialogue/:id/participants/:participantId`), adicionar novos personagens à conversa (`POST /api/dialogue/:id/participants`), remover um personagem quando houver mais de um (`DELETE /api/dialogue/:id/participants/:participantId`), pedir que a IA **edite o cérebro atual** preservando sua base com base na conversa até agora e na nova direção autoral (**Editar cérebro com IA**, `POST /api/dialogue/:id/participants/edit-brain`) ou pedir que a IA **gere um cérebro novo do zero** (**Gerar cérebro com IA**, `POST /api/dialogue/:id/participants/generate-brain`).

`POST /api/dialogue/:id/message` `{ message?, pass_turn?, retry_pending? }` → SSE (`Accept: text/event-stream`) ou JSON `{ player_message, npc_message, npc_messages, npc_wants_to_end }`:

- O jogador pode enviar uma fala (`message`), intercalar ações físicas entre chaves `{ação}` (ex.: `Pegue isto {entrega o mapa sobre a mesa} e diga o que acha` ou um turno silencioso contendo apenas `{desembainha a espada e recua um passo}`), clicar em **Passar a vez** (`pass_turn: true`) para ficar em silêncio naquela rodada e ouvir os NPCs reagirem ou conversarem entre si, ou clicar em **Tentar novamente** (`retry_pending: true`) quando um NPC anterior da rodada tiver falhado.
- **Persistência e exibição turno a turno (SSE):** quando chamada com `Accept: text/event-stream` (padrão da UI), a rota grava a fala/ação do jogador imediatamente ao iniciar a rodada e já emite `player_turn { message }`, fazendo o turno do jogador aparecer na página de diálogo na mesma hora. Em seguida, antes de cada NPC começar a pensar, emite `status { npc_name, participant_id, index, total }` e, assim que o NPC encerra seu turno, grava a fala/ação dele no banco e emite `npc_turn { message, npc_wants_to_end }`, exibindo-a imediatamente na tela enquanto o próximo NPC da fila inicia sua resposta. Ao final da fila, emite `done { npc_wants_to_end, pending_participant_id, pending_npc_name }`.
- **Ponto de parada e botão *Tentar novamente*:** se a chamada de um NPC falhar (ex.: o jogador falou, o 1º NPC respondeu e já apareceu na tela, mas o 2º NPC sofreu erro ou timeout da API), tudo o que já foi exibido permanece salvo em `dialogue_messages`, e `dialogue_sessions.pending_participant_id` (junto com `pending_pass_turn`) guarda o ID do participante que falhou. A rota emite `error { message, pending_participant_id, pending_npc_name }` e a interface exibe um aviso no cartão do diálogo com o botão **Tentar novamente ({Nome do NPC})**, que envia `{ retry_pending: true }` para retomar a rodada exatamente a partir daquele NPC (inclusive após recarregar a página). Se o autor preferir enviar uma nova fala ou clicar em *Passar a vez*, a pendência anterior é substituída pela nova rodada.
- O backend percorre os NPCs de `dialogue_participants` em ordem (`order_index`). Cada NPC recebe apenas seu próprio `dynamic_system_prompt` mais as regras fixas de interpretação como `systemInstruction`, e **somente** as falas e `{ações}` da cena (incluindo o que os NPCs anteriores da mesma rodada acabaram de dizer ou fazer) como histórico. Nem o corpus nem as meta-instruções do Narrador entram.
- A resposta de cada NPC é JSON estruturado `{ pass_turn?, reply, end_conversation }`. Em `reply`, o NPC escreve suas falas em primeira pessoa e pode opcionalmente intercalar ações físicas e gestos entre chaves `{...}` em terceira pessoa no presente (ou responder apenas com `{ação}` se agir em silêncio), descrevendo sempre a sua própria ação/iniciativa sem decretar a reação do alvo. Na UI, cada trecho de fala e cada `{ação}` são exibidos em linhas separadas (`Nome: fala` e linha narrativa em itálico `Nome <ação>`). Quando há 2 ou mais NPCs na roda, um personagem pode devolver `pass_turn: true` para pular seu turno se a fala ou `{ação}` anterior foi dirigida especificamente entre outros dois personagens — mas o último NPC da fila é obrigado a responder caso todos os anteriores tenham pulado, garantindo ao menos uma resposta por rodada.
- **Cores por personagem e destaque do jogador na UI:** no cartão do bate-papo ativo, cada participante recebe sequencialmente uma cor própria da paleta do tema ativo (`--speaker-1` exclusiva do jogador; `--speaker-2` a `--speaker-6` para os NPCs, ciclando apenas entre as 5 cores de NPC se houver mais de 5), sem persistência no banco. A cor aparece no `Nome:` antes da fala, na barrinha lateral das linhas de `{ação}` do personagem e como ponto indicador nos chips `🧠 Nome` do cabeçalho. O texto das falas do jogador usa a mesma formatação normal (`text-ink`) dos NPCs, distinguindo-se por um bloco de turno com fundo levemente destacado (`--dialogue-player-bg`).
- `end_conversation` vira `npc_wants_to_end`, que a UI usa **apenas para destacar o botão** *Encerrar diálogo*: a decisão de encerrar é sempre do autor.
- Uma rodada por vez por diálogo (`409` caso contrário).

## Encerrar: a conversa vira uma página narrada

`POST /api/dialogue/:id/conclude` (SSE) é **o único ponto em que um diálogo altera `narrative_pages`**.

1. O backend monta a transcrição literal, um parágrafo por turno: `**Rótulo do jogador:** fala e/ou {ação}` / `**Nome do NPC:** fala e/ou {ação}`.
2. Pede ao Narrador ([`src/ai/dialogueProse.ts`](../src/ai/dialogueProse.ts)) uma **página em prosa** que preserva **todas as falas** (tudo o que está fora de `{...}`), palavra por palavra, em discurso direto com travessão (uma fala pode ser partida por uma marcação), e transforma todas as **ações `{...}`** em prosa narrativa literária, acrescentando o preenchimento narrativo necessário (gestos, olhares, ambiente, tom de voz). Em diálogos **1-para-1**, instrui o Narrador a manter a ordem cronológica exata; em diálogos **multi-NPC** (≥ 3 participantes distintos), autoriza o Narrador a **agrupar ou intercalar conversas paralelas** para uma leitura mais fluida, mantendo a ordem causal interna de cada troca e movendo cada `{ação}` junto com o momento/fala a que pertence. **Sem rótulos `Nome:` nem chaves `{}`**, sem avançar a história, sem falas novas. O contexto é o mesmo pipeline do [Narrador](narrador.md#pipeline-do-payload): regras como `systemInstruction`, mundo e corpus **anterior** à página. A resposta reutiliza o JSON do Narrador (a regra 4 exige JSON); um `dialogue_trigger` eventual é ignorado.
3. Uma **verificação de fidelidade** (`checkDialogueFidelity`) extrai apenas os segmentos de fala (`extractSpeechSegments`, fora de `{...}`) e confere que cada fala aparece integralmente em qualquer posição da prosa com as mesmas palavras (ignora caixa, acentos e pontuação; aceita até 3 interrupções de até 45 palavras por fala para marcações narrativas), casando falas mais longas primeiro e consumindo ocorrências usadas para evitar reutilização entre falas idênticas ou curtas. Em caso de reprovação, o aviso de retentativa cita os trechos exatos das falas omitidas ou alteradas. É uma **heurística de palavras por fala**: não confere pontuação e pode não perceber palavras *acrescentadas* dentro de uma fala.
4. Se reprovar, o Narrador tenta de novo (nova tentativa com um aviso das palavras que sumiram; JSON inválido também gasta uma tentativa; a UI recebe `retry` e limpa o texto do fantasma): até `MAX_NARRATION_ATTEMPTS = 3`.
5. Esgotadas as tentativas, grava-se a **transcrição crua** como *fallback* (`raw_dialogue = 1`, `model_identifier = null`, `narration: 'fallback'`) e a UI avisa. **Não existe "encerrar sem narrar"**.
6. Só depois de gravar a página, as `dialogue_messages` são apagadas (a página é a fonte da verdade) e o vínculo fica em `dialogue_sessions.page_id`, o que preserva a persona para *Refazer*.

Falha de API não grava nada: o diálogo continua ativo. Concluir sem nenhuma fala trocada retorna `409` sugerindo cancelar. `POST /api/dialogue/:id/cancel` descarta o diálogo e suas mensagens sem narrar (para um gatilho indesejado não "prender" a sessão).

### Por que prosa e falas literais

A versão anterior gravava a transcrição crua (`**Nome:** fala`) como página. O modelo de voz **lia os nomes dos falantes** e, como o texto é enviado em pedaços, as vozes que ele cria sozinho para cada personagem eram reiniciadas a cada pedaço. A página em prosa, com falas em travessão e sem rótulos, resolve os dois problemas, e o pedaço de texto da voz pôde voltar a **1.500 caracteres**, com cortes entre parágrafos ([Narração por voz](narracao-por-voz.md#como-o-áudio-é-feito)). A história do desenho: o original mandava o Narrador "costurar" a conversa livremente; depois a transcrição crua virou a página; a versão atual é o meio-termo, com **a conversa executada como página, escrita em prosa, com falas literais**.

## Narrar diálogo (reprocessar)

`POST /api/narrative/pages/:id/narrate-dialogue` (SSE, mesmos eventos) transforma uma página de diálogo **crua** em prosa. Vale para as que caíram no *fallback* e para as de versões anteriores ao schema v5.

- Só para páginas `kind = 'dialogue'` com `raw_dialogue = 1` (`404`/`409` nos demais casos, inclusive com diálogo ativo ou página sem falas).
- O contexto são as páginas **anteriores**; o texto atual da página é a fonte das falas (mesmo se foi editado).
- Só o texto da página é trocado (`raw_dialogue = 0`, transcrição crua em `player_instruction`) e o áudio antigo é apagado. **As páginas seguintes não são tocadas**: as falas, e portanto a história, permanecem.
- Até 3 tentativas; se falhar, a página fica como estava (`error`).
- Na UI, o ícone *Narrar diálogo* (pena) só aparece em páginas cruas e some depois de reprocessadas.

## Refazer diálogo (não destrutivo)

`POST /api/narrative/pages/:id/redo-dialogue` (`201 { dialogue, messages: [] }`) abre um novo diálogo ativo **com a mesma persona** e `redo_page_id`. Nada muda até **encerrar** o novo:

- Encerrar substitui a página, descarta as seguintes e o áudio da antiga, **só depois** que a página nova é gravada (narrada ou, no pior caso, crua). Se a chamada ao Gemini falhar, o diálogo novo segue ativo.
- **Descartar** mantém tudo como estava.
- Se houver páginas seguintes, exige `confirm_truncate` (`409 truncation_required` com `pages_to_discard`).
- Na UI, a página alvo ganha o selo "Será substituída ao encerrar o novo diálogo" e as seguintes ficam esmaecidas; durante a narração o fantasma ocupa o lugar dela.

## A página de diálogo

- `kind = 'dialogue'`, com `npc_name`; o cartão mostra o selo **Diálogo com {NPC}** e, nas cruas, os rótulos de fala em destaque.
- É **editável como qualquer outra página sem descartar as seguintes**. Na ação "editar prompt e re-gerar" entra *Refazer diálogo* (`regenerate` responde `409`).
- *Ouvir* manual vale para páginas de diálogo; as falas soltas durante a conversa nunca são narradas. A geração **automática** de áudio dessas páginas segue a mesma opção das demais páginas ([Narração por voz](narracao-por-voz.md#geração-automática)).
