import { beforeEach, describe, expect, it } from 'vitest';
import { brainJson, makeApp, mockGateway, narratorJson, npcJson, parseSse, withKey, type TestApp } from './helpers.js';

let t: TestApp;
let sessionId: string;
let dialogueId: string;

const NPC_PROMPT = 'Você é Elena Vance, taverneira desconfiada. SEGREDO-DO-NPC: ela esconde um mapa.';

beforeEach(async () => {
  t = withKey(await makeApp());
  sessionId = t.repos.sessions.create({
    title: 'Teste',
    system_rules: 'REGRAS DO NARRADOR',
    world_context: 'Reino de Aldor',
    model: 'gemini-2.5-flash',
  }).id;
  t.repos.pages.append(sessionId, { player_instruction: 'META-ANTERIOR', generated_text: 'Prosa anterior.' });
  dialogueId = t.repos.dialogues.create(sessionId, 'Elena Vance', NPC_PROMPT).id;
});

const say = (message: string, id = dialogueId) =>
  t.app.inject({ method: 'POST', url: `/api/dialogue/${id}/message`, payload: { message } });
const conclude = (id = dialogueId) => t.app.inject({ method: 'POST', url: `/api/dialogue/${id}/conclude` });

describe('POST /dialogue/:id/message', () => {
  it('responde como o NPC, com histórico isolado, e persiste as duas falas', async () => {
    t.gateway.queue(npcJson('Quem pergunta?'), npcJson('Talvez eu saiba de algo.'));

    const first = (await say('Procuro um mapa.')).json();
    expect(first.player_message.content).toBe('Procuro um mapa.');
    expect(first.npc_message).toMatchObject({ sender: 'npc', content: 'Quem pergunta?' });
    expect(first.npc_wants_to_end).toBe(false);

    await say('Sou um viajante.');
    const second = t.gateway.requests[1]!;
    expect(second.history).toEqual([
      { role: 'user', text: 'Procuro um mapa.' },
      { role: 'model', text: 'Quem pergunta?' },
    ]);
    expect(second.userText).toBe('Sou um viajante.');
    expect(t.repos.dialogues.listMessages(dialogueId).map((m) => m.sender)).toEqual([
      'player',
      'npc',
      'player',
      'npc',
    ]);
  });

  it('usa o prompt dinâmico como persona e NÃO envia corpus nem meta-instruções do jogador', async () => {
    t.gateway.queue(npcJson('Hum.'));
    await say('Olá.');
    const req = t.gateway.requests[0]!;
    expect(req.systemInstruction).toContain('Elena Vance');
    expect(req.systemInstruction).toContain('primeira pessoa');
    expect(req.model).toBe('gemini-4-helium');
    expect(req.thinkingLevel).toBe('minimal');
    const everything = JSON.stringify(req);
    expect(everything).not.toContain('Prosa anterior.');
    expect(everything).not.toContain('META-ANTERIOR');
    expect(everything).not.toContain('Reino de Aldor');
    expect(req.responseJsonSchema).toBeDefined();
  });

  it('não altera as páginas da história (invariante 5 em docs/decisoes.md)', async () => {
    t.gateway.queue(npcJson('a'), npcJson('b'), npcJson('c'));
    await say('1');
    await say('2');
    await say('3');
    const pages = t.repos.pages.listAll(sessionId);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.generated_text).toBe('Prosa anterior.');
  });

  it('sinaliza npc_wants_to_end sem encerrar sozinho', async () => {
    t.gateway.queue(npcJson('Adeus, forasteiro.', true));
    const res = (await say('Tenho que ir.')).json();
    expect(res.npc_wants_to_end).toBe(true);
    expect(t.repos.dialogues.get(dialogueId)!.status).toBe('active');
  });

  it('falha da IA preserva a fala do jogador já encerrada, registra pending_participant_id e permite retry_pending', async () => {
    t.gateway.queue('json quebrado');
    const res = await say('Olá?');
    expect(res.statusCode).toBe(502);
    const msgsAfterFail = t.repos.dialogues.listMessages(dialogueId);
    expect(msgsAfterFail).toHaveLength(1);
    expect(msgsAfterFail[0]).toMatchObject({ sender: 'player', content: 'Olá?' });
    const dlgAfterFail = t.repos.dialogues.get(dialogueId)!;
    const elenaId = t.repos.dialogues.listParticipants(dialogueId)[0]!.id;
    expect(dlgAfterFail.pending_participant_id).toBe(elenaId);

    // Pode tentar de novo exatamente a partir do NPC que falhou, sem duplicar a fala do jogador
    t.gateway.queue(npcJson('Agora sim.'));
    const retryRes = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${dialogueId}/message`,
      payload: { retry_pending: true },
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json().player_message).toBeNull();
    expect(retryRes.json().npc_message).toMatchObject({ sender: 'npc', speaker_name: 'Elena Vance', content: 'Agora sim.' });
    expect(t.repos.dialogues.listMessages(dialogueId)).toHaveLength(2);
    expect(t.repos.dialogues.get(dialogueId)!.pending_participant_id).toBeNull();
  });

  it('valida: 404, 400 (vazio) e 409 (diálogo encerrado)', async () => {
    expect((await say('oi', 'nao-existe')).statusCode).toBe(404);
    expect((await say('')).statusCode).toBe(400);
    t.repos.dialogues.conclude(dialogueId, t.repos.pages.listAll(sessionId)[0]!.id);
    expect((await say('oi')).statusCode).toBe(409);
  });

  it('409 sem chave configurada', async () => {
    const bare = await makeApp();
    const sid = bare.repos.sessions.create({ title: 'x', system_rules: 'r', world_context: '' }).id;
    const did = bare.repos.dialogues.create(sid, 'N', 'p').id;
    const res = await bare.app.inject({ method: 'POST', url: `/api/dialogue/${did}/message`, payload: { message: 'oi' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('missing_api_key');
  });
});

const TRANSCRIPT =
  '**Protagonista:** Procuro um mapa.\n\n**Elena Vance:** Quem pergunta?\n\n**Protagonista:** Pago bem.\n\n**Elena Vance:** Hmpf. Entre.';

/** Prosa que o Narrador devolveria: as quatro falas intactas (uma partida ao meio) + preenchimento. */
const PROSE =
  'Elena Vance ergueu os olhos do balcão.\n\n— Procuro um mapa, — disse o viajante.\n\nA taverneira estreitou o olhar.\n\n— Quem pergunta? — rebateu ela.\n\nO viajante deixou uma bolsa sobre a madeira.\n\n— Pago bem.\n\nElena pesou a bolsa na mão.\n\n— Hmpf. Entre.';
/** Prosa reprovada: omite a fala “Pago bem.” */
const BAD_PROSE = 'Elena ergueu os olhos.\n\n— Procuro um mapa.\n\n— Quem pergunta?\n\n— Hmpf. Entre.';

const concludePage = (res: { body: string }) => parseSse(res.body).find((e) => e.event === 'page')?.data;

describe('POST /dialogue/:id/conclude (o Narrador escreve o diálogo como página)', () => {
  const converse = async (id = dialogueId) => {
    t.gateway.queue(npcJson('Quem pergunta?'), npcJson('Hmpf. Entre.'));
    await say('Procuro um mapa.', id);
    await say('Pago bem.', id);
  };

  it('grava UMA página de prosa com as falas literais; a transcrição crua fica em player_instruction', async () => {
    await converse();
    const before = t.gateway.requests.length;
    t.gateway.queue(narratorJson(PROSE));

    const res = await conclude();
    expect(res.statusCode).toBe(200);
    const events = parseSse(res.body);
    expect(events.map((e) => e.event)).toEqual(expect.arrayContaining(['start', 'chunk', 'page', 'done']));
    expect(events.map((e) => e.event)).not.toContain('retry');
    const body = concludePage(res);
    expect(body).toMatchObject({ discarded: 0, narration: 'narrated' });
    expect(body.page).toMatchObject({
      kind: 'dialogue',
      npc_name: 'Elena Vance',
      order_index: 2,
      raw_dialogue: false,
      generated_text: PROSE,
    });
    expect(res.body).not.toContain('SEGREDO-DO-NPC');

    // o Narrador viu a história até aqui, o mundo e a transcrição literal — nunca o segredo do NPC
    expect(t.gateway.requests).toHaveLength(before + 1);
    const req = t.gateway.requests.at(-1)!;
    expect(req.systemInstruction).toBe('REGRAS DO NARRADOR');
    expect(req.userText).toContain('Reino de Aldor');
    expect(req.userText).toContain('Prosa anterior.');
    expect(req.userText).toContain(TRANSCRIPT);
    expect(req.userText).not.toContain('SEGREDO-DO-NPC');

    const pages = t.repos.pages.listActive(sessionId);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toMatchObject({ kind: 'dialogue', player_instruction: TRANSCRIPT, raw_dialogue: false });
    expect(pages[1]!.model_identifier).toBeTruthy();
    expect(pages[0]).toMatchObject({ kind: 'narrative', npc_name: null, raw_dialogue: false });

    const d = t.repos.dialogues.get(dialogueId)!;
    expect(d).toMatchObject({ status: 'concluded', page_id: pages[1]!.id, redo_page_id: null });
    expect(t.repos.dialogues.listMessages(dialogueId)).toHaveLength(0); // a página é a fonte da verdade
    expect(t.repos.dialogues.getActive(sessionId)).toBeUndefined();
  });

  it('rotula o jogador com o nome dado pelo Narrador na transcrição (e “Protagonista” sem ele)', async () => {
    t.repos.dialogues.delete(dialogueId);
    const named = t.repos.dialogues.create(sessionId, 'Elena Vance', NPC_PROMPT, { playerName: 'Kira' });
    await converse(named.id);
    t.gateway.queue(narratorJson(PROSE));
    const res = await conclude(named.id);
    const kira = TRANSCRIPT.replaceAll('Protagonista', 'Kira');
    expect(t.gateway.requests.at(-1)!.userText).toContain(kira);
    expect(concludePage(res).page.generated_text).toBe(PROSE);
    expect(t.repos.pages.get(concludePage(res).page.id)!.player_instruction).toBe(kira);
  });

  it('o prompt do NPC recebe o nome do jogador', async () => {
    t.repos.dialogues.delete(dialogueId);
    const named = t.repos.dialogues.create(sessionId, 'Elena Vance', NPC_PROMPT, { playerName: 'Kira' });
    t.gateway.queue(npcJson('Hum.'));
    await say('Olá.', named.id);
    expect(t.gateway.requests[0]!.systemInstruction).toContain('"Kira"');
  });

  it('prosa que altera as falas é recusada e o Narrador tenta de novo (evento retry + aviso na 2ª tentativa)', async () => {
    await converse();
    const before = t.gateway.requests.length;
    t.gateway.queue(narratorJson(BAD_PROSE), narratorJson(PROSE));

    const res = await conclude();
    const events = parseSse(res.body);
    expect(events.filter((e) => e.event === 'retry').map((e) => e.data)).toEqual([{ attempt: 2, of: 3 }]);
    expect(t.gateway.requests).toHaveLength(before + 2);
    expect(t.gateway.requests.at(-2)!.userText).not.toContain('ATENÇÃO');
    expect(t.gateway.requests.at(-1)!.userText).toContain('ATENÇÃO');
    expect(concludePage(res)).toMatchObject({ narration: 'narrated', page: { generated_text: PROSE, raw_dialogue: false } });
  });

  it('JSON inválido também conta como tentativa perdida', async () => {
    await converse();
    t.gateway.queue('isto não é JSON', narratorJson(PROSE));
    const res = await conclude();
    expect(concludePage(res)).toMatchObject({ narration: 'narrated' });
    expect(parseSse(res.body).map((e) => e.event)).toContain('retry');
  });

  it('após 3 tentativas reprovadas grava a transcrição crua (fallback) e marca a página como crua', async () => {
    await converse();
    const before = t.gateway.requests.length;
    t.gateway.queue(narratorJson(BAD_PROSE), narratorJson(BAD_PROSE), narratorJson(BAD_PROSE));

    const res = await conclude();
    expect(res.statusCode).toBe(200);
    expect(t.gateway.requests).toHaveLength(before + 3);
    const events = parseSse(res.body);
    expect(events.filter((e) => e.event === 'retry')).toHaveLength(2);
    expect(events.map((e) => e.event)).not.toContain('error');
    const body = concludePage(res);
    expect(body.narration).toBe('fallback');
    expect(body.page).toMatchObject({ kind: 'dialogue', raw_dialogue: true, generated_text: TRANSCRIPT, model_identifier: null });

    const page = t.repos.pages.listActive(sessionId)[1]!;
    expect(page).toMatchObject({ raw_dialogue: true, generated_text: TRANSCRIPT, player_instruction: TRANSCRIPT });
    expect(t.repos.dialogues.get(dialogueId)).toMatchObject({ status: 'concluded', page_id: page.id });
    expect(t.repos.dialogues.getActive(sessionId)).toBeUndefined();
  });

  it('o gatilho de diálogo na resposta do Narrador é ignorado nesta página', async () => {
    await converse();
    t.gateway.queue(narratorJson(PROSE, { activate: true, npc_names: ['Intruso'] }));
    const res = await conclude();
    expect(parseSse(res.body).map((e) => e.event)).not.toContain('dialogue_trigger');
    expect(t.repos.dialogues.getActive(sessionId)).toBeUndefined();
  });

  it('falha de API: nada é gravado, o diálogo continua ativo e dá para encerrar de novo', async () => {
    await converse();
    // sem resposta enfileirada → o gateway falha
    const res = await conclude();
    expect(parseSse(res.body).map((e) => e.event)).toContain('error');
    expect(t.repos.pages.listActive(sessionId)).toHaveLength(1);
    expect(t.repos.dialogues.getActive(sessionId)).toMatchObject({ id: dialogueId, status: 'active' });
    expect(t.repos.dialogues.listMessages(dialogueId)).toHaveLength(4);

    t.gateway.queue(narratorJson(PROSE));
    expect(concludePage(await conclude())).toMatchObject({ narration: 'narrated' });
  });

  it('a narração normal só volta depois, e o corpus já traz a página em prosa', async () => {
    await converse();
    const blocked = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: { player_instruction: 'Sigo adiante.' },
    });
    expect(blocked.statusCode).toBe(409);

    t.gateway.queue(narratorJson(PROSE));
    await conclude();
    t.gateway.queue(narratorJson('Depois do diálogo.'));
    const ok = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: { player_instruction: 'Sigo adiante.' },
    });
    expect(parseSse(ok.body).at(-1)!.event).toBe('done');
    const next = t.gateway.requests.at(-1)!;
    expect(next.userText).toContain(PROSE);
    expect(next.userText).not.toContain('SEGREDO-DO-NPC');
  });

  it('409 sem falas (sugere cancelar), 404 e 409 se já encerrado', async () => {
    expect((await conclude()).statusCode).toBe(409);
    expect((await conclude('nao-existe')).statusCode).toBe(404);
    await converse();
    t.gateway.queue(narratorJson(PROSE));
    expect((await conclude()).statusCode).toBe(200);
    expect((await conclude()).statusCode).toBe(409);
  });

  describe('a página de diálogo', () => {
    let pageId: string;
    beforeEach(async () => {
      await converse();
      t.gateway.queue(narratorJson(PROSE));
      pageId = concludePage(await conclude()).page.id;
    });

    it('edita o texto sem descartar as páginas seguintes', async () => {
      t.repos.pages.append(sessionId, { player_instruction: 'depois', generated_text: 'Página seguinte.' });
      const res = await t.app.inject({ method: 'PUT', url: `/api/narrative/pages/${pageId}`, payload: { generated_text: '— Editado.' } });
      expect(res.statusCode).toBe(200);
      expect(res.json().page).toMatchObject({ kind: 'dialogue', generated_text: '— Editado.' });
      expect(t.repos.pages.listActive(sessionId)).toHaveLength(3);
    });

    it('re-gerar é recusado (409, sugere Refazer diálogo) e nada muda', async () => {
      const res = await t.app.inject({
        method: 'POST',
        url: `/api/narrative/pages/${pageId}/regenerate`,
        payload: { player_instruction: 'x', confirm_truncate: true },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain('Refazer diálogo');
      expect(t.repos.pages.get(pageId)!.generated_text).toBe(PROSE);
    });

    it('some junto com a página (ramificar) — o diálogo concluído não sobra no banco', async () => {
      const first = t.repos.pages.listActive(sessionId)[0]!;
      const res = await t.app.inject({ method: 'POST', url: `/api/narrative/pages/${first.id}/branch`, payload: { confirm_truncate: true } });
      expect(res.statusCode).toBe(200);
      expect(t.repos.pages.get(pageId)).toBeUndefined();
      expect(t.repos.dialogues.get(dialogueId)).toBeUndefined();
    });

    it('some junto com a crônica (excluir sessão)', async () => {
      await t.app.inject({ method: 'DELETE', url: `/api/sessions/${sessionId}` });
      expect(t.repos.dialogues.get(dialogueId)).toBeUndefined();
    });
  });
});

describe('POST /narrative/pages/:id/redo-dialogue (refazer, não destrutivo)', () => {
  let pageId: string;
  const redo = (body: object = {}, id = pageId) => t.app.inject({ method: 'POST', url: `/api/narrative/pages/${id}/redo-dialogue`, payload: body });
  const FIRST_PROSE = 'Elena estreitou os olhos.\n\n— Procuro um mapa.\n\n— Quem pergunta?';
  const SECOND_PROSE = 'O viajante se inclinou.\n\n— Outra abordagem.\n\nElena cerrou o punho.\n\n— Fale logo.';

  beforeEach(async () => {
    t.repos.dialogues.delete(dialogueId);
    const d = t.repos.dialogues.create(sessionId, 'Elena Vance', NPC_PROMPT, { playerName: 'Kira' });
    t.gateway.queue(npcJson('Quem pergunta?'));
    await say('Procuro um mapa.', d.id);
    dialogueId = d.id;
    t.gateway.queue(narratorJson(FIRST_PROSE));
    pageId = concludePage(await conclude(d.id)).page.id;
  });

  it('abre um diálogo ativo com a mesma persona, sem tocar na página', async () => {
    const res = await redo();
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.dialogue).toMatchObject({
      npc_name: 'Elena Vance',
      player_name: 'Kira',
      status: 'active',
      redo_page_id: pageId,
      participants: [{ npc_name: 'Elena Vance', dynamic_system_prompt: NPC_PROMPT }],
    });
    expect(body.messages).toEqual([]);

    const active = t.repos.dialogues.getActive(sessionId)!;
    expect(active.dynamic_system_prompt).toBe(NPC_PROMPT); // a persona é a mesma
    expect(t.repos.pages.get(pageId)!.generated_text).toBe(FIRST_PROSE);
    expect(t.repos.dialogues.get(dialogueId)!.page_id).toBe(pageId); // o diálogo antigo continua ligado
    // com um diálogo ativo, narrar/re-gerar/ramificar/refazer de novo ficam bloqueados
    expect((await redo()).statusCode).toBe(409);
    const detail = (await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json();
    expect(detail.active_dialogue.redo_page_id).toBe(pageId);
  });

  it('pede confirmação quando há páginas seguintes e não cria nada sem ela', async () => {
    t.repos.pages.append(sessionId, { player_instruction: 'depois', generated_text: 'Página seguinte.' });
    const res = await redo();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'truncation_required', pages_to_discard: 1 });
    expect(t.repos.dialogues.getActive(sessionId)).toBeUndefined();
    expect((await redo({ confirm_truncate: true })).statusCode).toBe(201);
    expect(t.repos.pages.listActive(sessionId)).toHaveLength(3); // nada foi descartado ainda
  });

  it('só vale para páginas de diálogo', async () => {
    const narrative = t.repos.pages.listActive(sessionId)[0]!;
    expect((await redo({}, narrative.id)).statusCode).toBe(409);
    expect((await redo({}, 'nao-existe')).statusCode).toBe(404);
  });

  it('descartar o novo diálogo mantém tudo como estava', async () => {
    t.repos.pages.append(sessionId, { player_instruction: 'depois', generated_text: 'Página seguinte.' });
    const opened = (await redo({ confirm_truncate: true })).json();
    t.gateway.queue(npcJson('Outra resposta.'));
    await say('Fala descartada.', opened.dialogue.id);
    const res = await t.app.inject({ method: 'POST', url: `/api/dialogue/${opened.dialogue.id}/cancel` });
    expect(res.statusCode).toBe(204);
    expect(t.repos.dialogues.getActive(sessionId)).toBeUndefined();
    expect(t.repos.pages.listActive(sessionId).map((p) => p.generated_text)).toEqual(['Prosa anterior.', FIRST_PROSE, 'Página seguinte.']);
    expect(t.repos.dialogues.get(dialogueId)!.page_id).toBe(pageId);
  });

  it('encerrar o novo diálogo substitui a página (mesmo número), descarta as seguintes e troca o diálogo da página', async () => {
    t.repos.pages.append(sessionId, { player_instruction: 'depois', generated_text: 'Página seguinte.' });
    const opened = (await redo({ confirm_truncate: true })).json();
    t.gateway.queue(npcJson('Fale logo.'));
    await say('Outra abordagem.', opened.dialogue.id);

    t.gateway.queue(narratorJson(SECOND_PROSE));
    const res = await conclude(opened.dialogue.id);
    expect(res.statusCode).toBe(200);
    expect(concludePage(res)).toMatchObject({ discarded: 1, narration: 'narrated', page: { id: pageId, order_index: 2, kind: 'dialogue' } });
    expect(concludePage(res).page.generated_text).toBe(SECOND_PROSE);
    expect(t.repos.pages.get(pageId)!.player_instruction).toBe('**Kira:** Outra abordagem.\n\n**Elena Vance:** Fale logo.');

    // o contexto da narração é a história ANTES da página refeita (nem a página antiga, nem as seguintes)
    const req = t.gateway.requests.at(-1)!;
    expect(req.userText).toContain('Prosa anterior.');
    expect(req.userText).not.toContain('Elena estreitou os olhos.');
    expect(req.userText).not.toContain('Página seguinte.');

    expect(t.repos.pages.listActive(sessionId)).toHaveLength(2);
    expect(t.repos.dialogues.get(dialogueId)).toBeUndefined(); // o antigo foi substituído
    expect(t.repos.dialogues.getByPage(pageId)!.id).toBe(opened.dialogue.id);
    expect(t.repos.dialogues.getActive(sessionId)).toBeUndefined();
    // e dá para refazer de novo, com a mesma persona
    expect((await redo({})).statusCode).toBe(201);
  });

  it('se a narração do novo diálogo falhar, nada é substituído e o diálogo continua ativo', async () => {
    t.repos.pages.append(sessionId, { player_instruction: 'depois', generated_text: 'Página seguinte.' });
    const opened = (await redo({ confirm_truncate: true })).json();
    t.gateway.queue(npcJson('Fale logo.'));
    await say('Outra abordagem.', opened.dialogue.id);

    const res = await conclude(opened.dialogue.id); // sem resposta do Narrador
    expect(parseSse(res.body).map((e) => e.event)).toContain('error');
    expect(t.repos.pages.listActive(sessionId).map((p) => p.generated_text)).toEqual(['Prosa anterior.', FIRST_PROSE, 'Página seguinte.']);
    expect(t.repos.dialogues.getActive(sessionId)!.id).toBe(opened.dialogue.id);
  });
});

describe('POST /narrative/pages/:id/narrate-dialogue (reprocessar transcrição crua)', () => {
  let rawId: string;
  const narrate = (id = rawId) => t.app.inject({ method: 'POST', url: `/api/narrative/pages/${id}/narrate-dialogue` });
  const RAW = '**Kira:** Procuro um mapa.\n\n**Elena Vance:** Quem pergunta?';
  const NARRATED = 'Elena ergueu os olhos.\n\n— Procuro um mapa, — disse Kira.\n\nElena sorriu de lado.\n\n— Quem pergunta?';

  beforeEach(() => {
    t.repos.dialogues.delete(dialogueId);
    rawId = t.repos.pages.append(sessionId, {
      kind: 'dialogue',
      npc_name: 'Elena Vance',
      raw_dialogue: true,
      player_instruction: null,
      generated_text: RAW,
    }).id;
    t.repos.pages.append(sessionId, { player_instruction: 'depois', generated_text: 'Página seguinte.' });
  });

  it('troca só o texto da página crua por prosa, guardando a transcrição; as páginas seguintes ficam intactas', async () => {
    t.gateway.queue(narratorJson(NARRATED));
    const res = await narrate();
    expect(res.statusCode).toBe(200);
    const body = concludePage(res);
    expect(body).toMatchObject({ discarded: 0, narration: 'narrated', page: { id: rawId, raw_dialogue: false, generated_text: NARRATED } });

    const page = t.repos.pages.get(rawId)!;
    expect(page).toMatchObject({ kind: 'dialogue', raw_dialogue: false, player_instruction: RAW, generated_text: NARRATED });
    expect(page.model_identifier).toBeTruthy();
    expect(t.repos.pages.listActive(sessionId).map((p) => p.generated_text)).toEqual(['Prosa anterior.', NARRATED, 'Página seguinte.']);

    // contexto: a história até a página; as seguintes não entram
    const req = t.gateway.requests.at(-1)!;
    expect(req.userText).toContain('Prosa anterior.');
    expect(req.userText).toContain(RAW);
    expect(req.userText).not.toContain('Página seguinte.');
  });

  it('tenta até 3 vezes; se todas falharem, a página continua crua e nada é alterado', async () => {
    const bad = narratorJson('Elena ergueu os olhos.\n\n— Procuro um mapa.');
    t.gateway.queue(bad, bad, bad);
    const res = await narrate();
    expect(res.statusCode).toBe(200);
    const events = parseSse(res.body).map((e) => e.event);
    expect(events).toContain('error');
    expect(events).not.toContain('page');
    expect(t.gateway.requests).toHaveLength(3);
    expect(t.repos.pages.get(rawId)).toMatchObject({ raw_dialogue: true, generated_text: RAW, player_instruction: null });
    // a trava foi liberada: dá para tentar de novo
    t.gateway.queue(narratorJson(NARRATED));
    expect(concludePage(await narrate())).toMatchObject({ narration: 'narrated' });
  });

  it('recusa páginas narrativas, diálogos já narrados e inexistentes', async () => {
    t.gateway.queue(narratorJson(NARRATED));
    await narrate();
    expect((await narrate()).statusCode).toBe(409); // já narrada
    const narrative = t.repos.pages.listActive(sessionId)[0]!;
    expect((await narrate(narrative.id)).statusCode).toBe(409);
    expect((await narrate('nao-existe')).statusCode).toBe(404);
    expect(t.gateway.requests).toHaveLength(1);
  });

  it('409 com diálogo ativo', async () => {
    t.repos.dialogues.create(sessionId, 'Elena Vance', NPC_PROMPT);
    expect((await narrate()).statusCode).toBe(409);
  });

  it('apaga o áudio antigo (lia a transcrição crua)', async () => {
    t.repos.audio.put(rawId, {
      text_sha256: 'x',
      voice: 'Gacrux',
      model: 'gemini-3.8-flash-tts',
      style: '',
      duration_ms: 1000,
      audio: Buffer.from([1, 2, 3]),
    });
    expect(t.repos.audio.meta(rawId)).toBeDefined();
    t.gateway.queue(narratorJson(NARRATED));
    await narrate();
    expect(t.repos.audio.meta(rawId)).toBeUndefined();
  });
});

describe('player_name no gatilho do Narrador', () => {
  it('é gravado no diálogo criado pelo Narrador (limpo de marcações) e opcional', async () => {
    t.repos.dialogues.delete(dialogueId);
    t.gateway.queue(
      narratorJson('Alguém se aproxima.', {
        activate: true,
        npc_names: ['Encapuzado'],
        player_name: '**Kira**:\n',
      }),
      brainJson('Você é um estranho.'),
    );
    const res = await t.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/narrative/next`, payload: { player_instruction: 'Avanço.' } });
    expect(parseSse(res.body).map((e) => e.event)).toContain('dialogue_trigger');
    expect(t.repos.dialogues.getActive(sessionId)).toMatchObject({ npc_name: 'Encapuzado', player_name: 'Kira' });
  });
});

