import { ApiError } from './api';

/** Extrai o nome do arquivo de um Content-Disposition (prefere `filename*` UTF-8). */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (header) {
    const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
    if (star?.[1]) {
      try {
        return decodeURIComponent(star[1].trim());
      } catch {
        /* cai para o filename simples */
      }
    }
    const plain = /filename="([^"]+)"/i.exec(header);
    if (plain?.[1]) return plain[1];
  }
  return fallback;
}

export type ExportScope = 'all' | 'active' | 'archived';

/** Baixa um arquivo (texto ou binário) de um endpoint de exportação via fetch + blob. */
export async function downloadFile(url: string, fallbackName: string, mime?: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new ApiError('Não foi possível contatar o servidor.', 0);
  }
  if (!res.ok) {
    let message = `Erro HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* corpo não-JSON */
    }
    throw new ApiError(message, res.status);
  }
  const name = filenameFromDisposition(res.headers.get('Content-Disposition'), fallbackName);
  const bytes = await res.arrayBuffer();
  const blob = new Blob([bytes], { type: mime ?? res.headers.get('Content-Type') ?? 'application/octet-stream' });
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1_000);
  return name;
}

/** Baixa um endpoint de exportação como .md (via fetch + blob, para tratar erros normalmente). */
export function downloadMarkdown(url: string, fallbackName = 'cronica.md'): Promise<string> {
  return downloadFile(url, fallbackName, 'text/markdown;charset=utf-8');
}

/** Baixa a história da sessão (escopo: crônica completa, só o Tome ou só as páginas já em volumes). */
export function downloadStoryMarkdown(sessionId: string, opts: { includeContext: boolean; scope: ExportScope }): Promise<string> {
  const params = new URLSearchParams({ scope: opts.scope });
  if (opts.includeContext) params.set('include_context', 'true');
  return downloadMarkdown(`/api/sessions/${sessionId}/export?${params}`);
}

/** Baixa um volume em Markdown (sinopse opcional + as páginas que ele consumiu). */
export function downloadVolumeMarkdown(archiveId: string, includeSummary: boolean): Promise<string> {
  return downloadMarkdown(`/api/archives/${archiveId}/export?format=md&include_summary=${includeSummary}`, 'volume.md');
}

/** Baixa um volume em EPUB 3 (capa temática + cada página como capítulo, sem a sinopse). */
export function downloadVolumeEpub(archiveId: string): Promise<string> {
  return downloadFile(`/api/archives/${archiveId}/export?format=epub`, 'volume.epub', 'application/epub+zip');
}
