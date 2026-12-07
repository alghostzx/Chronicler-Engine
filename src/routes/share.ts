import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError, type AppContext } from '../context.js';
import { getOrRenderCover } from '../share/cover.js';

function escHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function publicOrigin(req: FastifyRequest): string {
  const fwdProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const fwdHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const proto = fwdProto || req.protocol || 'http';
  const host = fwdHost || req.headers.host || 'localhost';
  return `${proto}://${host}`;
}

function summarize(text: string, maxLen = 170): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Rotas públicas de compartilhamento sob `/share/` (pensadas para bypass isolado no Authelia):
 * - Nenhuma rota de listagem; só responde quando a crônica tem `share_enabled = true`;
 * - Funciona mesmo depois de a página ser compactada em volume (`is_archived = true`);
 * - Entrega HTML semântico limpo com Open Graph (`og:image`), Twitter Card e JSON-LD para ElevenReader.
 */
export function registerShareRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repos } = ctx;

  const requireSharedPage = (pageId: string) => {
    const page = repos.pages.get(pageId);
    if (!page) throw new HttpError(404, 'Página não encontrada.');
    const session = repos.sessions.get(page.session_id);
    if (!session || !session.share_enabled) {
      throw new HttpError(404, 'Página não encontrada.');
    }
    return { page, session };
  };

  app.get<{ Params: { id: string } }>(
    '/share/cover/p/:id.png',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (req, reply) => {
      const { page, session } = requireSharedPage(req.params.id);
      const png = getOrRenderCover(repos.shareCovers, {
        cacheKey: `p:${page.id}`,
        sessionId: session.id,
        theme: session.active_theme,
        title: session.title,
        label: `Página ${page.order_index}`,
        dialogueNpc: page.kind === 'dialogue' ? (page.npc_name ?? '') : null,
      });
      return reply
        .header('Content-Type', 'image/png')
        .header('X-Robots-Tag', 'noindex, nofollow')
        .header('Cache-Control', 'public, max-age=300')
        .send(png);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/share/p/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (req, reply) => {
      const { page, session } = requireSharedPage(req.params.id);
      const origin = publicOrigin(req);
      const pageUrl = `${origin}/share/p/${encodeURIComponent(page.id)}`;
      const coverUrl = `${origin}/share/cover/p/${encodeURIComponent(page.id)}.png`;
      const subtitle =
        page.kind === 'dialogue'
          ? page.npc_name
            ? `Página ${page.order_index} — Diálogo com ${page.npc_name}`
            : `Página ${page.order_index} — Diálogo`
          : `Página ${page.order_index}`;
      const fullTitle = `${session.title} — ${subtitle}`;
      const desc = summarize(page.generated_text);
      const paras = page.generated_text
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => `<p>${escHtml(p).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>')}</p>`)
        .join('\n      ');

      const jsonLd = JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Article',
        headline: fullTitle,
        description: desc,
        image: [coverUrl],
        author: { '@type': 'Organization', name: 'Chronicler Engine' },
        inLanguage: 'pt-BR',
        url: pageUrl,
      }).replace(/</g, '\\u003c');

      const html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escHtml(fullTitle)}</title>
  <meta name="description" content="${escHtml(desc)}" />
  <meta name="author" content="Chronicler Engine" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="${escHtml(fullTitle)}" />
  <meta property="og:description" content="${escHtml(desc)}" />
  <meta property="og:url" content="${escHtml(pageUrl)}" />
  <meta property="og:image" content="${escHtml(coverUrl)}" />
  <meta property="og:image:width" content="800" />
  <meta property="og:image:height" content="1200" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escHtml(fullTitle)}" />
  <meta name="twitter:description" content="${escHtml(desc)}" />
  <meta name="twitter:image" content="${escHtml(coverUrl)}" />
  <script type="application/ld+json">${jsonLd}</script>
  <style>
    body { margin: 0; padding: 2rem 1.25rem; background: #141414; color: #eceae4; font-family: Georgia, serif; line-height: 1.75; }
    main { max-width: 44rem; margin: 0 auto; }
    h1 { font-size: 1.5rem; line-height: 1.3; margin: 0 0 1.5rem; color: #f6e7c8; }
    p { margin: 0 0 1.15rem; font-size: 1.125rem; }
  </style>
</head>
<body>
  <main>
    <article>
      <h1>${escHtml(fullTitle)}</h1>
      ${paras}
    </article>
  </main>
</body>
</html>`;

      return reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('X-Robots-Tag', 'noindex, nofollow')
        .header('Cache-Control', 'no-cache')
        .send(html);
    },
  );
}