describe('cancelamento e reconexão', () => {
  it('GET /sessions/:id/dialogue/active devolve o diálogo, os participantes (com cérebro) e as falas', async () => {
    t.repos.dialogues.addMessage(dialogueId, 'player', 'oi');
    t.repos.dialogues.addMessage(dialogueId, 'npc', 'olá');
    const res = await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/dialogue/active` });
    const body = res.json();
    expect(body.dialogue).toMatchObject({
      id: dialogueId,
      npc_name: 'Elena Vance',
      status: 'active',
      participants: [{ npc_name: 'Elena Vance', dynamic_system_prompt: NPC_PROMPT }],
    });
    expect(body.messages.map((m: { content: string }) => m.content)).toEqual(['oi', 'olá']);

    const detail = await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` });
    expect(detail.json().active_dialogue.id).toBe(dialogueId);
    expect(detail.json().active_dialogue.participants).toMatchObject([
      { npc_name: 'Elena Vance', dynamic_system_prompt: NPC_PROMPT },
    ]);
  });

  it('sem diálogo ativo devolve null; sessão inexistente 404', async () => {
    t.repos.dialogues.conclude(dialogueId, t.repos.pages.listAll(sessionId)[0]!.id);
    const res = await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/dialogue/active` });
    expect(res.json()).toEqual({ dialogue: null, messages: [] });
    expect((await t.app.inject({ method: 'GET', url: '/api/sessions/x/dialogue/active' })).statusCode).toBe(404);
  });

  it('cancelar descarta o diálogo sem tocar na história e libera a narração', async () => {
    t.repos.dialogues.addMessage(dialogueId, 'player', 'oi');
    const res = await t.app.inject({ method: 'POST', url: `/api/dialogue/${dialogueId}/cancel` });
    expect(res.statusCode).toBe(204);
    expect(t.repos.dialogues.get(dialogueId)).toBeUndefined();
    expect(t.repos.dialogues.listMessages(dialogueId)).toHaveLength(0);
    expect(t.repos.pages.listAll(sessionId)).toHaveLength(1);
    expect(t.repos.dialogues.getActive(sessionId)).toBeUndefined();
  });
});

describe('concorrência', () => {
  it('rejeita duas mensagens simultâneas no mesmo diálogo', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = withKey(await makeApp());
    const sid = slow.repos.sessions.create({ title: 'x', system_rules: 'r', world_context: '' }).id;
    const did = slow.repos.dialogues.create(sid, 'N', 'p').id;
    const original = slow.gateway.streamGenerate.bind(slow.gateway);
    slow.gateway.streamGenerate = async function* (req) {
      await gate;
      yield* original(req);
    };
    slow.gateway.queue(npcJson('ok'));

    const first = slow.app.inject({ method: 'POST', url: `/api/dialogue/${did}/message`, payload: { message: 'a' } });
    await new Promise((r) => setTimeout(r, 20));
    const second = await slow.app.inject({ method: 'POST', url: `/api/dialogue/${did}/message`, payload: { message: 'b' } });
    expect(second.statusCode).toBe(409);
    release();
    expect((await first).statusCode).toBe(200);
  });
});

// garante que o helper mockGateway com falha mid-stream também degrada bem no diálogo
describe('erros de API no diálogo e streaming turno a turno (SSE)', () => {
  it('erro no meio do stream → 502, fala do jogador preservada e pending_participant_id apontando para o NPC que falhou', async () => {
    const failing = withKey(await makeApp(mockGateway({ failWith: new Error('conexão caiu') })));
    const sid = failing.repos.sessions.create({ title: 'x', system_rules: 'r', world_context: '' }).id;
    const did = failing.repos.dialogues.create(sid, 'N', 'p').id;
    const participantId = failing.repos.dialogues.listParticipants(did)[0]!.id;
    failing.gateway.queue(npcJson('uma resposta razoavelmente longa'));
    const res = await failing.app.inject({
      method: 'POST',
      url: `/api/dialogue/${did}/message`,
      payload: { message: 'oi' },
    });
    expect(res.statusCode).toBe(502);
    const msgs = failing.repos.dialogues.listMessages(did);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ sender: 'player', content: 'oi' });
    expect(failing.repos.dialogues.get(did)!.pending_participant_id).toBe(participantId);
  });

  it('transmite eventos SSE turno a turno (player_turn, status, npc_turn, done) e retoma do 2º NPC quando só ele falha', async () => {
    t.repos.dialogues.delete(dialogueId);
    const multi = t.repos.dialogues.create(sessionId, 'Elena', 'P1', {
      playerName: 'Kira',
      participants: [
        { npc_name: 'Elena', dynamic_system_prompt: 'P1' },
        { npc_name: 'Guarda', dynamic_system_prompt: 'P2' },
      ],
    });
    const guardaId = t.repos.dialogues.listParticipants(multi.id)[1]!.id;

    // 1ª tentativa via SSE: Elena responde, mas Guarda devolve JSON inválido
    t.gateway.queue(npcJson('Eu falei primeiro.'), 'json quebrado');
    const sseFail = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${multi.id}/message`,
      headers: { accept: 'text/event-stream' },
      payload: { message: 'Falem os dois.' },
    });
    expect(sseFail.statusCode).toBe(200);
    const failEvents = parseSse(sseFail.body);
    expect(failEvents.map((e) => e.event)).toEqual(['player_turn', 'status', 'npc_turn', 'status', 'error']);
    expect(failEvents[0]!.data.message).toMatchObject({ sender: 'player', content: 'Falem os dois.' });
    expect(failEvents[2]!.data.message).toMatchObject({ sender: 'npc', speaker_name: 'Elena', content: 'Eu falei primeiro.' });
    expect(failEvents[4]!.data).toMatchObject({
      pending_participant_id: guardaId,
      pending_npc_name: 'Guarda',
    });

    // Tanto a fala do jogador quanto a fala de Elena já estão gravadas no banco
    expect(t.repos.dialogues.listMessages(multi.id)).toHaveLength(2);
    expect(t.repos.dialogues.get(multi.id)!.pending_participant_id).toBe(guardaId);

    // 2ª tentativa com retry_pending via SSE: retoma diretamente do Guarda, sem chamar Elena de novo
    const reqsBeforeRetry = t.gateway.requests.length;
    t.gateway.queue(npcJson('Agora é minha vez.', true));
    const sseRetry = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${multi.id}/message`,
      headers: { accept: 'text/event-stream' },
      payload: { retry_pending: true },
    });
    expect(sseRetry.statusCode).toBe(200);
    expect(t.gateway.requests.length).toBe(reqsBeforeRetry + 1);
    const retryEvents = parseSse(sseRetry.body);
    expect(retryEvents.map((e) => e.event)).toEqual(['status', 'npc_turn', 'done']);
    expect(retryEvents[1]!.data.message).toMatchObject({
      sender: 'npc',
      speaker_name: 'Guarda',
      content: 'Agora é minha vez.',
    });
    expect(retryEvents[2]!.data).toMatchObject({ npc_wants_to_end: true });
    expect(t.repos.dialogues.listMessages(multi.id)).toHaveLength(3);
    expect(t.repos.dialogues.get(multi.id)!.pending_participant_id).toBeNull();
  });
});

describe('diálogo multi-NPC e edição do cérebro', () => {
  it('executa rodada sequencial entre múltiplos NPCs, isolando o cérebro de cada um e passando o histórico da rodada', async () => {
    t.repos.dialogues.delete(dialogueId);
    const multi = t.repos.dialogues.create(sessionId, 'Elena Vance', 'SEGREDO-ELENA', {
      playerName: 'Kira',
      participants: [
        { npc_name: 'Elena Vance', dynamic_system_prompt: 'SEGREDO-ELENA' },
        { npc_name: 'Guarda Real', dynamic_system_prompt: 'SEGREDO-GUARDA' },
      ],
    });
    expect(multi.npc_name).toBe('Elena Vance e Guarda Real');

    t.gateway.queue(npcJson('Eu não confio nela.'), npcJson('Alto lá, vocês dois!'));
    const res = await say('Precisamos conversar.', multi.id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.player_message).toMatchObject({ sender: 'player', content: 'Precisamos conversar.' });
    expect(body.npc_messages).toHaveLength(2);
    expect(body.npc_messages[0]).toMatchObject({ sender: 'npc', speaker_name: 'Elena Vance', content: 'Eu não confio nela.' });
    expect(body.npc_messages[1]).toMatchObject({ sender: 'npc', speaker_name: 'Guarda Real', content: 'Alto lá, vocês dois!' });

    // O primeiro NPC vê seu próprio segredo mas não o do segundo; o segundo vê a fala que o primeiro acabou de dar
    const reqElena = t.gateway.requests[0]!;
    const reqGuarda = t.gateway.requests[1]!;
    expect(reqElena.systemInstruction).toContain('SEGREDO-ELENA');
    expect(reqElena.systemInstruction).not.toContain('SEGREDO-GUARDA');
    expect(reqGuarda.systemInstruction).toContain('SEGREDO-GUARDA');
    expect(reqGuarda.systemInstruction).not.toContain('SEGREDO-ELENA');
    expect(reqGuarda.userText).toContain('Kira: Precisamos conversar.');
    expect(reqGuarda.userText).toContain('Elena Vance: Eu não confio nela.');
  });

  it('permite que um NPC pule seu turno (pass_turn: true), mas garante que ao menos um NPC responda na rodada', async () => {
    t.repos.dialogues.delete(dialogueId);
    const multi = t.repos.dialogues.create(sessionId, 'Elena', 'P1', {
      playerName: 'Kira',
      participants: [
        { npc_name: 'Elena', dynamic_system_prompt: 'P1' },
        { npc_name: 'Guarda', dynamic_system_prompt: 'P2' },
      ],
    });

    // Elena pula a vez; Guarda (último quando ninguém falou ainda) é obrigado a responder
    t.gateway.queue(JSON.stringify({ pass_turn: true, reply: '', end_conversation: false }), npcJson('Fale comigo, forasteira.'));
    const res = await say('Guarda, abra o portão.', multi.id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.npc_messages).toHaveLength(1);
    expect(body.npc_messages[0]).toMatchObject({ speaker_name: 'Guarda', content: 'Fale comigo, forasteira.' });
    // O segundo pedido não permitia pass_turn pois Elena já havia pulado
    expect(t.gateway.requests[1]!.systemInstruction).toContain('Nesta rodada você deve responder');
  });

  it('permite que o jogador passe a vez (pass_turn: true) para ouvir os NPCs conversarem entre si', async () => {
    t.repos.dialogues.delete(dialogueId);
    const multi = t.repos.dialogues.create(sessionId, 'Elena', 'P1', {
      playerName: 'Kira',
      participants: [
        { npc_name: 'Elena', dynamic_system_prompt: 'P1' },
        { npc_name: 'Guarda', dynamic_system_prompt: 'P2' },
      ],
    });
    t.gateway.queue(npcJson('Você viu aquilo, Guarda?'), npcJson('Vi sim, Elena.'));
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${multi.id}/message`,
      payload: { pass_turn: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.player_message).toBeNull();
    expect(body.npc_messages.map((m: { speaker_name: string; content: string }) => `${m.speaker_name}: ${m.content}`)).toEqual([
      'Elena: Você viu aquilo, Guarda?',
      'Guarda: Vi sim, Elena.',
    ]);
  });

  it('adiciona, edita o cérebro/nome, gera cérebro com IA e remove participantes durante o diálogo', async () => {
    const activeRes = await t.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/dialogue/active` });
    const p1 = activeRes.json().dialogue.participants[0]!;

    // Não permite remover quando só há 1 participante
    const delFail = await t.app.inject({
      method: 'DELETE',
      url: `/api/dialogue/${dialogueId}/participants/${p1.id}`,
    });
    expect(delFail.statusCode).toBe(409);

    // Gera cérebro com IA para um novo NPC
    t.gateway.queue(JSON.stringify({ dynamic_system_prompt: 'Você é o Taberneiro rabugento.' }));
    const genRes = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${dialogueId}/participants/generate-brain`,
      payload: { npc_name: 'Taberneiro', hint: 'Desconfiado' },
    });
    expect(genRes.statusCode).toBe(200);
    expect(genRes.json()).toEqual({ dynamic_system_prompt: 'Você é o Taberneiro rabugento.' });

    // Adiciona o segundo participante
    const addRes = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${dialogueId}/participants`,
      payload: { npc_name: 'Taberneiro', dynamic_system_prompt: 'Você é o Taberneiro rabugento.' },
    });
    expect(addRes.statusCode).toBe(201);
    const p2 = addRes.json().participant;
    expect(addRes.json().dialogue.npc_name).toBe('Elena Vance e Taberneiro');

    // Edita o cérebro e o nome do primeiro participante (e atualiza falas anteriores dele)
    t.repos.dialogues.addMessage(dialogueId, 'npc', 'Fala antiga.', 'Elena Vance');
    const editRes = await t.app.inject({
      method: 'PUT',
      url: `/api/dialogue/${dialogueId}/participants/${p1.id}`,
      payload: { npc_name: 'Lady Elena', dynamic_system_prompt: 'NOVO-CEREBRO-ELENA' },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().participant).toMatchObject({ npc_name: 'Lady Elena', dynamic_system_prompt: 'NOVO-CEREBRO-ELENA' });
    expect(editRes.json().dialogue.npc_name).toBe('Lady Elena e Taberneiro');
    expect(editRes.json().messages[0].speaker_name).toBe('Lady Elena');

    // Remove o segundo participante
    const delOk = await t.app.inject({
      method: 'DELETE',
      url: `/api/dialogue/${dialogueId}/participants/${p2.id}`,
    });
    expect(delOk.statusCode).toBe(200);
    expect(delOk.json().dialogue.npc_name).toBe('Lady Elena');
    expect(delOk.json().dialogue.participants).toHaveLength(1);
  });

  it('o gatilho do Narrador aceita npc_names com múltiplos NPCs e POST /dialogue/:id/prepare-brains gera o cérebro (6 pilares) de cada um com direção autoral', async () => {
    t.repos.dialogues.delete(dialogueId);
    t.gateway.queue(
      narratorJson('Os dois se aproximam da mesa.', {
        activate: true,
        player_name: 'Kira',
        npc_names: ['Elena', 'Marcus'],
      }),
    );
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/narrative/next`,
      payload: { player_instruction: 'Sento à mesa.' },
    });
    const events = parseSse(res.body);
    expect(events.map((e) => e.event)).toContain('dialogue_trigger');
    expect(t.gateway.requests).toHaveLength(1);

    const active = t.repos.dialogues.getActive(sessionId)!;
    expect(active.npc_name).toBe('Elena e Marcus');
    expect(t.repos.dialogues.listParticipants(active.id)).toMatchObject([
      { npc_name: 'Elena', dynamic_system_prompt: '', order_index: 1 },
      { npc_name: 'Marcus', dynamic_system_prompt: '', order_index: 2 },
    ]);

    // Tentar enviar fala antes de gerar os cérebros retorna 409
    const earlyMsg = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${active.id}/message`,
      payload: { message: 'Olá!' },
    });
    expect(earlyMsg.statusCode).toBe(409);

    // Prepara os cérebros com Direção Autoral individual para cada participante
    t.gateway.queue(brainJson('Persona 1 gerada para Elena'), brainJson('Persona 2 gerada para Marcus'));
    const prep = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${active.id}/prepare-brains`,
      payload: {
        participants: [
          { npc_name: 'Elena', hint: 'Ofereça suco ao Marcus no meio da conversa.' },
          { npc_name: 'Marcus', hint: 'Prove o suco, diga que tem gosto estranho e jogue fora.' },
        ],
      },
    });
    expect(prep.statusCode).toBe(200);

    // 1 chamada ao Narrador + 2 chamadas separadas ao buildNpcBrainRequest
    expect(t.gateway.requests).toHaveLength(3);
    expect(t.gateway.requests[1]!.userText).toContain('Ofereça suco ao Marcus no meio da conversa.');
    expect(t.gateway.requests[2]!.userText).toContain('Prove o suco, diga que tem gosto estranho e jogue fora.');
    for (const req of [t.gateway.requests[1]!, t.gateway.requests[2]!]) {
      expect(req.userText).toContain('Os dois se aproximam da mesa.');
      expect(req.userText).toContain('1. Identidade e Voz:');
      expect(req.userText).toContain('2. Postura e Emoção Atual:');
      expect(req.userText).toContain('3. Intenção ou Interesse na Cena:');
      expect(req.userText).toContain('4. Segredos e Linhas Vermelhas:');
      expect(req.userText).toContain('5. Conhecimento e Opinião sobre os Presentes:');
      expect(req.userText).toContain('6. Conhecimento e Opinião sobre assuntos recentes do local/ambiente');
      expect(req.userText).toContain('ISOLAMENTO EPISTÊMICO');
      expect(req.userText).not.toContain('o que não tem como saber');
    }

    expect(t.repos.dialogues.listParticipants(active.id)).toMatchObject([
      { npc_name: 'Elena', dynamic_system_prompt: 'Persona 1 gerada para Elena', order_index: 1 },
      { npc_name: 'Marcus', dynamic_system_prompt: 'Persona 2 gerada para Marcus', order_index: 2 },
    ]);
  });

  it('POST /participants/edit-brain envia o cérebro atual, o histórico da conversa até agora e a nova direção autoral', async () => {
    t.gateway.queue(npcJson('Não sei de nada sobre a chave.'));
    await say('Onde está a chave do porão?');

    t.gateway.queue(brainJson('Cérebro editado: mantém voz ríspida, agora desconfia do jogador e decide revelar a pista.'));
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${dialogueId}/participants/edit-brain`,
      payload: {
        npc_name: 'Elena Vance',
        current_brain: '1. Identidade e Voz: taverneira ríspida com tique de limpar o balcão.',
        hint: 'Agora ela percebe que o jogador sabe demais e decide entregar a pista.',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().dynamic_system_prompt).toContain('Cérebro editado:');

    const lastReq = t.gateway.requests.at(-1)!;
    expect(lastReq.userText).toContain('# CÉREBRO ATUAL DO PERSONAGEM "Elena Vance"');
    expect(lastReq.userText).toContain('taverneira ríspida com tique de limpar o balcão.');
    expect(lastReq.userText).toContain('# FALAS DA CENA ATÉ AGORA');
    expect(lastReq.userText).toContain('Onde está a chave do porão?');
    expect(lastReq.userText).toContain('Não sei de nada sobre a chave.');
    expect(lastReq.userText).toContain('Agora ela percebe que o jogador sabe demais e decide entregar a pista.');
    expect(lastReq.userText).toContain('sem mexer onde não há alterações');
    expect(lastReq.userText).toContain('atualizar o texto do cérebro existente, e não reescrevê-lo do zero');
    // Não envia o restante da história nem a explicação dos 6 pilares
    expect(lastReq.userText).not.toContain('# CONTEXTO DO MUNDO');
    expect(lastReq.userText).not.toContain('# CORPUS NARRATIVO');
    expect(lastReq.userText).not.toContain('ISOLAMENTO EPISTÊMICO');

    // current_brain vazio retorna 400
    const bad = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${dialogueId}/participants/edit-brain`,
      payload: { npc_name: 'Elena Vance', current_brain: '   ' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('POST /api/sessions/:id/dialogue/start exige >= 1 página, reaproveita último player_name e permite atualizar em prepare-brains', async () => {
    const emptySession = t.repos.sessions.create({
      title: 'Crônica Vazia',
      system_rules: 'Regras.',
      world_context: 'Mundo.',
    });
    // 0 páginas -> 409
    const denied = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${emptySession.id}/dialogue/start`,
      payload: {},
    });
    expect(denied.statusCode).toBe(409);

    // Adiciona 1 página e um diálogo anterior já concluído com player_name = 'Alric'
    const p1 = t.repos.pages.append(emptySession.id, {
      player_instruction: 'Abertura',
      generated_text: 'Alric entrou no salão.',
    });
    const prev = t.repos.dialogues.create(emptySession.id, 'Elena', 'Persona.', { playerName: 'Alric' });
    t.repos.dialogues.conclude(prev.id, p1.id);

    // Inicia diálogo manual -> reaproveita 'Alric'
    const started = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${emptySession.id}/dialogue/start`,
      payload: {},
    });
    expect(started.statusCode).toBe(201);
    const body = started.json();
    expect(body.dialogue.player_name).toBe('Alric');
    expect(body.dialogue.participants).toHaveLength(1);
    expect(body.dialogue.participants[0].dynamic_system_prompt).toBe('');

    // Prepara cérebros alterando player_name para 'Alric Dakeen'
    t.gateway.queue(brainJson('Cérebro do Guarda'));
    const prep = await t.app.inject({
      method: 'POST',
      url: `/api/dialogue/${body.dialogue.id}/prepare-brains`,
      payload: {
        player_name: 'Alric Dakeen',
        participants: [{ npc_name: 'Guarda', hint: 'Suspeita de invasores.' }],
      },
    });
    expect(prep.statusCode).toBe(200);
    expect(prep.json().dialogue.player_name).toBe('Alric Dakeen');
    expect(prep.json().dialogue.npc_name).toBe('Guarda');
    expect(t.gateway.requests.at(-1)!.userText).toContain('Alric Dakeen');
  });
});
