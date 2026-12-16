import { deflateRawSync } from 'node:zlib';
import type { ChronicleArchive, Page, Session } from '../db/types.js';

interface ZipEntry {
  name: string;
  data: Buffer;
  store?: boolean;
}

// Tabela CRC-32 padrão (IEEE 802.3) para empacotamento ZIP/EPUB sem dependências externas.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const crc = crc32(uncompressed);
    const method = entry.store ? 0 : 8;
    const payload = entry.store ? uncompressed : deflateRawSync(uncompressed);

    // Local file header (30 bytes + name)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncompressed.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    // Central directory header (46 bytes + name)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressed.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function splitParagraphs(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function chapterTitle(page: Page): string {
  if (page.kind === 'dialogue') {
    return page.npc_name ? `Página ${page.order_index} — Diálogo com ${page.npc_name}` : `Página ${page.order_index} — Diálogo`;
  }
  return `Página ${page.order_index}`;
}

function renderChapterXhtml(page: Page): string {
  const heading = chapterTitle(page);
  const body = splitParagraphs(page.generated_text)
    .map((p) => {
      const cleaned = p.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      // Escapa primeiro, depois restaura apenas o negrito literal de diálogos crus
      const safe = esc(p).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br/>');
      void cleaned;
      return `    <p>${safe}</p>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="pt-BR" lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <title>${esc(heading)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <section>
    <h1>${esc(heading)}</h1>
${body}
  </section>
</body>
</html>`;
}

/**
 * Monta um arquivo EPUB 3 válido para um Volume da crônica:
 * - Inclui capa PNG temática (`cover.png` + `cover.xhtml`);
 * - Cada página do volume vira um capítulo separado no sumário (`nav.xhtml` e `toc.ncx`);
 * - Não inclui a sinopse do volume (apenas o texto integral das páginas).
 */
export function buildVolumeEpub(input: {
  session: Pick<Session, 'id' | 'title'>;
  archive: Pick<ChronicleArchive, 'id' | 'volume_number' | 'covered_page_start_index' | 'covered_page_end_index'> &
    Partial<Pick<ChronicleArchive, 'title'>>;
  pages: Page[];
  coverPng: Buffer;
}): Buffer {
  const ordered = [...input.pages].sort((a, b) => a.order_index - b.order_index);
  const volumeName = input.archive.title?.replace(/\s+/g, ' ').trim() || '';
  const bookTitle = volumeName
    ? `${input.session.title} — Volume ${input.archive.volume_number} — ${volumeName}`
    : `${input.session.title} — Volume ${input.archive.volume_number}`;
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const styleCss = `body { font-family: Georgia, serif; line-height: 1.65; margin: 1.2em; }
h1 { font-size: 1.35em; margin-bottom: 1em; }
p { margin: 0 0 0.9em 0; text-indent: 1.2em; }
p:first-of-type { text-indent: 0; }
.cover { text-align: center; margin: 0; padding: 0; }
.cover img { max-width: 100%; height: auto; }
`;

  const coverXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="pt-BR" lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <title>Capa</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body class="cover">
  <img src="cover.png" alt="${esc(bookTitle)}"/>
</body>
</html>`;

  const manifestItems = ordered
    .map((p) => `    <item id="page-${p.order_index}" href="page-${p.order_index}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('\n');

  const spineItems = ordered.map((p) => `    <itemref idref="page-${p.order_index}"/>`).join('\n');

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="pt-BR">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:${esc(input.archive.id)}</dc:identifier>
    <dc:title>${esc(bookTitle)}</dc:title>
    <dc:language>pt-BR</dc:language>
    <dc:creator>Chronicler Engine</dc:creator>
    <meta property="dcterms:modified">${modified}</meta>
    <meta property="belongs-to-collection" id="series">${esc(input.session.title)}</meta>
    <meta refines="#series" property="collection-type">series</meta>
    <meta refines="#series" property="group-position">${input.archive.volume_number}</meta>
    <meta name="series" content="${esc(input.session.title)}"/>
    <meta name="series_part" content="${input.archive.volume_number}"/>
    <meta name="calibre:series" content="${esc(input.session.title)}"/>
    <meta name="calibre:series_index" content="${input.archive.volume_number}"/>
    <meta name="cover" content="cover-image"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="style" href="style.css" media-type="text/css"/>
    <item id="cover-image" href="cover.png" media-type="image/png" properties="cover-image"/>
    <item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>
${manifestItems}
  </manifest>
  <spine toc="ncx">
    <itemref idref="cover-page"/>
${spineItems}
  </spine>
</package>`;

  const navLis = ordered
    .map((p) => `      <li><a href="page-${p.order_index}.xhtml">${esc(chapterTitle(p))}</a></li>`)
    .join('\n');

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="pt-BR" lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <title>Sumário</title>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Sumário</h1>
    <ol>
${navLis}
    </ol>
  </nav>
</body>
</html>`;

  const ncxNavPoints = ordered
    .map(
      (p, i) => `    <navPoint id="navPoint-${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${esc(chapterTitle(p))}</text></navLabel>
      <content src="page-${p.order_index}.xhtml"/>
    </navPoint>`,
    )
    .join('\n');

  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:${esc(input.archive.id)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${esc(bookTitle)}</text></docTitle>
  <navMap>
${ncxNavPoints}
  </navMap>
</ncx>`;

  const entries: ZipEntry[] = [
    // A especificação EPUB exige que `mimetype` seja a primeira entrada e sem compressão.
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true },
    { name: 'META-INF/container.xml', data: Buffer.from(containerXml, 'utf8') },
    { name: 'OEBPS/content.opf', data: Buffer.from(contentOpf, 'utf8') },
    { name: 'OEBPS/nav.xhtml', data: Buffer.from(navXhtml, 'utf8') },
    { name: 'OEBPS/toc.ncx', data: Buffer.from(tocNcx, 'utf8') },
    { name: 'OEBPS/style.css', data: Buffer.from(styleCss, 'utf8') },
    { name: 'OEBPS/cover.png', data: input.coverPng, store: true },
    { name: 'OEBPS/cover.xhtml', data: Buffer.from(coverXhtml, 'utf8') },
    ...ordered.map((p) => ({
      name: `OEBPS/page-${p.order_index}.xhtml`,
      data: Buffer.from(renderChapterXhtml(p), 'utf8'),
    })),
  ];

  return buildZip(entries);
}
