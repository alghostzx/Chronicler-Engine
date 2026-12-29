import type { FastifyInstance } from 'fastify';
import { HttpError, type AppContext } from '../context.js';
import { buildVolumeMarkdown, contentDisposition, volumeTitle } from '../export.js';
import { getOrRenderCover } from '../share/cover.js';
import { buildVolumeEpub } from '../share/epub.js';
import { idParams, requireSession } from './common.js';

/**
 * Volumes da crônica. As páginas consumidas por um volume saem do contexto da IA, mas continuam
 * no banco: estas rotas as devolvem (sob demanda) para leitura e exportação pelo jogador.
 */
export function registerArchiveRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repos } = ctx;

  const requireArchive = (id: string) => {
    const archive = repos.archives.get(id);
    if (!archive) throw new HttpError(404, 'Volume não encontrado.');
    const session = requireSession(repos, archive.session_id);
    const pages = repos.pages.listArchivedRange(session.id, archive.covered_page_start_index, archive.covered_page_end_index);
    return { archive, session, pages };
  };

  // Páginas que este volume consumiu (somente leitura).
  app.get<{ Params: { id: string } }>('/api/archives/:id/pages', { schema: { params: idParams } }, async (req) => {
    const { archive, pages } = requireArchive(req.params.id);
    return { archive, pages: ctx.audio.decorate(pages) };
  });

  // Atualiza o título e/ou a sinopse de um volume existente.
  app.put<{ Params: { id: string }; Body: { title?: string; summary_text?: string } }>(
    '/api/archives/:id',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: false,
          properties: {
            title: { type: 'string', maxLength: 160 },
            summary_text: { type: 'string', minLength: 1, maxLength: 200_000 },
          },
        },
      },
    },
    async (req) => {
      const { archive } = requireArchive(req.params.id);
      if (req.body.summary_text !== undefined && req.body.summary_text.trim().length === 0) {
        throw new HttpError(400, 'A sinopse não pode ficar vazia.');
      }
      const updated = repos.archives.update(archive.id, req.body)!;
      repos.sessions.touch(archive.session_id);
      if (req.body.title !== undefined) {
        repos.shareCovers.delete(`v:${archive.id}`);
      }
      ctx.events.publish(archive.session_id, 'archive_updated');
      return { archive: updated };
    },
  );

  // Agenda, EM ORDEM, o áudio das páginas deste volume de `from_page_id` até a última do volume
  // que ainda não têm áudio válido nem geração em andamento (as que falharam tentam de novo).
  app.post<{ Params: { id: string }; Body: { from_page_id: string } }>(
    '/api/archives/:id/audio/batch',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['from_page_id'],
          additionalProperties: false,
          properties: { from_page_id: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (req) => {
      const { pages } = requireArchive(req.params.id);
      const from = pages.find((p) => p.id === req.body.from_page_id);
      if (!from) throw new HttpError(404, 'Página não encontrada neste volume.');
      const started: string[] = [];
      for (const page of pages.filter((p) => p.order_index >= from.order_index)) {
        const status = ctx.audio.info(page)?.status;
        if (status === 'ready' || status === 'generating') continue;
        try {
          ctx.audio.start(page);
          started.push(page.id);
        } catch (err) {
          if (err instanceof HttpError && err.statusCode === 409) continue; // página sem texto para narrar
          throw err; // sem chave de API (nada foi agendado antes dela) ou erro inesperado
        }
      }
      const decorated = ctx.audio.decorate(pages);
      return {
        started,
        pages: decorated.map((p) => ({ page_id: p.id, order_index: p.order_index, kind: p.kind, audio: p.audio })),
      };
    },
  );

  // Exporta um volume como Markdown (`format=md`, padrão) ou EPUB 3 (`format=epub`, sem sinopse, com capa e páginas como capítulos).
  app.get<{ Params: { id: string }; Querystring: { include_summary?: boolean; format?: 'md' | 'epub' } }>(
    '/api/archives/:id/export',
    {
      schema: {
        params: idParams,
        querystring: {
          type: 'object',
          properties: {
            include_summary: { type: 'boolean' },
            format: { type: 'string', enum: ['md', 'epub'] },
          },
        },
      },
    },
    async (req, reply) => {
      const { archive, session, pages } = requireArchive(req.params.id);
      const baseName = volumeTitle(session.title, archive.volume_number, archive.title);
      if (req.query.format === 'epub') {
        const sublabel =
          archive.covered_page_start_index === archive.covered_page_end_index
            ? `Página ${archive.covered_page_start_index}`
            : `Páginas ${archive.covered_page_start_index} a ${archive.covered_page_end_index}`;
        const volumeName = archive.title.trim();
        const coverPng = getOrRenderCover(repos.shareCovers, {
          cacheKey: `v:${archive.id}`,
          sessionId: session.id,
          theme: session.active_theme,
          ...(volumeName ? { seriesTitle: session.title, title: volumeName } : { title: session.title }),
          label: `Volume ${archive.volume_number}`,
          sublabel,
        });
        const epub = buildVolumeEpub({ session, archive, pages, coverPng });
        return reply
          .header('Content-Type', 'application/epub+zip')
          .header('Content-Disposition', contentDisposition(baseName, 'epub'))
          .header('Cache-Control', 'no-store')
          .send(epub);
      }
      const markdown = buildVolumeMarkdown({
        session,
        archive,
        pages,
        exportedAt: new Date(),
        includeSummary: req.query.include_summary !== false,
      });
      return reply
        .header('Content-Type', 'text/markdown; charset=utf-8')
        .header('Content-Disposition', contentDisposition(baseName))
        .header('Cache-Control', 'no-store')
        .send(markdown);
    },
  );
}
