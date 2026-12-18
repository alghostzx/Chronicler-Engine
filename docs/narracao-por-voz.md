# Narração por voz

Cada página pode ser **lida em voz alta** por um narrador de voz grave e pausada (padrão: voz *Gacrux* do Gemini TTS, em português do Brasil). É opcional e **desligada por padrão**. Este documento cobre o uso, a reprodução contínua e o funcionamento interno.

## Como ouvir

Clique no ícone de alto-falante (**Ouvir esta página**) no rodapé de qualquer página, do Tome ou do leitor de volume (páginas já coletadas em crônicas também). A página mostra só o **status da geração** (*gerando n/m*, botão de cancelar, ou o erro com *tentar de novo*). Quando o áudio está pronto, o mesmo ícone passa a tocar/pausar a página, e o **player** aparece na **barra fixa** da tela (veja a seção seguinte). O áudio fica guardado.

Com áudio pronto, o rodapé da página ganha o menu **Opções do áudio** (três pontos): **baixar .mp3**, **gerar de novo** e **apagar** (os dois últimos com confirmação). Sem áudio pronto o menu não existe.

- **Gerar de novo:** se a voz não ficou boa, *Gerar o áudio de novo* substitui o anterior; o antigo só é descartado quando o novo fica pronto. Quando acionado sobre um texto inalterado que já tem MP3 válido (`isRegenerateExact`), ignora os trechos em cache de propósito para sintetizar uma leitura nova do zero.
- **Cache:** o MP3 (48 kbps, mono; ≈ 6 KB por segundo, ~360 KB por minuto) fica no SQLite, então ouvir de novo não gasta nada. É **descartado automaticamente** quando a página é editada, re-gerada ou removida por ramificação, e o espaço volta ao arquivo do banco.
- Páginas de **diálogo** também podem ser ouvidas. As falas soltas durante a conversa em andamento nunca são narradas.

## A barra do player

Sempre que há uma faixa carregada, uma **barra fixa** aparece entre o Tome e a Doca (no leitor de volume, no fim da tela). Ela é o único lugar com controles de mídia, então é fácil de achar mesmo com a página rolada para longe:

