# Guia de uso

Do primeiro acesso à rotina de escrita. Para instalar e subir o servidor, veja [Instalação e operação](instalacao-e-operacao.md); para ouvir as páginas, [Narração por voz](narracao-por-voz.md).

## Primeiro uso

1. No menu inicial, abra **Opções** e informe a chave em *Conexão com o Gemini* (*Validar e salvar*). Enquanto não há chave, o menu avisa e o item *Opções* pulsa. A chave é testada na hora, gravada **apenas** no SQLite local e nunca devolvida ao navegador. Crie uma em [Google AI Studio](https://aistudio.google.com/apikey).
2. Ainda em *Opções*, escolha o **modelo padrão** na lista (ela é consultada na API; *Atualizar* consulta de novo). O padrão inicial é `gemini-3.8-flash`. Volte pelo ícone de seta.
3. Em **Nova Crônica**, dê um título, escolha o tema visual, o limite de tokens do contexto (padrão: 1.000.000) e, se quiser, descreva o mundo e os personagens. Para retomar uma crônica, use **Continuar**.
4. No Tome, descreva o que o seu personagem faz e envie com `↑` (**Enviar**) ou `Ctrl+Enter` (o rascunho é salvo automaticamente no servidor enquanto você digita). Para esboços muito longos com várias cenas, use o ícone de camadas (**Decompor prompt em partes**) ao lado de Enviar para fatiar, revisar e narrar em página composta. O Narrador responde em prosa, em tempo real.
5. Use o painel **Contexto** (ícone à direita no cabeçalho) para acompanhar o **HP** e compactar a crônica (no topo da aba **Índice**), ler/renomear volumes (aba **Crônica**), editar mundo e regras, e **Salvar em Markdown** no cabeçalho para exportar. Quando o HP cai abaixo do limite configurado, um alerta com atalho para compactar aparece direto na Doca.

## O Tome e as páginas

Cada instrução sua gera uma **página**: uma folha separada, numerada (`Página 1`, `Página 2`…). A numeração é absoluta e **não recomeça** depois de uma compactação (o Tome pode começar na "Página 4").

No rodapé de cada página há ícones sempre visíveis, com tooltip:

| Ícone | Ação | O que acontece |
| --- | --- | --- |
| 🔊 | Ouvir esta página | Gera (ou toca) a narração por voz |
| ⋮ | Opções do áudio | Baixar o .mp3, gerar de novo ou apagar a narração (só aparece com áudio pronto) |
| ▶ | Reproduzir a partir daqui | Reprodução contínua (ver [Narração por voz](narracao-por-voz.md#reprodução-contínua)); desabilitado na última página |
| ✎ | Editar o texto | Edita dentro do cartão. As páginas seguintes **não** são afetadas |
| 💬 | Editar o prompt e re-gerar | Refaz a página (normal ou via **Decompor**) e **descarta as posteriores** (com aviso e contagem) |
| 🔗 | Copiar permalink | Copia o link público `/share/p/<id>` da página (só aparece quando o compartilhamento está ativo na crônica) |
| ⑂ | Ramificar a partir desta página | Descarta as posteriores para você continuar dali (desabilitado na última página) |

Nas páginas de diálogo, o 💬 vira *Refazer diálogo*, e as que ainda estão como transcrição crua ganham a pena 🪶 *Narrar diálogo* (veja abaixo). A lista exata de ações e seus estados está em [Interface](interface.md#cartão-de-página).

Editar o texto de uma página apaga o áudio dela (o áudio guardado deixa de corresponder ao texto).

## Modo Diálogo

O Narrador pode abrir uma conversa direta com um ou mais NPCs. Cada NPC é uma persona isolada, que **não conhece o resto da história** (nem os segredos dos outros NPCs); o Narrador escolhe o nome de cada participante e como você será chamado na cena.

- Você conversa pela Doca, que alterna para os controles de diálogo (**✓ Encerrar**, **✕ Cancelar**, **⏭ Passar a vez** e **↑ Falar**). O botão **Passar a vez** permite que você fique em silêncio numa rodada para apenas ouvir os personagens reagirem ou conversarem entre si. Recarregar a página retoma a cena.
- No cabeçalho do cartão de diálogo, cada participante aparece como um botão **🧠 Nome** ao lado de **+ Personagem**: clique em um personagem para **ver ou alterar o "cérebro"** (`dynamic_system_prompt`) e conduzir a conversa autoralmente (ou removê-lo da roda), ou clique em **+ Personagem** para incluir mais alguém na conversa (escrevendo o cérebro manualmente ou usando **Gerar cérebro com IA**).
- Em diálogos com mais de um NPC, os turnos seguem a ordem da fila após a sua fala (e um NPC pode pular sua vez se não tiver nada relevante a acrescentar, garantindo-se sempre ao menos uma resposta por rodada).
- Quem encerra é você: **Encerrar** ou **Cancelar diálogo**. O NPC apenas *sinaliza* que quer terminar, destacando o botão.
- Ao encerrar, a conversa **vira uma página** (selo *Diálogo com …*): o Narrador escreve a prosa em volta das falas, que ficam **literais**, em discurso direto e sem rótulos de falante. Se ele alterar alguma fala, tenta de novo (até 3 vezes); no pior caso a conversa é salva como transcrição crua (`**Nome:** fala`), com um aviso.
- **Narrar diálogo** (pena) transforma uma página crua (do fallback ou de versões antigas) em prosa, **sem mexer nas páginas seguintes**, porque as falas, e portanto a história, não mudam.
- **Refazer diálogo** abre uma nova conversa com o mesmo NPC **sem apagar nada**: a página antiga (e as seguintes) só são substituídas quando você encerra o novo diálogo. *Descartar* mantém tudo como estava.
- Compactar fica indisponível durante um diálogo.

Os detalhes (sigilo, verificação de fidelidade, por que prosa e não transcrição) estão em [Modo Diálogo](modo-dialogo.md).

## HP, compactação e volumes

A barra de **HP** (no topo da aba **Índice** da gaveta) mostra quanto do limite de tokens do contexto ainda está livre (verde, amarelo, vermelho). Quando fica baixa, o botão **Compactar Crônica** pulsa e um alerta com atalho aparece na Doca:

1. Você escolhe **até qual página** compactar (a caixa de seleção já vem posicionada na sugestão de ~75% do peso do texto, sempre preservando ao menos a última página), pode informar um **título opcional** para o volume e clica em **Gerar minuta**.
2. Você **revisa e edita** a minuta da sinopse. Se desejar que a IA audite se algum detalhe ficou para trás, clique em **Revisar e enriquecer** (pode repetir para novas passadas de auditoria).
3. Ao terminar a revisão, clique em **Consolidar Volume N**.
4. As páginas consumidas viram um **volume**: saem do contexto da IA (e do HP), e a sinopse passa a ser injetada dinamicamente nas chamadas do Narrador (sem poluir o texto de **Mundo**).

As páginas dos volumes **continuam legíveis**: o painel *Contexto → Crônica* lista cada volume com seus botões de ação (**Ler as N páginas**, **Exportar EPUB/Markdown** e **Editar** título/sinopse) no topo, acima da sinopse. Elas não podem ser editadas nem usadas como ponto de ramificação, mas podem ser narradas por voz e exportadas. Mais em [Narrador](narrador.md).

## Contexto e opções da crônica

No painel **Contexto** (gaveta à direita), a barra de abas traz ícones com dicas (tooltips) nesta ordem:

- **Índice** (🗎): barra de **HP** + botão **Compactar Crônica** no topo e lista de todas as páginas do Tomo atual (`Página N`, com selo *Diálogo com {NPC}* nas páginas de diálogo) para pular direto ao topo da página desejada; inclui o switch *Mostrar páginas arquivadas em crônicas* para listar também as páginas já resumidas em volumes e abri-las diretamente na posição correspondente do leitor de volume;
- **Crônica** (🕮): os volumes compactados (`Volume N — Título`), com acesso rápido para ler, exportar (EPUB/Markdown) ou editar título e sinopse;
- **Mundo** (🌍︎): o texto de mundo e personagens que o Narrador recebe como contexto fixo;
- **Regras** (⚖): as instruções de sistema do Narrador, com o botão *Restaurar padrão*;
- **Opções da Crônica** (⚙): modelo Gemini e limite de tokens da sessão, narração automática por voz e ativação de compartilhamento por permalink.

## Temas e modo claro/escuro

São **5 temas** (Medieval, Aventura, Cyberpunk, Pós-apocalíptico, Contemporâneo), cada um em variação clara e escura: 10 combinações, todas verificadas em um navegador headless. O tema é escolhido por crônica (ícone de paleta no cabeçalho); o modo (*Automático*, *Claro*, *Escuro*) é uma preferência do navegador e, por padrão, segue o sistema. Exemplos em [Capturas de tela](capturas-de-tela.md).

## Exportar em Markdown

O ícone **Salvar em Markdown** do cabeçalho exporta a crônica em `.md`, com as páginas separadas por `---`:

- **Escopo:** crônica completa, só o que está no Tome ou só as páginas já em volumes;
- **Contexto:** opção de incluir o mundo e as sinopses;
- **Volume avulso:** cada volume também pode ser salvo sozinho, com ou sem a sinopse.

Seus prompts (as instruções que você deu ao Narrador) **nunca** vão no arquivo. As rotas estão em [API](api.md).

## No celular

A interface cabe exatamente na tela (cabeçalho no topo, campo de digitação embaixo e só a área das páginas rola) e pode ser instalada como PWA. Veja [Celular e PWA](celular-pwa.md).
