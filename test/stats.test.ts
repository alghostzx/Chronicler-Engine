import { describe, expect, it } from 'vitest';
import { computeChronicleStats, countWords, mergeNpcStats } from '../src/stats.js';
import { makeApp, mockGateway, withKey } from './helpers.js';

describe('computeChronicleStats (unit)', () => {
  it('retorna tudo zerado para crônica vazia', () => {
    const stats = computeChronicleStats({ pages: [], archives: [] });
    expect(stats.totals.words).toBe(0);
    expect(stats.totals.pages_total).toBe(0);
    expect(stats.totals.longest_page).toBeNull();
    expect(stats.totals.expansion_ratio).toBeNull();
    expect(stats.volumes).toEqual([]);
    expect(stats.pages).toEqual([]);
    expect(stats.timeline.buckets).toEqual([]);
    expect(stats.top_npcs).toEqual([]);
    expect(stats.models).toEqual([]);
  });

  it('mergeNpcStats unifica variações com/sem sobrenome ou título e bloqueia casos ambíguos', () => {
    const merged = mergeNpcStats([
      { name: 'Trever Adlas', dialogues: 1, words: 400 },
      { name: 'Trever', dialogues: 2, words: 600 },
      { name: 'Presidente Netero', dialogues: 1, words: 500 },
      { name: 'Netero', dialogues: 1, words: 300 },
      { name: 'Lorde Eddard Stark', dialogues: 1, words: 700 },
      { name: 'Eddard Stark', dialogues: 1, words: 200 },
      { name: 'Eddard', dialogues: 1, words: 100 },
      // Ambíguo: Jon bate em Jon Snow E Jon Arryn -> NÃO pode mesclar!
      { name: 'Jon Snow', dialogues: 3, words: 900 },
      { name: 'Jon Arryn', dialogues: 1, words: 250 },
      { name: 'Jon', dialogues: 1, words: 150 },
      // Título isolado: "Lorde" não deve mesclar em Lorde Eddard Stark
      { name: 'Lorde', dialogues: 1, words: 80 },
    ]);

    const byName = new Map(merged.map((m) => [m.name, m]));
    expect(byName.get('Trever Adlas')).toEqual({ name: 'Trever Adlas', dialogues: 3, words: 1000 });
    expect(byName.has('Trever')).toBe(false);

    expect(byName.get('Presidente Netero')).toEqual({ name: 'Presidente Netero', dialogues: 2, words: 800 });
    expect(byName.has('Netero')).toBe(false);

    expect(byName.get('Lorde Eddard Stark')).toEqual({ name: 'Lorde Eddard Stark', dialogues: 3, words: 1000 });
    expect(byName.has('Eddard Stark')).toBe(false);
    expect(byName.has('Eddard')).toBe(false);

    // Ambíguo e título isolado permanecem separados
    expect(byName.get('Jon')).toEqual({ name: 'Jon', dialogues: 1, words: 150 });
    expect(byName.get('Jon Snow')).toEqual({ name: 'Jon Snow', dialogues: 3, words: 900 });
    expect(byName.get('Jon Arryn')).toEqual({ name: 'Jon Arryn', dialogues: 1, words: 250 });
    expect(byName.get('Lorde')).toEqual({ name: 'Lorde', dialogues: 1, words: 80 });
  });

  it('calcula palavras, volumes, taxa de expansão, timeline, NPCs e modelos corretamente', () => {
    const pages = [
      {
        id: 'p1',
        session_id: 's1',
        order_index: 1,
        player_instruction: 'dez palavras de prompt digitado pelo jogador aqui agora mesmo.',
        generated_text: 'palavra '.repeat(300).trim(),
        model_identifier: 'gemini-4-hydrogen',
        is_archived: true,
        kind: 'narrative' as const,
        npc_name: null,
        raw_dialogue: false,
        shared_context: '',
        parts_count: 0,
        created_at: '2026-12-01 10:00:00',
        updated_at: '2026-12-01 10:00:00',
      },
      {
        id: 'p2',
        session_id: 's1',
        order_index: 2,
        player_instruction: null,
        generated_text: 'fala '.repeat(150).trim(),
        model_identifier: 'gemini-4-hydrogen',
        is_archived: true,
        kind: 'dialogue' as const,
        npc_name: 'Elena e Guarda',
        raw_dialogue: false,
        shared_context: '',
        parts_count: 0,
        created_at: '2026-12-01 11:00:00',
        updated_at: '2026-12-01 11:00:00',
      },
      {
        id: 'p3',
        session_id: 's1',
        order_index: 3,
        player_instruction: 'prompt '.repeat(50).trim(),
        generated_text: 'prosa '.repeat(600).trim(),
        model_identifier: 'gemini-3-pro',
        is_archived: false,
        kind: 'narrative' as const,
        npc_name: null,
        raw_dialogue: false,
        shared_context: 'ctx',
        parts_count: 3,
        created_at: '2026-12-03 15:00:00',
        updated_at: '2026-12-03 15:00:00',
      },
    ];
    const archives = [
      {
        id: 'a1',
        session_id: 's1',
        volume_number: 1,
        title: 'O Prólogo',
        summary_text: 'resumo '.repeat(45).trim(),
        covered_page_start_index: 1,
        covered_page_end_index: 2,
        created_at: '2026-12-02 09:00:00',
      },
    ];
    const participantsByPage = new Map([['p2', ['Elena', 'Guarda']]]);

    const stats = computeChronicleStats({
      pages,
      archives,
      participantsByPage,
      now: new Date('2026-12-05T12:00:00Z'),
    });

    expect(countWords('  um   dois\ntrês  ')).toBe(3);
    expect(stats.totals.words).toBe(1050);
    expect(stats.totals.book_pages).toBe(4); // 1050 / 300 = 3.5 -> 4
    expect(stats.totals.audio_minutes).toBe(7); // 1050 / 150 = 7
    expect(stats.totals.pages_total).toBe(3);
    expect(stats.totals.pages_archived).toBe(2);
    expect(stats.totals.pages_active).toBe(1);
    expect(stats.totals.pages_narrative).toBe(2);
    expect(stats.totals.pages_dialogue).toBe(1);
    expect(stats.totals.pages_composed).toBe(1);
    expect(stats.totals.longest_page?.order_index).toBe(3);
    expect(stats.totals.shortest_page?.order_index).toBe(2);
    // Expansão: 10 + 50 = 60 palavras de prompt -> 300 + 600 = 900 palavras de prosa = 15.0x
    expect(stats.totals.expansion_ratio).toBe(15);
    expect(stats.totals.age_days).toBe(5);

    expect(stats.volumes).toHaveLength(2);
    expect(stats.volumes[0]).toMatchObject({
      volume_number: 1,
      label: 'Volume 1 — O Prólogo',
      pages: 2,
      words: 450,
      summary_words: 45,
      compression_percent: 90,
    });
    expect(stats.volumes[1]).toMatchObject({
      volume_number: null,
      label: 'Tomo atual',
      pages: 1,
      words: 600,
      summary_words: null,
      compression_percent: null,
    });

    expect(stats.top_npcs).toEqual([
      { name: 'Elena', dialogues: 1, words: 150 },
      { name: 'Guarda', dialogues: 1, words: 150 },
    ]);
    expect(stats.models).toEqual([
      { model: 'gemini-4-hydrogen', pages: 2, words: 450, avg_words: 225 },
      { model: 'gemini-3-pro', pages: 1, words: 600, avg_words: 600 },
    ]);
    expect(stats.timeline.most_productive_day).toMatchObject({ date: '2026-12-03', pages: 1, words: 600 });
  });
});