- **Uma página tocando fora do modo contínuo:** *Tocando a Página N de «crônica»*, o estado (*Tocando*/*Pausado*) e um botão de **fechar** (para o áudio). Não há *Interromper*, que é do modo contínuo.
- **Controles:** tocar/pausar, barra de posição com tempo e velocidade 0,75×–1,5× (lembrada no navegador). No modo contínuo, mais **página anterior** e **próxima**.
- O ícone de alto-falante da página reflete o estado: marcado enquanto aquela página toca; clicar pausa ou retoma.
- Apagar o áudio, editar a página ou sair da tela para o áudio e esconde a barra.

## Geração automática

Opcional e desligada por padrão: a opção global **Narrar automaticamente cada página nova** fica no cartão *Narração por voz* da página **Opções**; cada crônica pode **herdar** esse padrão ou forçar *ligada*/*desligada* na aba **Opções da Crônica** (seção *Narração por voz*) da gaveta de contexto. A opção é **única**: vale também para a página criada ao encerrar um diálogo (as falas soltas durante a conversa nunca são narradas).

## Configuração

Na página **Opções**: chave global **Habilitar narração por voz nativa (Gemini TTS)** (`tts_enabled` — quando desligada, oculta todos os botões de áudio das páginas, volumes e gaveta e bloqueia geração automática, preservando os áudios já salvos), voz (30 vozes pré-definidas do Gemini, com o traço de cada uma), modelo (`gemini-3.8-flash-tts` padrão ou `gemini-3.8-flash-lite-tts`, mais barato), **estilo** (ritmo e tom; padrão `voz grave, rouca e pausada de um velho narrador`; a idade e o sotaque vêm da escolha da voz, não do estilo), **Ouvir amostra**, *Restaurar padrão*, uso de armazenamento e *Apagar todos os áudios*. Os valores globais ficam em `app_settings` (`tts_enabled`, `tts_auto_default`, `tts_model`, `tts_voice`, `tts_style`).

## Reprodução contínua

O botão **Reproduzir a partir daqui** (em cada página do Tome e do leitor de volume, menos na última página da respectiva lista) — além do atalho **Ouvir volume** no cartão de sinopse de cada volume — toca em sequência, no mesmo reprodutor, da página clicada (inclusive) até a última página do Tome ou daquele volume. A lista é **fixada ao iniciar**: páginas novas criadas durante a reprodução não entram.

**Nunca é automático.** Se alguma página da faixa não tem áudio (ou a geração falhou), o app pergunta antes, listando as páginas ("Páginas 4 a 9 ainda não têm áudio") e avisando do custo em tokens (aviso em destaque acima de 10 páginas):

| Opção | O que faz |
| --- | --- |
| **Gerar e reproduzir** | Gera as faltantes em segundo plano, em ordem, e toca a página clicada assim que ficar pronta; cada página seguinte toca quando a anterior termina, esperando a geração se for preciso. Gerar é bem mais rápido que ouvir, então a geração costuma ficar à frente de quem ouve, salvo quando o limite de chamadas por minuto segura (páginas longas em sequência) |
| **Só reproduzir as que já têm** | Toca as páginas consecutivas que já têm áudio e **para na primeira sem áudio, sem pular nenhuma**. Se a própria página clicada não tem áudio, avisa que não há o que tocar |
| **Cancelar** | Não faz nada |

Se nada falta, começa direto (esperando só o que ainda estiver sendo gerado).

Enquanto roda:

- A [barra do player](#a-barra-do-player) mostra o ícone de lista com seta (que indica o modo contínuo, no lugar das palavras "Reproduzindo" e "em modo contínuo", para poupar espaço no celular) e o nome da crônica; leitores de tela ouvem o texto completo. Embaixo, a página atual (*Página N · i de M*) e o estado: tocando, pausado, aguardando a narração da Página N, gerando K páginas em segundo plano ou "para na Página X, que não tem áudio".
- Além dos controles de mídia, a barra tem **página anterior** e **próxima** (a próxima fica desabilitada na última página; *anterior* volta ao início da página se já passaram 3 s, como nas teclas de mídia).
- O botão **Interromper** só para a reprodução e esconde a barra. **As gerações já iniciadas seguem em segundo plano** (não há pergunta de cancelar).
- A cada troca de página o Tome **rola até o cartão** que está tocando. O player em si fica na barra, não nos cartões.
- As **teclas de mídia e a tela de bloqueio** ganham *próxima/anterior* (Media Session) enquanto o modo roda; *anterior* volta ao início da página se já passaram 3 s.
- Tocar **outra página** pelo botão *Ouvir* dela encerra o modo; clicar *Reproduzir a partir daqui* durante o modo reinicia a partir da nova página; sair da tela encerra em silêncio.
- Se a geração de uma página falhar, a reprodução segue até chegar nela, para e avisa o erro.
- Durante o lote de geração não aparece um aviso "ficou pronta" por página.

> [!NOTE]
> **Custo e privacidade.** O texto da página é enviado ao Google (Gemini TTS) e o áudio é cobrado como tokens de saída da sua chave (cerca de 1,5 mil tokens por minuto de áudio; veja a tabela de preços do modelo). Gerar dezenas de páginas custa de verdade, por isso a reprodução contínua sempre pergunta. Nomes inventados podem sair com pronúncia criativa: a IA lê, não conhece o seu mundo.

## Como o áudio é feito

### API do Gemini

Os modelos `gemini-3.8-flash-tts` e `gemini-3.8-flash-lite-tts` só funcionam bem pela **Interactions API** (`ai.interactions.create`, `response_format: { type: 'audio' }`, voz em `generation_config.speech_config`, estilo como anotação `speech_metadata` no texto e `cache_control: { mode: 'off' }`). Em `generateContent` o estilo escrito no texto é lido em voz alta e `systemInstruction` é rejeitado. A resposta unária é WAV 24 kHz mono 16 bits. `GeminiGateway.synthesize` ([`src/ai/gateway.ts`](../src/ai/gateway.ts)) normaliza os erros (`SynthesisError`, com `retryable` para 429/5xx/rede) em mensagens pt-BR; o *timeout* de cada síntese é de 5 min (`SYNTHESIS_TIMEOUT_MS` = 300 s). As vozes da *Voice Library* e do *Voice Design* foram experimentadas e **não** são usadas (o Voice Design criaria recursos persistentes na conta do usuário).

### Pipeline ([`src/tts/`](../src/tts))

1. `cleanForSpeech` remove Markdown e símbolos (o modelo trata o texto como transcrição literal), preservando os parágrafos (viram pausas).
2. `splitForSpeech` quebra o texto em pedaços de ≈ **1.500 caracteres** (`DEFAULT_CHUNK_CHARS`), por parágrafos/sentenças, **sempre entre parágrafos**. Cada pedaço é uma chamada independente (o modelo recomeça a prosódia a cada um). Como as páginas de diálogo são prosa com falas em travessão, sem `**Nome:**`, o corte não faz mais o modelo ler nomes ([Modo Diálogo](modo-dialogo.md#por-que-prosa-e-falas-literais)).
3. **Reaproveitamento de trechos (`page_audio_chunks`):** se a página foi editada (e não é um *Gerar de novo* do mesmo texto), o serviço confere se trechos individuais da versão anterior coincidem em `(chunk_sha256, voice, model, style)` — independente da posição `chunk_index`, reaproveitando parágrafos que mudaram de lugar. Os trechos coincidentes são lidos diretamente do SQLite (WAV 24 kHz mono) sem nova chamada à API nem consumo do limitador de taxa. Apenas os trechos inéditos ou alterados são enviados ao Gemini TTS.
4. Os pedaços novos são sintetizados **em paralelo** (`Promise.all`), cada WAV decodificado ([`pcm.ts`](../src/tts/pcm.ts)), os pedaços unidos em ordem com ≈ 250 ms de silêncio e codificados em **MP3 48 kbps mono** ([`mp3.ts`](../src/tts/mp3.ts), `@breezystack/lamejs`, cedendo o laço de eventos entre blocos): ≈ 6 KB/s, 8× menor que o WAV. Ao final, o MP3 consolidado (`page_audio`) e os trechos individuais (`page_audio_chunks`) são gravados atomicamente por `AudioRepository.save`.

### `AudioService` ([`src/tts/service.ts`](../src/tts/service.ts))

Um job por página, com progresso n/m e cancelamento (trechos reaproveitados do cache já contam no progresso inicial `done`; se algum trecho novo falhar, os demais são cancelados na hora); fila FIFO entre páginas com **uma página sintetizada por vez**; um **limitador de chamadas por minuto** (janela deslizante de 60 s mais 1 s de folga; padrão **10**, ajustável por `TTS_MAX_RPM`, o limite do tier 1 pago) conta toda chamada à API, inclusive retentativas e amostras: o excedente espera sem travar nem falhar (uma página com mais trechos que o limite sai em ondas) e a interface mostra *Aguardando o limite da API (cerca de N s)*; retentativas (2 s, 6 s, 15 s + jitter) em 429/5xx/rede, e um 429 segura todos os trechos pelo mesmo tempo; o áudio antigo só é substituído quando o novo fica pronto; e o resultado de um job é descartado se a página mudou ou sumiu enquanto ele rodava (conferido pelo hash do texto).

### Armazenamento e descarte

A tabela `page_audio` ([modelo de dados](modelo-de-dados.md)) guarda o MP3 consolidado; a tabela `page_audio_chunks` guarda os trechos brutos individuais (WAV mono 24 kHz) usados para o cache de síntese incremental. A contabilidade de espaço (`storage_usage` nas configurações e em `DELETE /api/audio`) soma os bytes de ambas as tabelas para refletir o consumo real em disco. Os blobs **nunca** vão nas listagens (o JSON traz só metadados em `page.audio`).
Ao editar manualmente o texto de uma página (`PUT /api/narrative/pages/:id`, ou ao detectar divergência de hash em `validMeta`), o MP3 consolidado antigo em `page_audio` é removido (`deleteAudio`), mas os registros em `page_audio_chunks` permanecem até a próxima narração bem-sucedida (quando são substituídos pelo novo conjunto de trechos). O descarte apenas dos trechos em cache (`page_audio_chunks`, preservando `page_audio`) ocorre na **compactação da crônica** (`deleteChunksForPages` sobre as páginas arquivadas no volume). O **descarte total** (apagando `page_audio` e `page_audio_chunks`) ocorre em: re-geração da página (`regenerate`), conclusão de um *Refazer diálogo*, *Narrar diálogo* (`narrate-dialogue`), exclusão explícita de áudio (`DELETE /api/narrative/pages/:id/audio` ou `DELETE /api/audio`) e exclusão ou truncamento em cascata da página. Páginas de volumes continuam narráveis.

### Cliente

Há **um único `<audio>`** no app ([`client/audioPlayer.ts`](../client/audioPlayer.ts)): tocar uma página pausa a outra; integra com a Media Session; a reprodução para ao sair da tela ou quando a página perde o áudio. O botão e o menu de cada página ([`client/audioUi.ts`](../client/audioUi.ts)) e a barra do player ([`client/playerBar.ts`](../client/playerBar.ts)) só refletem esse estado (`audioPlayer.currentTrack`, `subscribe`); a barra não guarda áudio nenhum. A reprodução contínua é uma máquina de estados sem DOM ([`client/continuousPlayback.ts`](../client/continuousPlayback.ts)) sobre o mesmo `<audio>`: encadeia no evento `ended` carregando a próxima faixa direto no evento; se a próxima ainda está em geração, **espera** (consulta `GET /api/sessions/:id/audio` a cada 1,5 s, só enquanto necessário) e toca quando ficar pronta. Termina por: conclusão, interrupção, *takeover* (o usuário tocou outra página), parada externa (página editada ou apagada), geração com erro, áudio ausente ao chegar, falha de reprodução ou saída da tela. A barra (`createPlayerBar`) escuta o reprodutor e, na sessão, a máquina da reprodução contínua; o texto de estado e o modal de geração vivem em [`client/continuousUi.ts`](../client/continuousUi.ts).

## Limites conhecidos

- Não foi possível *ouvir* o áudio no ambiente de desenvolvimento: a qualidade da voz é julgada pelo autor (a transcrição do MP3 confirma o texto, e um modelo descreveu a voz como masculina, grave, em português brasileiro neutro). Nomes inventados podem ser pronunciados de modo criativo.
- A reprodução contínua não foi testada em celular real (tela bloqueada, iOS). Navegadores móveis podem suspender o JavaScript com a tela apagada, e a continuidade nesse caso depende do navegador. Pode haver uma pausa curta entre páginas, enquanto o próximo MP3 carrega.
- ≈ 25 s de áudio levam 10–12 s para gerar.
- **Cotas da API.** O padrão de 10 chamadas por minuto vem de fontes secundárias sobre o tier 1 pago e não foi conferido na página oficial; confira em *Rate limits* no AI Studio e ajuste `TTS_MAX_RPM` se o seu projeto tiver outro valor. Há também um limite **diário** de chamadas (reportado em torno de 100 no tier 1) que o app não controla: ao esgotá-lo, a página mostra o erro "limite de uso da API atingido" e é preciso esperar o dia seguinte. Cada trecho de ≈ 1.500 caracteres é uma chamada.
