# Compartilhamento, Permalinks, EPUB e ElevenReader

O Chronicler Engine permite compartilhar páginas individuais por **permalink público** (com capa de livro gerada no tema da crônica) e exportar volumes consolidados em **EPUB 3** com capítulos — pensado especialmente para quem prefere ouvir suas aventuras em leitores externos como o **ElevenReader** (ElevenLabs) em vez da narração nativa via API do Gemini.

---

## Permalinks por página (`/share/p/:id`)

### Como ativar (por crônica, irreversível)

Por segurança, toda crônica nasce com o compartilhamento **desligado** (`sessions.share_enabled = 0`): qualquer acesso a `/share/p/<id>` ou `/share/cover/p/<id>.png` devolve `404` sem revelar se o ID existe.

1. Abra a crônica e clique no ícone **Contexto da sessão** (gaveta lateral).
2. Entre na aba **Opções da Crônica** (ícone de engrenagem) e role até **Compartilhamento (Permalinks)**.
3. Clique em **Ativar compartilhamento** e confirme no modal (`POST /api/sessions/:id/share/enable`).
4. Depois de ativado, **não existe opção para desligar** nesta crônica — isso garante que links já compartilhados ou importados em outros apps nunca quebrem.
5. Assim que ativado, o ícone **Copiar permalink da página** (elo de corrente) aparece no rodapé de todas as páginas da crônica, tanto no Tome quanto no Leitor de Volume.

### O que o permalink entrega

- **URL permanente (UUIDv7):** `https://<seu-domínio>/share/p/<id-da-pagina>`. O link **continua funcionando mesmo depois que a página é compactada em um volume** (`is_archived = true`).
- **HTML semântico limpo:** renderizado no servidor (sem JavaScript, menus ou rodapés), contendo apenas `<main><article><h1>…</h1><p>…</p></article></main>` para que algoritmos de extração de texto (como o *Smart Import* / *Readability* do ElevenReader) leiam exatamente a prosa, sem ruído.
- **Privacidade dos dados:** expõe apenas o título da crônica, o número da página, eventual selo de diálogo e o texto narrado (`generated_text`). **Nunca** expõe instruções do jogador (`player_instruction`), contexto do mundo, regras nem cérebros de NPCs.
- **Anti-indexação:** toda resposta sob `/share/` inclui o cabeçalho HTTP `X-Robots-Tag: noindex, nofollow` e `<meta name="robots" content="noindex, nofollow">`. Não existe nenhuma rota de listagem sob `/share/`.
- **Metadados de capa e artigo:** inclui tags Open Graph (`og:title`, `og:description`, `og:type="article"`, `og:image` com URL absoluta derivada de `X-Forwarded-Proto` / `X-Forwarded-Host`), Twitter Card (`summary_large_image`) e JSON-LD (`Article`).

---

## Capas temáticas em PNG (`/share/cover/p/:id.png`)

Cada página compartilhada (e cada volume exportado em EPUB) ganha automaticamente uma capa de livro em retrato (**800×1200 PNG**), renderizada no servidor em Node.js (`@resvg/resvg-js`) usando a **paleta escura do tema ativo da crônica**:

- **Conteúdo da capa:**
  - Ornamentos vetoriais próprios do tema (brasão medieval, rosa dos ventos da guilda, moldura neon cyberpunk, marcações industriais pós-apocalípticas ou filetes editoriais contemporâneos);
  - Título da aventura com quebra de linha automática;
  - Número da página (`Página N`) ou do volume (`Volume V` + faixa `Páginas X a Y`);
  - Selo de diálogo (`Diálogo com {NPC}`) quando a página for `kind = 'dialogue'`.
- **Cache inteligente em SQLite (`share_covers`):** a capa é gerada na primeira requisição e guardada no banco com um *fingerprint* SHA-256 (tema, título, título da série, rótulo e selo de diálogo). Se você trocar o tema, editar o título da crônica ou renomear um volume (`PUT /api/archives/:id`), a capa é **re-gerada automaticamente** na próxima leitura. Ao excluir a crônica, as capas somem em cascata.