describe('GET /api/sessions/:id/stats', () => {
  it('retorna estatísticas completas da sessão (e 404 para sessão inexistente)', async () => {
    const t = withKey(await makeApp(mockGateway()));
    const s = t.repos.sessions.create({ title: 'Stats API', system_rules: 'r', world_context: 'w' });
    const p1 = t.repos.pages.append(s.id, {
      player_instruction: 'Entre na cidade.',
      generated_text: 'texto '.repeat(200).trim(),
      model_identifier: 'gemini-4-hydrogen',
    });
    t.repos.pages.replaceParts(p1.id, 'ctx', [
      { title: 'P1', prompt: 'Sub 1', generated_text: 'texto '.repeat(100).trim() },
      { title: 'P2', prompt: 'Sub 2', generated_text: 'texto '.repeat(100).trim() },
    ]);

    const res = await t.app.inject({ method: 'GET', url: `/api/sessions/${s.id}/stats` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.totals.words).toBe(200);
    expect(body.totals.pages_composed).toBe(1);
    expect(body.pages[0].is_composed).toBe(true);
    expect(body.pages[0].parts_count).toBe(2);

    const notFound = await t.app.inject({ method: 'GET', url: '/api/sessions/nao-existe/stats' });
    expect(notFound.statusCode).toBe(404);
    await t.app.close();
  });
});
