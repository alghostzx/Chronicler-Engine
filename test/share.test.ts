import { describe, expect, it } from 'vitest';
import { isUuidV7 } from '../src/db/uuidv7.js';
import { buildCoverSvg } from '../src/share/cover.js';
import { makeApp } from './helpers.js';

describe('UUIDv7, permalinks (/share/), capas PNG e exportação EPUB', () => {
  it('novos registros nascem com UUIDv7 válido em todas as tabelas', async () => {
    const t = await makeApp();
    const s = t.repos.sessions.create({ title: 'Crônica v7', system_rules: 'r', world_context: 'w' });
    const p = t.repos.pages.append(s.id, { player_instruction: 'oi', generated_text: 'Prosa.' });
    const a = t.repos.archives.create(s.id, {
      summary_text: 'Sinopse',
      covered_page_start_index: 1,
      covered_page_end_index: 1,
    });
    const d = t.repos.dialogues.create(s.id, 'Elena', 'Persona');
    const parts = t.repos.dialogues.listParticipants(d.id);
    const m = t.repos.dialogues.addMessage(d.id, 'player', 'Olá');

    expect(isUuidV7(s.id)).toBe(true);
    expect(isUuidV7(p.id)).toBe(true);
    expect(isUuidV7(a.id)).toBe(true);
    expect(isUuidV7(d.id)).toBe(true);
    expect(isUuidV7(parts[0]!.id)).toBe(true);
    expect(isUuidV7(m.id)).toBe(true);
  });

  it('compartilhamento começa desligado (404), liga irreversivelmente e funciona mesmo após compactação em volume', async () => {
    const t = await makeApp();
    const s = t.repos.sessions.create({
      title: 'A Queda de Valdoria',
      system_rules: 'r',
      world_context: 'w',
      active_theme: 'aventura',
    });
    expect(s.share_enabled).toBe(false);

    const p1 = t.repos.pages.append(s.id, {
      player_instruction: 'Cena 1',
      generated_text: 'A brisa subia pelo convés.\n\nO horizonte brilhava em verde.',
    });
    const p2 = t.repos.pages.append(s.id, {
      player_instruction: 'Diálogo',
      generated_text: '— Quem vem lá? — perguntou Elena.',
      kind: 'dialogue',
      npc_name: 'Elena',
    });

    // Desligado -> 404 sem vazar existência
    expect((await t.app.inject({ method: 'GET', url: `/share/p/${p1.id}` })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/share/cover/p/${p1.id}.png` })).statusCode).toBe(404);

    // PUT /context não aceita share_enabled (não pode desligar/manipular)
    const badPut = await t.app.inject({
      method: 'PUT',
      url: `/api/sessions/${s.id}/context`,
      payload: { share_enabled: false },
    });
    expect(badPut.statusCode).toBe(400);

    // Ativa irreversivelmente via POST /api/sessions/:id/share/enable
    const enableRes = await t.app.inject({ method: 'POST', url: `/api/sessions/${s.id}/share/enable` });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().session.share_enabled).toBe(true);

    // HTML público limpo com Open Graph + URL absoluta via X-Forwarded-*
    const htmlRes = await t.app.inject({
      method: 'GET',
      url: `/share/p/${p1.id}`,
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'chronicler.exemplo.org' },
    });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.headers['content-type']).toContain('text/html');
    expect(htmlRes.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(htmlRes.body).toContain('<title>A Queda de Valdoria — Página 1</title>');
    expect(htmlRes.body).toContain(
      `<meta property="og:image" content="https://chronicler.exemplo.org/share/cover/p/${p1.id}.png" />`,
    );
    expect(htmlRes.body).toContain('<p>A brisa subia pelo convés.</p>');
    expect(htmlRes.body).not.toContain('Cena 1'); // player_instruction nunca vaza

    // Página de diálogo inclui o selo no título e na capa
    const dlgHtml = await t.app.inject({ method: 'GET', url: `/share/p/${p2.id}` });
    expect(dlgHtml.statusCode).toBe(200);
    expect(dlgHtml.body).toContain('Página 2 — Diálogo com Elena');
    const dlgSvg = buildCoverSvg({
      theme: 'aventura',
      title: s.title,
      label: 'Página 2',
      dialogueNpc: 'Elena',
    });
    expect(dlgSvg).toContain('Diálogo com Elena');

    // Compacta a página 1 em um volume: o permalink continua funcionando normalmente
    t.repos.archives.create(s.id, {
      summary_text: 'Sinopse secreta do volume',
      covered_page_start_index: 1,
      covered_page_end_index: 1,
    });
    t.repos.pages.archiveRange(s.id, 1, 1);
    expect(t.repos.pages.get(p1.id)!.is_archived).toBe(true);
    const afterCompact = await t.app.inject({ method: 'GET', url: `/share/p/${p1.id}` });
    expect(afterCompact.statusCode).toBe(200);
    expect(afterCompact.body).toContain('A brisa subia pelo convés.');
  });

  it('capa PNG é cacheada no SQLite e regenerada automaticamente quando o tema da crônica muda', async () => {
    const t = await makeApp();
    const s = t.repos.sessions.create({
      title: 'Expedição Esmeralda',
      system_rules: 'r',
      world_context: 'w',
      active_theme: 'aventura',
    });
    t.repos.sessions.enableShare(s.id);
    const p = t.repos.pages.append(s.id, { player_instruction: 'x', generated_text: 'Texto.' });

    const r1 = await t.app.inject({ method: 'GET', url: `/share/cover/p/${p.id}.png` });
    expect(r1.statusCode).toBe(200);
    expect(r1.headers['content-type']).toBe('image/png');
    expect(r1.rawPayload.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(t.repos.db.prepare('SELECT theme FROM share_covers WHERE cache_key = ?').get(`p:${p.id}`)).toEqual({
      theme: 'aventura',
    });

    // Segunda chamada reutiliza o cache exato
    const r2 = await t.app.inject({ method: 'GET', url: `/share/cover/p/${p.id}.png` });
    expect(r2.rawPayload.equals(r1.rawPayload)).toBe(true);

    // Trocar o tema invalida o fingerprint e regenera a capa com o novo tema
    t.repos.sessions.update(s.id, { active_theme: 'cyberpunk' });
    const r3 = await t.app.inject({ method: 'GET', url: `/share/cover/p/${p.id}.png` });
    expect(r3.statusCode).toBe(200);
    expect(r3.rawPayload.equals(r1.rawPayload)).toBe(false);
    expect(t.repos.db.prepare('SELECT theme FROM share_covers WHERE cache_key = ?').get(`p:${p.id}`)).toEqual({
      theme: 'cyberpunk',
    });
  });

  it('exporta Volume como EPUB 3 válido com capa, capítulos por página e SEM sinopse', async () => {
    const t = await makeApp();
    const s = t.repos.sessions.create({
      title: 'Crônica dos Mares',
      system_rules: 'r',
      world_context: 'w',
      active_theme: 'aventura',
    });
    t.repos.pages.append(s.id, { player_instruction: 'i1', generated_text: 'Primeiro parágrafo do mar.' });
    t.repos.pages.append(s.id, {
      player_instruction: 'i2',
      generated_text: '— Terra à vista! — gritou o vigia.',
      kind: 'dialogue',
      npc_name: 'Vigia',
    });
    const arch = t.repos.archives.create(s.id, {
      summary_text: 'SINOPSE_QUE_NAO_DEVE_ENTRAR_NO_EPUB',
      covered_page_start_index: 1,
      covered_page_end_index: 2,
    });
    t.repos.pages.archiveRange(s.id, 1, 2);

    const res = await t.app.inject({ method: 'GET', url: `/api/archives/${arch.id}/export?format=epub` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/epub+zip');
    expect(res.headers['content-disposition']).toContain('.epub');

    const buf = res.rawPayload;
    // Assinatura ZIP + primeira entrada `mimetype` sem compressão (requisito EPUB 3)
    expect(buf.subarray(0, 4).toString('binary')).toBe('PK\x03\x04');
    expect(buf.includes(Buffer.from('mimetypeapplication/epub+zip'))).toBe(true);
    // Entradas esperadas presentes no diretório central do ZIP
    const ascii = buf.toString('latin1');
    expect(ascii).toContain('META-INF/container.xml');
    expect(ascii).toContain('OEBPS/content.opf');
    expect(ascii).toContain('OEBPS/nav.xhtml');
    expect(ascii).toContain('OEBPS/toc.ncx');
    expect(ascii).toContain('OEBPS/cover.png');
    expect(ascii).toContain('OEBPS/page-1.xhtml');
    expect(ascii).toContain('OEBPS/page-2.xhtml');
    // A sinopse não é incluída no EPUB
    expect(ascii).not.toContain('SINOPSE_QUE_NAO_DEVE_ENTRAR_NO_EPUB');
  });
});