---

## Configuração com Authelia e Proxy Reverso

Como o Chronicler Engine não tem autenticação própria, o uso recomendado na internet é atrás de um proxy reverso (Nginx, Caddy, Traefik) protegido pelo **Authelia**. Para que leitores externos como o ElevenReader consigam importar o link da página sem cair na tela de login, basta liberar **apenas** o prefixo `/share/` com `policy: bypass`:

```yaml
access_control:
  default_policy: deny
  rules:
    # Libera somente os permalinks públicos e capas PNG (UUIDv7, sem listagem)
    - domain: chronicler.seudominio.com
      policy: bypass
      resources:
        - '^/share/.*$'

    # Todo o restante da aplicação (UI e /api/*) continua protegido
    - domain: chronicler.seudominio.com
      policy: two_factor
```

> [!NOTE]
> Garanta que seu proxy reverso encaminhe `X-Forwarded-Proto` (`https`) e `X-Forwarded-Host` para o Chronicler — o servidor usa esses cabeçalhos para montar a URL absoluta de `og:image` no HTML do permalink.

---

## Exportação em EPUB 3 por volume

Volumes já consolidados pela compactação (que não mudam mais) podem ser baixados como livros **EPUB 3** prontos para leitores digitais e apps de audiolivro:

- Na aba **Crônica** da gaveta lateral (2ª aba, entre *Índice* e *Mundo*) e no cabeçalho do **Leitor de Volume**, cada volume traz seus botões de ação (**Ler**, **Exportar** e **Editar** título/sinopse) no topo, acima da sinopse, com seletor de formato (**EPUB** por padrão, com opção **Markdown**).
- O arquivo `.epub` (`GET /api/archives/:id/export?format=epub`) inclui:
  - A capa PNG temática do volume (estilo série de livros quando o volume tiver título: título da crônica menor no topo, **título do volume grande em destaque no centro**, e `Volume V` + `Páginas X a Y` abaixo do divisor);
  - Metadados de série preenchidos no `content.opf`: `belongs-to-collection` / `collection-type="series"` / `group-position` (EPUB 3), além de `series`, `series_part`, `calibre:series` e `calibre:series_index`;
  - **Cada página como um capítulo separado** no sumário navegável (`nav.xhtml` e `toc.ncx`, marcando `Página N — Diálogo com {NPC}` nos diálogos);
  - Apenas o texto integral das páginas (**sem incluir a sinopse do volume**).

---

## Caso de uso: ouvir suas crônicas no ElevenReader

Para quem possui assinatura do **ElevenReader** (como o plano *Ultra*, que oferece até 24 h/dia de áudio nos modelos expressivos de topo da ElevenLabs por valor fixo mensal, sem custo marginal por caractere), o fluxo recomendado combina os dois recursos acima:

1. **Desative a narração nativa (opcional, para limpar a UI e evitar gasto acidental de tokens Gemini TTS):**
   - Abra **Opções** no menu inicial → cartão **Narração por voz** → desmarque **Habilitar narração por voz nativa (Gemini TTS)**.
   - Isso oculta todos os botões de áudio nas páginas, volumes e gaveta, além de bloquear qualquer geração automática no servidor (preservando eventuais áudios já salvos no banco).
2. **Ative o compartilhamento da crônica** na aba **Opções da Crônica** da gaveta (uma única vez por aventura).
3. **No dia a dia (páginas novas no Tome):**
   - Clique no ícone **Copiar permalink da página** e cole em **Paste a link** no app ou em `elevenreader.io/app`.
   - O ElevenReader importa o texto limpo da página junto com o título e a capa PNG temática.
4. **Ao fechar um Volume (compactação):**
   - Baixe o **EPUB** do volume (1 clique no botão de download da aba **Crônica** ou do **Leitor de Volume**) e importe via **Upload a file** no ElevenReader.
   - Assim o volume inteiro entra na sua biblioteca com **menu nativo de capítulos por página**, capa de livro e suporte a download offline.
