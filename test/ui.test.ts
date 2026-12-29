// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { createRepositories } from '../src/db/index.js';
import { buildApp } from '../src/server.js';
import { brainJson, FAKE_KEY, mockGateway, narratorJson, npcJson, type MockGateway } from './helpers.js';

/**
 * Teste de integração da UI: o bundle real do cliente roda no jsdom contra o servidor Fastify
 * verdadeiro (SQLite em memória + Gemini mockado), numa porta efêmera de loopback.
 */
const realFetch = globalThis.fetch;
const INDEX = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8');

let app: Awaited<ReturnType<typeof buildApp>>;
let gateway: MockGateway;

async function waitFor<T>(fn: () => T | null | undefined | false, what: string, timeout = 4000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`Tempo esgotado esperando: ${what}\nDOM: ${document.body.textContent?.slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const buttons = () => Array.from(document.querySelectorAll('button'));
const button = (label: string | RegExp) => {
  const all = buttons();
  const match = (s: string) => (typeof label === 'string' ? s === label : label.test(s));
  return all.find((b) => match(b.textContent ?? '')) ?? all.find((b) => match(b.getAttribute('aria-label') ?? ''));
};
const byLabel = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
/** Abre um menu de ícone (tema/modo) e escolhe uma opção pelo texto. */
function chooseOption(control: string, option: string): void {
  click(byLabel(control)!);
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((i) => i.textContent === option);
  if (!item) throw new Error(`Opção não encontrada: ${option}`);
  click(item);
}
const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const text = () => document.body.textContent ?? '';

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Cada `boot` reimporta o cliente (`vi.resetModules`) e a instância anterior continuaria ouvindo
 * `hashchange`/`keydown` da mesma janela, abrindo quadros duplicados. Guarda os ouvintes para
 * removê-los antes de subir a próxima instância.
 */
const windowListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
const addWindowListener = window.addEventListener.bind(window) as typeof window.addEventListener;
window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
  if (type === 'hashchange' || type === 'keydown') windowListeners.push([type, listener]);
  addWindowListener(type, listener, options);
}) as typeof window.addEventListener;

async function boot(opts: {
  withKey: boolean;
  hash?: string;
  seed?: (repos: ReturnType<typeof createRepositories>) => string | void;
}): Promise<void> {
  for (const [type, listener] of windowListeners.splice(0)) window.removeEventListener(type, listener);

  gateway = mockGateway();
  const repos = createRepositories(openDatabase(':memory:'));
  if (opts.withKey) repos.settings.set('gemini_api_key', FAKE_KEY);
  const seededHash = opts.seed?.(repos);
  app = await buildApp(loadConfig({ PUBLIC_DIR: '/inexistente' }), { repos, gatewayFactory: () => gateway });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  globalThis.fetch = ((url: string, init?: RequestInit) => realFetch(base + url, init)) as typeof fetch;

  document.documentElement.className = '';
  document.body.innerHTML = INDEX.slice(INDEX.indexOf('<body'), INDEX.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '').replace(/^<body[^>]*>/, '');
  location.hash = seededHash ?? opts.hash ?? '#/';
  // O jsdom despacha `hashchange` de forma assíncrona: deixa o evento pendente passar antes de
  // registrar o roteador desta instância, senão ele re-renderizaria a tela no meio do teste.
  await new Promise((r) => setTimeout(r, 30));
  vi.resetModules();
  await import('../client/main');
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await app?.close();
});

/** Abre a tela de título e o quadro "Nova Crônica" (rota `#/nova`). */
async function openNewChronicleFrame(withKey = true): Promise<void> {
  await boot({ withKey, hash: '#/nova' });
  await waitFor(() => document.querySelector('[role="dialog"] input[aria-label="Título da crônica"]'), 'quadro Nova Crônica');
}

const menuItem = (label: string) => Array.from(document.querySelectorAll<HTMLElement>('.title-menu-item')).find((i) => i.textContent === label);

describe('UI — tela inicial', () => {
  it('mostra logo (SVG), legenda e o menu Continuar / Nova Crônica / Opções, no tema Srcery sem persistir', async () => {
    await boot({ withKey: true });
    await waitFor(() => document.querySelector('.title-menu'), 'menu');
    const logo = document.querySelector<HTMLImageElement>('h1 img.title-logo')!;
    expect(logo.getAttribute('src')).toBe('/logo.svg');
    expect(logo.alt).toBe('Chronicler Engine');
    expect(document.querySelector('h1 picture source')!.getAttribute('srcset')).toBe('/logo-stacked.svg');
    expect(text()).toContain('Escreva a sua crônica com um Narrador de IA.');
    expect(Array.from(document.querySelectorAll('.title-menu-item')).map((i) => i.textContent)).toEqual(['Continuar', 'Nova Crônica', 'Opções']);
    expect(document.documentElement.classList.contains('theme-srcery')).toBe(true);
    expect(document.documentElement.classList.contains('mode-dark')).toBe(true);
    expect(localStorage.getItem('chronicler.theme')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('.title-notice')!.hasAttribute('hidden')).toBe(true);
  });

  it('sem chave avisa e pulsa em Opções; sem crônicas o Continuar fica desabilitado', async () => {
    await boot({ withKey: false });
    await waitFor(() => document.querySelector('.title-menu'), 'menu');
    expect(menuItem('Opções')!.classList.contains('is-pulsing')).toBe(true);
    const notice = document.querySelector('.title-notice')!;
    expect(notice.hasAttribute('hidden')).toBe(false);
    expect(notice.textContent).toContain('Opções');
    const cont = menuItem('Continuar')!;
    expect(cont.getAttribute('aria-disabled')).toBe('true');
    click(cont);
    expect(location.hash).toBe('#/');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('Nova Crônica abre o quadro sobreposto; Esc e Fechar o dispensam voltando ao menu', async () => {
    await boot({ withKey: true });
    await waitFor(() => document.querySelector('.title-menu'), 'menu');
    click(menuItem('Nova Crônica')!);
    await waitFor(() => document.querySelector('[role="dialog"] input[aria-label="Título da crônica"]'), 'quadro');
    expect(location.hash).toBe('#/nova');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !document.querySelector('[role="dialog"]'), 'quadro fechado');
    await waitFor(() => location.hash === '#/', 'voltou ao menu');

    click(menuItem('Nova Crônica')!);
    await waitFor(() => document.querySelector('[role="dialog"]'), 'quadro de novo');
    click(byLabel('Fechar')!);
    await waitFor(() => !document.querySelector('[role="dialog"]'), 'fechado pelo botão');
    await waitFor(() => location.hash === '#/', 'menu de novo');
  });

  it('Continuar lista as crônicas, abre uma e permite excluir com confirmação', async () => {
    await openNewChronicleFrame();
    type(document.querySelector<HTMLInputElement>('input[aria-label="Título da crônica"]')!, 'Primeira');
    document.querySelector('[role="dialog"] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => location.hash.startsWith('#/s/'), 'sessão criada');
    const id = location.hash.slice(4);
    await waitFor(() => text().includes('O Tome está em branco'), 'sessão aberta');

    location.hash = '#/';
    await waitFor(() => document.querySelector('.title-menu'), 'menu');
    expect(menuItem('Continuar')!.getAttribute('aria-disabled')).toBe('false');
    click(menuItem('Continuar')!);
    const link = await waitFor(() => document.querySelector<HTMLAnchorElement>('[role="dialog"] a[href^="#/s/"]'), 'lista');
    expect(link.textContent).toBe('Primeira');
    expect(link.getAttribute('href')).toBe(`#/s/${id}`);

    click(byLabel('Excluir Primeira')!);
    const confirm = await waitFor(
      () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((b) => b.textContent === 'Excluir' && b.closest('[role="dialog"]')!.textContent!.includes('Excluir crônica')),
      'confirmar',
    );
    click(confirm);
    await waitFor(() => text().includes('Nenhuma crônica ainda'), 'lista vazia');
  });

  it('a página Opções reúne a conexão com o Gemini e a narração por voz', async () => {
    await boot({ withKey: true, hash: '#/opcoes' });
    await waitFor(() => document.querySelector('.options-screen'), 'opções');
    await waitFor(() => document.querySelector('select[aria-label="Modelo padrão global"]'), 'seletor de modelo');
    expect(text()).toContain('Conexão com o Gemini');
    expect(text()).toContain('Narração por voz');
    expect(byLabel('Voltar ao menu inicial')!.getAttribute('href')).toBe('#/');
    expect(document.documentElement.classList.contains('theme-srcery')).toBe(true);
  });

  it('não gera rolagem horizontal no celular: grades de 1 coluna e filhos com min-w-0', async () => {
    await openNewChronicleFrame();
    // Sem `grid-cols-*` explícito a coluna implícita é `auto` e cresce com a <option> mais longa.
    const grids = Array.from(document.querySelectorAll('[role="dialog"] .grid'));
    expect(grids.length).toBeGreaterThanOrEqual(1);
    for (const g of grids) expect(g.className).toMatch(/\bgrid-cols-1\b/);
    for (const g of grids) for (const child of Array.from(g.children)) expect(child.className).toMatch(/\bmin-w-0\b/);
    for (const f of Array.from(document.querySelectorAll('[role="dialog"] select, [role="dialog"] input:not([type=checkbox]), [role="dialog"] textarea'))) {
      expect(f.className).toMatch(/\binput\b/); // `.input` aplica w-full min-w-0 max-w-full
    }
  });

  it('pede a chave nas Opções, valida, lista só modelos de texto e cria uma sessão', async () => {
    await boot({ withKey: false, hash: '#/opcoes' });
    const input = await waitFor(() => document.querySelector<HTMLInputElement>('input[type=password]'), 'campo da chave');
    type(input, FAKE_KEY);
    click(await waitFor(() => button('Validar e salvar'), 'botão validar'));

    await waitFor(() => text().includes('Chave da API do Gemini configurada'), 'chave configurada');
    const select = await waitFor(() => document.querySelector<HTMLSelectElement>('select[aria-label="Modelo padrão global"]'), 'seletor de modelo');
    const labels = Array.from(select.options).map((o) => o.textContent ?? '');
    expect(labels.some((l) => l.includes('gemini-4-helium'))).toBe(true);
    expect(labels.some((l) => /gemini-2\.5|image|tts/i.test(l))).toBe(false);

    location.hash = '#/nova';
    type(await waitFor(() => document.querySelector<HTMLInputElement>('input[aria-label="Título da crônica"]'), 'quadro nova'), 'A Queda de Valdoria');
    document.querySelector('[role="dialog"] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => location.hash.startsWith('#/s/'), 'navegação para a sessão');
    await waitFor(() => text().includes('O Tome está em branco'), 'tome vazio');
    expect(document.title).toContain('A Queda de Valdoria');
    expect(document.documentElement.classList.contains('theme-srcery')).toBe(false);
  });
});

describe('UI — sessão', () => {
  async function openNewSession(): Promise<string> {
    await boot({ withKey: true, hash: '#/nova' });
    await waitFor(() => document.querySelector('[role="dialog"] input[aria-label="Título da crônica"]'), 'home');
    type(document.querySelector<HTMLInputElement>('input[aria-label="Título da crônica"]')!, 'Teste');
    (document.querySelector<HTMLSelectElement>('select[aria-label="Tema"]')!).value = 'cyberpunk';
    document.querySelector('[role="dialog"] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => location.hash.startsWith('#/s/') && text().includes('O Tome está em branco'), 'sessão aberta');
    return location.hash.slice(4);
  }

  async function send(msg: string, label: string | RegExp = 'Enviar'): Promise<void> {
    const ta = await waitFor(() => document.querySelector<HTMLTextAreaElement>('footer textarea:not([disabled])'), 'doca habilitada');
    type(ta, msg);
    click(await waitFor(() => button(label), `botão ${String(label)}`));
  }

  it('narra, edita, re-gera descartando posteriores, e mostra o HP', async () => {
    await openNewSession();
    await waitFor(() => text().includes('HP'), 'barra de HP');

    gateway.queue(narratorJson('A porta rangeu.\n\nUma sombra cruzou o corredor.'));
    await send('Abro a porta');
    await waitFor(() => document.querySelectorAll('.prose-tome p').length === 2, 'primeira página persistida');
    expect(text()).toContain('A porta rangeu.');
    expect(document.documentElement.classList.contains('theme-cyberpunk')).toBe(true);
    await waitFor(() => /\d+% — /.test(text()), 'HP calculado');

    gateway.queue(narratorJson('O silêncio voltou.'));
    await send('Espero');
    await waitFor(
      () => text().includes('O silêncio voltou.') && document.querySelectorAll('section[data-page-id]').length === 2,
      'segunda página',
    );
    expect(document.querySelectorAll('section[data-page-id]').length).toBe(2);

    // Cada página é um cartão separado, numerado de forma absoluta, com 5 ações (ouvir, reproduzir a partir daqui, editar texto, editar prompt, ramificar) só em ícone sempre visíveis.
    const cards = Array.from(document.querySelectorAll<HTMLElement>('section.page-card[data-page-id]'));
    expect(cards.map((c) => c.querySelector('.page-card-title')?.textContent)).toEqual(['Página 1', 'Página 2']);
    for (const card of cards) {
      const actions = Array.from(card.querySelectorAll<HTMLButtonElement>('.page-card-actions button.page-action'));
      expect(actions.map((b) => b.getAttribute('aria-label'))).toEqual(['Ouvir esta página', 'Reproduzir a partir daqui', 'Editar texto da página', 'Editar prompt e re-gerar', 'Ramificar a partir desta página']);
      for (const b of actions) {
        expect(b.textContent).toBe(''); // só ícone
        expect(b.querySelectorAll('svg').length).toBe(1); // um único ícone por ação
        expect(b.getAttribute('data-tip')).toBeTruthy(); // tooltip
        expect(b.className).not.toMatch(/opacity-0|md:opacity-0|group-hover/); // nunca depende de hover
      }
    }
    const icons = Array.from(cards[0]!.querySelectorAll('.page-card-actions .page-action svg')).map((s) => s.innerHTML);
    expect(new Set(icons).size).toBe(5); // glifos distintos
    // O menu "Opções do áudio" só existe com áudio pronto: sem áudio fica escondido (fora do rodapé visível).
    for (const c of cards) expect(c.querySelector('.page-action-menu')!.parentElement!.classList.contains('hidden')).toBe(true);
    expect(cards[0]!.querySelector<HTMLButtonElement>('[aria-label="Ramificar a partir desta página"]')!.disabled).toBe(false);
    expect(cards[1]!.querySelector<HTMLButtonElement>('[aria-label="Ramificar a partir desta página"]')!.disabled).toBe(true); // última página
    expect(cards[0]!.querySelector('.drop-cap')).not.toBeNull();
    expect(cards[1]!.querySelector('.drop-cap')).toBeNull();

    // Edição manual da primeira página preserva a segunda.
    click(byLabel('Editar texto da página')!);
    const editor = await waitFor(() => document.querySelector<HTMLTextAreaElement>('section[data-page-id] textarea'), 'editor');
    type(editor, 'A porta gemeu.');
    click(await waitFor(() => button('Salvar edição'), 'salvar edição'));
    await waitFor(() => text().includes('A porta gemeu.'), 'texto editado');
    expect(text()).toContain('O silêncio voltou.');

    // Re-geração da primeira página avisa e descarta a segunda.
    click(byLabel('Editar prompt e re-gerar')!);
    const modalTa = await waitFor(() => document.querySelector<HTMLTextAreaElement>('[role=dialog] textarea'), 'modal');
    expect(modalTa.value).toBe('Abro a porta');
    expect(text()).toContain('descarta definitivamente a página seguinte');
    gateway.queue(narratorJson('A porta explodiu.'));
    click(button(/Re-gerar e descartar 1/)!);
    await waitFor(() => text().includes('A porta explodiu.') && !text().includes('O silêncio voltou.'), 'página regerada e posterior descartada');
    expect(document.querySelectorAll('section[data-page-id]').length).toBe(1);
  });

  it('conduz um diálogo com NPC do gatilho até virar uma página de prosa com as falas literais', async () => {
    await openNewSession();
    gateway.queue(
      narratorJson('Um mercador surge.', { activate: true, npc_names: ['Mercador'], player_name: 'Aldric' }),
      brainJson('Você é um mercador astuto.'),
    );
    await send('Entro na feira');
    await waitFor(() => button('Gerar cérebros e iniciar diálogo'), 'preparação de direção autoral');
    click(button('Gerar cérebros e iniciar diálogo')!);
    await waitFor(() => !!button('Encerrar diálogo') && text().includes('Diálogo — Mercador'), 'modo diálogo');

    gateway.queue(npcJson('Olá, viajante!', true));
    await send('Bom dia', 'Falar');
    await waitFor(() => text().includes('Mercador: Olá, viajante!'), 'resposta do NPC');
    expect(text()).toContain('Aldric: Bom dia'); // rótulo do jogador inferido pelo Narrador
    expect(text()).toContain('Mercador deseja encerrar a conversa.');
    expect(button('Compactar Crônica')!.disabled).toBe(true);

    // Encerrar chama o Narrador: ele escreve a prosa em volta das falas, que ficam literais.
    const callsBefore = gateway.requests.length;
    gateway.queue(narratorJson('O mercador abriu um sorriso.\n\n— Bom dia, — disse Aldric.\n\n— Olá, viajante! — saudou o mercador.'));
    click(button('Encerrar diálogo')!);
    await waitFor(() => document.querySelectorAll('section.page-card[data-page-id]').length === 2 && !button('Encerrar diálogo'), 'diálogo encerrado');
    expect(gateway.requests.length).toBe(callsBefore + 1);
    expect(gateway.requests.at(-1)!.userText).toContain('**Aldric:** Bom dia');

    const card = document.querySelectorAll<HTMLElement>('section.page-card[data-page-id]')[1]!;
    expect(card.querySelector('.page-card-title')!.textContent).toBe('Página 2');
    expect(card.querySelector('[data-badge="dialogue"]')!.textContent).toBe('Diálogo com Mercador');
    expect(card.querySelectorAll('.dialogue-speaker')).toHaveLength(0); // página narrada: sem rótulos de falante
    expect(card.textContent).toContain('— Olá, viajante!');
    // A ação "editar prompt" vira "Refazer diálogo" (glifo próprio) nas páginas de diálogo; "Narrar diálogo" só nas cruas.
    const labels = Array.from(card.querySelectorAll('.page-card-actions button.page-action')).map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual(['Ouvir esta página', 'Reproduzir a partir daqui', 'Editar texto da página', 'Refazer diálogo', 'Ramificar a partir desta página']);
    const first = document.querySelector('section.page-card[data-page-index="1"]')!;
    expect(first.querySelector('[data-badge]')).toBeNull();
    expect(first.querySelector('[aria-label="Editar prompt e re-gerar"]')).not.toBeNull();
    expect(first.querySelector('[aria-label="Refazer diálogo"]')).toBeNull();
    expect(first.querySelector('[aria-label="Narrar diálogo"]')).toBeNull();
  });

  it('se o Narrador não mantém as falas em 3 tentativas, grava a transcrição crua; “Narrar diálogo” reprocessa sem tocar nas seguintes', async () => {
    await openNewSession();
    gateway.queue(
      narratorJson('Um mercador surge.', { activate: true, npc_names: ['Mercador'], player_name: 'Aldric' }),
      brainJson('Você é um mercador astuto.'),
    );
    await send('Entro na feira');
    await waitFor(() => button('Gerar cérebros e iniciar diálogo'), 'preparação de direção autoral');
    click(button('Gerar cérebros e iniciar diálogo')!);
    await waitFor(() => !!button('Encerrar diálogo') && text().includes('Diálogo — Mercador'), 'modo diálogo');
    gateway.queue(npcJson('Olá, viajante!', false));
    await send('Bom dia', 'Falar');
    await waitFor(() => text().includes('Mercador: Olá, viajante!'), 'resposta do NPC');

    const bad = narratorJson('O mercador sorriu.\n\n— Bom dia.');
    gateway.queue(bad, bad, bad);
    click(button('Encerrar diálogo')!);
    await waitFor(() => document.querySelector('[data-badge="dialogue"]') && !button('Encerrar diálogo'), 'fallback gravado');
    expect(text()).toContain('conseguiu manter as falas intactas');
    const card = () => document.querySelector<HTMLElement>('section.page-card[data-page-index="2"]')!;
    expect(Array.from(card().querySelectorAll('.dialogue-speaker')).map((e) => e.textContent)).toEqual(['Aldric:', 'Mercador:']);
    const labels = Array.from(card().querySelectorAll('.page-card-actions button.page-action')).map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual(['Ouvir esta página', 'Reproduzir a partir daqui', 'Editar texto da página', 'Narrar diálogo', 'Refazer diálogo', 'Ramificar a partir desta página']);

    gateway.queue(narratorJson('A feira seguiu seu curso.'));
    await send('Sigo caminho');
    await waitFor(() => text().includes('A feira seguiu seu curso.') && !document.querySelector('.is-ghost'), 'página seguinte');

    // Narrar o diálogo cru: a página vira prosa; a seguinte continua lá, sem esmaecer.
    click(card().querySelector<HTMLElement>('[aria-label="Narrar diálogo"]')!);
    await waitFor(() => document.querySelector('[role=dialog]'), 'confirmação');
    expect(text()).toContain('As demais páginas não mudam');
    gateway.queue(narratorJson('O mercador abriu um sorriso.\n\n— Bom dia, — disse Aldric.\n\n— Olá, viajante! — saudou o mercador.'));
    click(await waitFor(() => button('Narrar diálogo'), 'confirmar'));
    await waitFor(() => card()?.textContent?.includes('O mercador abriu um sorriso.') && !document.querySelector('.is-ghost'), 'diálogo narrado');
    expect(card().querySelectorAll('.dialogue-speaker')).toHaveLength(0);
    expect(card().querySelector('[aria-label="Narrar diálogo"]')).toBeNull();
    expect(document.querySelectorAll('section.page-card[data-page-id]').length).toBe(3);
    expect(text()).toContain('A feira seguiu seu curso.');
    expect(document.querySelector('.is-dimmed')).toBeNull();
  });

  it('refaz um diálogo sem perdas até encerrar o novo; descartar mantém tudo; editar não mexe nas seguintes', async () => {
    await openNewSession();
    gateway.queue(
      narratorJson('Um mercador surge.', { activate: true, npc_names: ['Mercador'] }),
      brainJson('Você é um mercador astuto.'),
    );
    await send('Entro na feira');
    await waitFor(() => button('Gerar cérebros e iniciar diálogo'), 'preparação de direção autoral');
    click(button('Gerar cérebros e iniciar diálogo')!);
    await waitFor(() => !!button('Encerrar diálogo') && text().includes('Diálogo — Mercador'), 'modo diálogo');
    gateway.queue(npcJson('Olá, viajante!', false));
    await send('Bom dia', 'Falar');
    await waitFor(() => text().includes('Protagonista: Bom dia'), 'rótulo padrão do jogador');
    gateway.queue(narratorJson('— Bom dia.\n\n— Olá, viajante!'));
    click(button('Encerrar diálogo')!);
    await waitFor(() => document.querySelector('[data-badge="dialogue"]'), 'página de diálogo');
    gateway.queue(narratorJson('A feira ficou para trás.'));
    await send('Sigo caminho');
    await waitFor(() => text().includes('A feira ficou para trás.'), 'página seguinte');

    // Editar o texto da página de diálogo preserva a seguinte (não há re-geração).
    click(document.querySelector<HTMLElement>('section[data-page-index="2"] [aria-label="Editar texto da página"]')!);
    const editor = await waitFor(() => document.querySelector<HTMLTextAreaElement>('section[data-page-id] textarea'), 'editor');
    type(editor, '— Bom dia!\n\n— Salve!');
    click(await waitFor(() => button('Salvar edição'), 'salvar edição'));
    await waitFor(() => text().includes('Salve!'), 'texto editado');
    expect(text()).toContain('A feira ficou para trás.');

    // Refazer: confirmação avisa da página seguinte; o novo diálogo começa sem apagar nada.
    click(document.querySelector<HTMLElement>('[aria-label="Refazer diálogo"]')!);
    await waitFor(() => document.querySelector('[role=dialog]'), 'confirmação');
    expect(text()).toContain('a página seguinte será descartada');
    click(await waitFor(() => button('Refazer diálogo'), 'confirmar'));
    await waitFor(() => !!button(/Substituir pág\. 2/) && text().includes('Refazendo diálogo — Mercador'), 'novo diálogo ativo');
    expect(text()).toContain('Será substituída ao encerrar o novo diálogo');
    expect(document.querySelectorAll('section.page-card[data-page-id]').length).toBe(3); // nada foi apagado ainda
    expect(document.querySelector('section[data-page-index="3"]')!.classList.contains('is-dimmed')).toBe(true);

    // Cancelar diálogo: tudo continua como estava.
    click(button('Cancelar diálogo')!);
    click(await waitFor(() => Array.from(document.querySelectorAll('[role=dialog] button')).find((b) => b.textContent === 'Descartar'), 'confirmar descarte') as HTMLElement);
    await waitFor(() => !text().includes('Refazendo diálogo'), 'diálogo descartado');
    expect(text()).toContain('Salve!');
    expect(text()).toContain('A feira ficou para trás.');
    expect(document.querySelector('[data-badge="replacing"]')).toBeNull();

    // Refazer de novo e dessa vez encerrar: a página é substituída e a seguinte descartada.
    click(document.querySelector<HTMLElement>('[aria-label="Refazer diálogo"]')!);
    click(await waitFor(() => button('Refazer diálogo'), 'confirmar'));
    await waitFor(() => !!button(/Substituir pág\. 2/) && text().includes('Refazendo diálogo — Mercador'), 'novo diálogo');
    gateway.queue(npcJson('Que tal esta mercadoria?', false));
    await send('Mostre-me algo', 'Falar');
    await waitFor(() => text().includes('Mercador: Que tal esta mercadoria?'), 'resposta');
    gateway.queue(narratorJson('— Mostre-me algo.\n\n— Que tal esta mercadoria?'));
    click(await waitFor(() => button(/Substituir pág\. 2/), 'encerrar e substituir'));
    await waitFor(() => !text().includes('Refazendo diálogo') && !text().includes('A feira ficou para trás.') && !document.querySelector('.is-ghost'), 'página substituída');
    const cards = Array.from(document.querySelectorAll<HTMLElement>('section.page-card[data-page-id]'));
    expect(cards.length).toBe(2);
    expect(cards[1]!.textContent).toContain('Que tal esta mercadoria?');
    expect(cards[1]!.textContent).not.toContain('Salve!');
  });

  it('reconecta ao diálogo ativo ao recarregar a página', async () => {
    const id = await openNewSession();
    gateway.queue(
      narratorJson('Um guarda surge.', { activate: true, npc_names: ['Guarda'] }),
      brainJson('Você é um guarda.'),
    );
    await send('Avanço');
    await waitFor(() => button('Gerar cérebros e iniciar diálogo'), 'preparação de direção autoral');
    click(button('Gerar cérebros e iniciar diálogo')!);
    await waitFor(() => !!button('Encerrar diálogo') && text().includes('Diálogo — Guarda'), 'diálogo');

    // Simula reload: troca de rota e volta, reconstruindo o estado a partir do servidor.
    location.hash = '#/';
    await waitFor(() => text().includes('Continuar'), 'home');
    location.hash = `#/s/${id}`;
    await waitFor(() => !!button('Encerrar diálogo') && text().includes('Diálogo — Guarda'), 'diálogo restaurado');
  });

  it('compacta a crônica pela UI (minuta editável → consolidar) e mostra o volume na gaveta', async () => {
    await openNewSession();
    for (const [i, msg] of ['Primeiro capítulo.', 'Segundo capítulo.', 'Terceiro capítulo.'].entries()) {
      gateway.queue(narratorJson(msg));
      await send(`Ação ${i}`);
      await waitFor(() => text().includes(msg) && !button('Narrando…'), msg);
    }
    gateway.queue('Sinopse: tudo começou no primeiro capítulo.');
    const reqsBeforeOpen = gateway.requests.length;
    click(button('Compactar Crônica')!);
    const pageSelect = await waitFor(
      () => document.querySelector<HTMLSelectElement>('[role=dialog] select[aria-label="Compactar até a página"]'),
      'seletor de página da compactação',
    );
    // Nenhuma chamada à API acontece ao apenas abrir o modal; opções vão da 1ª até a penúltima página (1 e 2)
    expect(gateway.requests.length).toBe(reqsBeforeOpen);
    expect(Array.from(pageSelect.options).map((o) => o.value)).toEqual(['1', '2']);
    expect(pageSelect.value).toBe('2'); // pré-selecionada em ~75% do peso

    // Trocar a opção atualiza o resumo antes de gerar
    pageSelect.value = '1';
    pageSelect.dispatchEvent(new Event('change'));
    expect(document.querySelector('[role=dialog]')!.textContent).toContain('A Página 1 vira o Volume 1');
    pageSelect.value = '2';
    pageSelect.dispatchEvent(new Event('change'));
    expect(document.querySelector('[role=dialog]')!.textContent).toContain('2 páginas antigas (1 a 2) viram o Volume 1');

    click(await waitFor(() => button('Gerar minuta'), 'botão gerar minuta'));
    const ta = await waitFor(() => document.querySelector<HTMLTextAreaElement>('[role=dialog] textarea'), 'minuta da sinopse');
    expect(ta.value).toContain('Sinopse');
    type(ta, 'Sinopse editada pelo jogador.');

    // O botão "Revisar e enriquecer" audita a sinopse atual e incorpora detalhes
    gateway.queue('Sinopse enriquecida e auditada: sem detalhes perdidos.');
    click(await waitFor(() => button('Revisar e enriquecer'), 'botão revisar e enriquecer'));
    await waitFor(() => ta.value.includes('Sinopse enriquecida e auditada'), 'sinopse enriquecida');

    click(await waitFor(() => button(/Consolidar Volume 1/), 'botão consolidar'));
    await waitFor(() => !document.querySelector('[role=dialog]') && !text().includes('Primeiro capítulo.'), 'páginas arquivadas somem do tome');
    expect(text()).toContain('Terceiro capítulo.');

    click(byLabel('Contexto da sessão')!);
    click(await waitFor(() => byLabel('Crônica'), 'aba Crônica'));
    await waitFor(() => text().includes('Volume 1'), 'volume listado');
    click(document.querySelector('summary')!);
    expect(text()).toContain('Sinopse enriquecida e auditada: sem detalhes perdidos.');

    // Os botões de ação aparecem acima da sinopse dentro do volume expandido.
    const actionsEl = document.querySelector('[data-volume-actions]')!;
    const summaryEl = document.querySelector('[data-volume-summary]')!;
    expect(actionsEl.compareDocumentPosition(summaryEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Permite nomear o volume pela barra lateral e reflete o título na gaveta, no Tome e no leitor.
    click(byLabel('Editar Volume 1')!);
    const titleField = await waitFor(() => byLabel('Título do volume') as HTMLInputElement | null, 'campo título do volume');
    type(titleField, 'O arco do trem');
    click(byLabel('Salvar volume')!);
    await waitFor(() => !document.querySelector('[role=dialog]') && text().includes('Volume 1 — O arco do trem'), 'título do volume atualizado');

    // As páginas consumidas continuam legíveis: o Tome aponta para o volume (já com título) e o leitor é uma página própria.
    const tomeVolLink = document.querySelector('nav[aria-label^="Páginas anteriores"] a')!;
    expect(tomeVolLink.getAttribute('href')).toMatch(/\/v\/1$/);
    expect(tomeVolLink.textContent).toContain('Volume 1 — O arco do trem');
    const read = Array.from(document.querySelectorAll('a')).find((a) => /^Ler as 2 páginas$/.test(a.textContent ?? ''))!;
    expect(read.getAttribute('href')).toMatch(/\/v\/1$/);
    click(read);
    location.hash = read.getAttribute('href')!;
    await waitFor(() => text().includes('Primeiro capítulo.'), 'leitor de volume');
    expect(document.querySelector('h1')!.textContent).toContain('Volume 1 — O arco do trem');
    const cards = Array.from(document.querySelectorAll<HTMLElement>('section.page-card'));
    expect(cards.map((c) => c.querySelector('.page-card-title')?.textContent)).toEqual(['Página 1', 'Página 2']);
    expect(text()).toContain('Segundo capítulo.');
    expect(text()).not.toContain('Terceiro capítulo.');
    // Somente leitura: o rodapé só tem os ícones de ouvir e reproduzir a partir daqui (sem editar nem ramificar).
    const readOnlyActions = Array.from(document.querySelectorAll('.page-card-actions button.page-action'));
    expect(readOnlyActions.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Ouvir esta página',
      'Reproduzir a partir daqui',
      'Ouvir esta página',
      'Reproduzir a partir daqui',
    ]);
    expect((readOnlyActions[1] as HTMLButtonElement).disabled).toBe(false);
    expect((readOnlyActions[3] as HTMLButtonElement).disabled).toBe(true); // última página do volume
    expect(document.querySelector('textarea')).toBeNull();
    expect(byLabel('Exportar Volume 1 em EPUB')).not.toBeNull();
    expect((byLabel('Formato de exportação do Volume 1') as HTMLSelectElement).value).toBe('epub');
    expect(document.querySelector('a[aria-label="Voltar ao Tome"]')!.getAttribute('href')).toMatch(/^#\/s\//);
    expect(document.documentElement.classList.contains('theme-cyberpunk')).toBe(true);

    // Volume inexistente: mensagem clara em vez de tela vazia.
    location.hash = `${location.hash.replace(/\/v\/1$/, '')}/v/9`;
    await waitFor(() => text().includes('O Volume 9 não existe'), 'volume inexistente');
  });

  it('ramifica a partir de uma página anterior descartando as seguintes', async () => {
    await openNewSession();
    for (const msg of ['Cena A.', 'Cena B.']) {
      gateway.queue(narratorJson(msg));
      await send(`Ir para ${msg}`);
      await waitFor(() => text().includes(msg) && !button('Narrando…'), msg);
    }
    click(byLabel('Ramificar a partir desta página')!);
    click(await waitFor(() => button('Descartar e ramificar'), 'confirmação'));
    await waitFor(() => !text().includes('Cena B.'), 'página B descartada');
    expect(text()).toContain('Cena A.');
  });

  it('salva a crônica em .md pelo botão do cabeçalho (com e sem contexto)', async () => {
    await openNewSession();
    gateway.queue(narratorJson('A porta rangeu.'));
    await send('Abro a porta');
    await waitFor(() => text().includes('A porta rangeu.') && !button('Narrando…'), 'página');

    const blobs: Blob[] = [];
    const downloads: string[] = [];
    URL.createObjectURL = ((b: Blob) => (blobs.push(b), 'blob:teste')) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const readBlob = (b: Blob) =>
      new Promise<string>((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.readAsText(b);
      });

    click(byLabel('Salvar em Markdown')!);
    click(await waitFor(() => button('Baixar arquivo .md'), 'modal de exportação'));
    await waitFor(() => downloads.length === 1, 'download disparado');
    expect(downloads[0]).toBe('Teste.md');
    const plain = await readBlob(blobs[0]!);
    expect(plain).toContain('# Teste');
    expect(plain).toContain('A porta rangeu.');
    expect(plain).not.toContain('Abro a porta');
    await waitFor(() => !document.querySelector('[role=dialog]'), 'modal fechada');

    await fetch(`/api/sessions/${location.hash.slice(4)}/context`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ world_context: 'Reino de Valdoria.' }),
    });
    click(byLabel('Salvar em Markdown')!);
    const box = await waitFor(() => document.querySelector<HTMLInputElement>('#export-context'), 'checkbox de contexto');
    box.checked = true;
    click(button('Baixar arquivo .md')!);
    await waitFor(() => downloads.length === 2, 'segundo download');
    const withCtx = await readBlob(blobs[1]!);
    expect(withCtx).toContain('## Mundo e personagens\n\nReino de Valdoria.');
    expect(withCtx).toContain('## Narrativa');
    expect(plain).not.toContain('Valdoria');
    clickSpy.mockRestore();
  });

  it('exporta por escopo (completa, Tome, volumes) e salva um volume com ou sem sinopse', async () => {
    await openNewSession();
    for (const [i, msg] of ['Primeiro capítulo.', 'Segundo capítulo.', 'Terceiro capítulo.'].entries()) {
      gateway.queue(narratorJson(msg));
      await send(`Ação ${i}`);
      await waitFor(() => text().includes(msg) && !button('Narrando…'), msg);
    }
    gateway.queue('Sinopse do primeiro volume.');
    click(button('Compactar Crônica')!);
    click(await waitFor(() => button('Gerar minuta'), 'gerar minuta'));
    await waitFor(() => document.querySelector<HTMLTextAreaElement>('[role=dialog] textarea'), 'minuta');
    click(await waitFor(() => button(/Consolidar Volume 1/), 'consolidar'));
    await waitFor(() => !document.querySelector('[role=dialog]') && !text().includes('Primeiro capítulo.'), 'compactado');

    const blobs: Blob[] = [];
    const downloads: string[] = [];
    URL.createObjectURL = ((b: Blob) => (blobs.push(b), 'blob:teste')) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const readBlob = (b: Blob) =>
      new Promise<string>((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.readAsText(b);
      });

    // Só as páginas dos volumes.
    click(byLabel('Salvar em Markdown')!);
    const radios = await waitFor(() => Array.from(document.querySelectorAll<HTMLInputElement>('input[name="export-scope"]')), 'escopos');
    expect(radios.map((r) => r.value)).toEqual(['all', 'active', 'archived']);
    expect(radios.every((r) => !r.disabled)).toBe(true);
    expect(radios[0]!.checked).toBe(true);
    radios[2]!.checked = true;
    click(button('Baixar arquivo .md')!);
    await waitFor(() => downloads.length === 1, 'download dos volumes');
    expect(downloads[0]).toBe('Teste — volumes.md');
    const archivedMd = await readBlob(blobs[0]!);
    expect(archivedMd).toContain('Primeiro capítulo.\n\n---\n\nSegundo capítulo.');
    expect(archivedMd).not.toContain('Terceiro capítulo.');

    // Só o Tome.
    click(byLabel('Salvar em Markdown')!);
    const again = await waitFor(() => Array.from(document.querySelectorAll<HTMLInputElement>('input[name="export-scope"]')), 'escopos 2');
    again[1]!.checked = true;
    click(button('Baixar arquivo .md')!);
    await waitFor(() => downloads.length === 2, 'download do Tome');
    const activeMd = await readBlob(blobs[1]!);
    expect(activeMd).toContain('Terceiro capítulo.');
    expect(activeMd).not.toContain('Primeiro capítulo.');

    // Volume pela gaveta: padrão EPUB (download direto) e troca no dropdown para Markdown (sem a sinopse).
    click(byLabel('Contexto da sessão')!);
    click(await waitFor(() => byLabel('Crônica'), 'aba Crônica'));
    const fmtSelect = (await waitFor(() => byLabel('Formato de exportação do Volume 1'), 'seletor de formato')) as HTMLSelectElement;
    expect(fmtSelect.value).toBe('epub');
    click(byLabel('Exportar Volume 1 em EPUB')!);
    await waitFor(() => downloads.length === 3, 'download EPUB do volume');
    expect(downloads[2]).toBe('Teste — Volume 1.epub');

    fmtSelect.value = 'md';
    fmtSelect.dispatchEvent(new Event('change'));
    click(await waitFor(() => byLabel('Salvar Volume 1 em Markdown'), 'ícone de salvar volume em Markdown'));
    const box = await waitFor(() => document.querySelector<HTMLInputElement>('#export-summary'), 'checkbox da sinopse');
    expect(box.checked).toBe(true); // sinopse incluída por padrão
    box.checked = false;
    click(button('Baixar arquivo .md')!);
    await waitFor(() => downloads.length === 4, 'download Markdown do volume');
    expect(downloads[3]).toBe('Teste — Volume 1.md');
    const volumeMd = await readBlob(blobs[3]!);
    expect(volumeMd).toContain('# Teste — Volume 1');
    expect(volumeMd).toContain('Primeiro capítulo.');
    expect(volumeMd).not.toContain('Sinopse');
    clickSpy.mockRestore();

    // Aba unificada "Opções da Crônica": reúne Modelo, Voz e Compartilhamento; ativar libera o botão de permalink
    expect(byLabel('Copiar permalink da página')).toBeNull();
    click(await waitFor(() => byLabel('Opções da Crônica'), 'aba Opções da Crônica'));
    await waitFor(() => byLabel('Ativar compartilhamento por permalink'), 'seção de compartilhamento');
    expect(byLabel('Modelo da sessão')).not.toBeNull();
    expect(byLabel('Narração automática desta sessão')).not.toBeNull();
    click(byLabel('Ativar compartilhamento por permalink')!);
    click(await waitFor(() => button('Ativar permanentemente'), 'confirmar ativação irreversível'));
    await waitFor(() => !!document.querySelector('[data-share-section="enabled"]'), 'compartilhamento ativado');
    expect(byLabel('Ativar compartilhamento por permalink')).toBeNull();
    expect(byLabel('Copiar permalink da página')).not.toBeNull();
  });

  it('alterna entre modo claro e escuro mantendo o tema da sessão', async () => {
    await openNewSession();
    chooseOption('Modo claro ou escuro', 'Escuro');
    expect(document.documentElement.classList.contains('mode-dark')).toBe(true);
    expect(document.documentElement.classList.contains('theme-cyberpunk')).toBe(true);
    chooseOption('Modo claro ou escuro', 'Claro');
    expect(document.documentElement.classList.contains('mode-light')).toBe(true);
    expect(localStorage.getItem('chronicler.mode')).toBe('light');
  });

  it('o cabeçalho da sessão usa só ícones, cada um com rótulo acessível e tooltip', async () => {
    await openNewSession();
    const header = document.querySelector('header')!;
    const controls = Array.from(header.querySelectorAll<HTMLElement>('a.btn, button.btn'));
    expect(controls.map((c) => c.getAttribute('aria-label'))).toEqual([
      'Voltar ao menu inicial',
      'Tema visual',
      'Modo claro ou escuro',
      'Salvar em Markdown',
      'Contexto da sessão',
    ]);
    for (const c of controls) {
      expect(c.textContent).toBe(''); // sem texto visível, apenas o SVG
      expect(c.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(c.getAttribute('data-tip')).toBeTruthy();
      expect(c.classList.contains('tip')).toBe(true);
    }
    expect(header.querySelector('select')).toBeNull();
    expect(byLabel('Tema visual')!.getAttribute('data-tip')).toBe('Tema visual: Cyberpunk (Neon)');

    // As 5 abas da gaveta também usam só ícones SVG distintos, com aria-label e tooltip, começando por Índice e com Crônica em segundo.
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('aside [role="tab"]'));
    expect(tabs.map((t) => t.getAttribute('aria-label'))).toEqual(['Índice', 'Crônica', 'Mundo', 'Regras', 'Opções da Crônica']);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    for (const t of tabs) {
      expect(t.textContent).toBe('');
      expect(t.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(1);
      expect(t.getAttribute('data-tip')).toBe(t.getAttribute('aria-label'));
      expect(t.classList.contains('tip')).toBe(true);
    }
    expect(new Set(tabs.map((t) => t.querySelector('svg')!.innerHTML)).size).toBe(5);
  });

  it('índice de páginas: pula para o topo da página no Tome, mostra selo de diálogo e alterna páginas arquivadas em volumes', async () => {
    await openNewSession();
    // Página 1 (narrativa)
    gateway.queue(narratorJson('Primeira página da aventura.'));
    await send('Começar');
    await waitFor(() => text().includes('Primeira página da aventura.') && !button('Narrando…'), 'página 1');

    // Página 2 (diálogo com Mercador)
    gateway.queue(
      narratorJson('Um mercador surge.', { activate: true, npc_names: ['Mercador'], player_name: 'Aldric' }),
      brainJson('Mercador.'),
    );
    await send('Falar com o mercador');
    await waitFor(() => button('Gerar cérebros e iniciar diálogo'), 'preparação de direção autoral');
    click(button('Gerar cérebros e iniciar diálogo')!);
    await waitFor(() => !!button('Encerrar diálogo') && text().includes('Diálogo — Mercador'), 'modo diálogo');
    gateway.queue(npcJson('Boas compras!', false));
    await send('Olá', 'Falar');
    await waitFor(() => text().includes('Mercador: Boas compras!'), 'fala');
    gateway.queue(narratorJson('— Olá.\n\n— Boas compras!'));
    click(button('Encerrar diálogo')!);
    await waitFor(() => document.querySelectorAll('section.page-card[data-page-id]').length === 3 && !button('Encerrar diálogo'), 'página 3 de diálogo');

    // Abre a gaveta (aba Índice já é a padrão)
    click(byLabel('Contexto da sessão')!);
    const indexItems = await waitFor(
      () => {
        const els = Array.from(document.querySelectorAll<HTMLElement>('aside [data-index-page]'));
        return els.length === 3 ? els : false;
      },
      '3 páginas no índice',
    );
    expect(indexItems.map((el) => el.getAttribute('data-index-page'))).toEqual(['1', '2', '3']);
    expect(document.querySelector('[data-index-page-row="1"] [data-index-badge="dialogue"]')).toBeNull();
    expect(document.querySelector('[data-index-page-row="3"] [data-index-badge="dialogue"]')?.textContent).toBe('Diálogo com Mercador');

    // Clicar numa página do índice rola até o início (block: 'start') do cartão correspondente no Tome
    const scrolled: Array<{ index: string | null; opts: ScrollIntoViewOptions | boolean | undefined }> = [];
    Element.prototype.scrollIntoView = function (this: Element, opts?: ScrollIntoViewOptions | boolean) {
      scrolled.push({ index: this.getAttribute('data-page-index'), opts });
    };

    click(indexItems[1]!);
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]!.index).toBe('2');
    expect(scrolled[0]!.opts).toMatchObject({ block: 'start' });

    // Compacta as páginas 1 a 2 no Volume 1 (mantendo a página 3 no Tome)
    gateway.queue('Sinopse das páginas 1 e 2.');
    click(button('Compactar Crônica')!);
    click(await waitFor(() => button('Gerar minuta'), 'gerar minuta'));
    await waitFor(() => document.querySelector<HTMLTextAreaElement>('[role=dialog] textarea'), 'minuta');
    click(await waitFor(() => button(/Consolidar Volume 1/), 'consolidar'));
    await waitFor(() => !document.querySelector('[role=dialog]') && !text().includes('Primeira página da aventura.'), 'compactado');

    // No índice, por padrão mostra apenas a página ativa do Tome (Página 3)
    click(byLabel('Contexto da sessão')!);
    await waitFor(() => document.querySelectorAll('aside [data-index-page]').length === 1, '1 página ativa no índice');
    expect(document.querySelectorAll('aside [data-index-archived-page]')).toHaveLength(0);

    // Liga o switch "Mostrar páginas arquivadas em crônicas"
    const toggle = byLabel('Mostrar páginas arquivadas em crônicas') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));

    const archivedLinks = await waitFor(
      () => {
        const els = Array.from(document.querySelectorAll<HTMLAnchorElement>('aside a[data-index-archived-page]'));
        return els.length === 2 ? els : false;
      },
      '2 páginas arquivadas listadas sob o Volume 1',
    );
    expect(archivedLinks.map((a) => a.getAttribute('data-index-archived-page'))).toEqual(['1', '2']);
    expect(archivedLinks[1]!.getAttribute('href')).toMatch(/\/v\/1\?p=2$/);

    // Clicar numa página arquivada abre o leitor do volume e rola até o topo (block: 'start') daquela página
    scrolled.length = 0;
    location.hash = archivedLinks[1]!.getAttribute('href')!;
    await waitFor(() => text().includes('Primeira página da aventura.'), 'leitor do volume aberto');
    expect(scrolled.some((s) => s.index === '2' && typeof s.opts === 'object' && s.opts?.block === 'start')).toBe(true);
  });

  it('o menu de tema troca o tema, fecha com Esc e com clique fora', async () => {
    await openNewSession();
    click(byLabel('Tema visual')!);
    expect(byLabel('Tema visual')!.getAttribute('aria-expanded')).toBe('true');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(byLabel('Tema visual')!.getAttribute('aria-expanded')).toBe('false');
    click(byLabel('Tema visual')!);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(byLabel('Tema visual')!.getAttribute('aria-expanded')).toBe('false');

    chooseOption('Tema visual', 'Medieval (Pergaminho)');
    expect(document.documentElement.classList.contains('theme-medieval')).toBe(true);
    expect(byLabel('Tema visual')!.getAttribute('data-tip')).toBe('Tema visual: Medieval (Pergaminho)');
  });

  it('mostra erro do Narrador e mantém o texto digitado', async () => {
    await openNewSession();
    gateway.queue('isto não é JSON válido');
    await send('Faço algo');
    await waitFor(() => document.querySelector('#toasts div'), 'toast de erro');
    const ta = await waitFor(() => document.querySelector<HTMLTextAreaElement>('footer textarea:not([disabled])'), 'doca liberada');
    expect(ta.value).toBe('Faço algo');
    expect(document.querySelectorAll('section[data-page-id]').length).toBe(0);
  });

  it('diálogo multi-NPC na UI: prepara direção autoral inicial, edita o cérebro, adiciona personagem com IA e usa o botão Passar a vez', async () => {
    await openNewSession();
    gateway.queue(
      narratorJson('O mercador olha para você.', {
        activate: true,
        npc_names: ['Mercador'],
        player_name: 'Kira',
      }),
      brainJson('Você é um mercador cauteloso.'),
    );
    await send('Converso com o mercador');
    await waitFor(() => document.querySelector('[data-dialogue-setup="true"]'), 'card de preparação e direção autoral');
    expect(text()).toContain('Preparar Modo Diálogo — Direção Autoral');

    const setupHint = byLabel('Direção autoral de Mercador') as HTMLTextAreaElement;
    expect(setupHint).toBeTruthy();
    type(setupHint, 'Ofereça um pouco do seu suco durante a conversa.');
    click(button('Gerar cérebros e iniciar diálogo')!);

    await waitFor(() => byLabel('Cérebro de Mercador'), 'chip do Mercador');
    expect(gateway.requests.at(-1)!.userText).toContain('Ofereça um pouco do seu suco durante a conversa.');
    expect(byLabel('Personagem no diálogo')).toBeTruthy();
    expect(button('Passar a vez')!.getAttribute('data-tip')).toContain('deixar Mercador');

    // Abre o cérebro do Mercador, usa "Editar cérebro com IA" preservando a base e salva
    click(byLabel('Cérebro de Mercador')!);
    const brainTa = await waitFor(() => byLabel('Cérebro do personagem') as HTMLTextAreaElement | null, 'textarea do cérebro');
    const hintTa = byLabel('Direção autoral para gerar com IA') as HTMLTextAreaElement | null;
    expect(hintTa?.tagName).toBe('TEXTAREA');
    expect(hintTa?.style.maxHeight).toMatch(/^\d+px$/);
    expect(brainTa.style.maxHeight).toMatch(/^\d+px$/);
    expect(brainTa.value).toBe('Você é um mercador cauteloso.');
    expect(button('Editar cérebro com IA')).toBeTruthy();
    expect(button('Gerar cérebro com IA')).toBeTruthy();
    type(hintTa!, 'Agora confie mais em Kira.');
    gateway.queue(brainJson('Você é um mercador cauteloso, mas agora muito amigo de Kira.'));
    click(button('Editar cérebro com IA')!);
    await waitFor(
      () => brainTa.value === 'Você é um mercador cauteloso, mas agora muito amigo de Kira.',
      'cérebro atualizado via Editar cérebro com IA',
    );
    expect(gateway.requests.at(-1)!.userText).toContain('Você é um mercador cauteloso.');
    expect(gateway.requests.at(-1)!.userText).toContain('Agora confie mais em Kira.');
    click(button('Salvar cérebro')!);
    await waitFor(() => !document.querySelector('[role=dialog]'), 'modal de edição fechado');

    // Adiciona um segundo personagem gerando o cérebro com IA
    click(byLabel('Adicionar personagem ao diálogo')!);
    const newName = await waitFor(() => byLabel('Nome do novo personagem') as HTMLInputElement | null, 'input nome novo NPC');
    type(newName, 'Guarda');
    gateway.queue(JSON.stringify({ dynamic_system_prompt: 'Você é o guarda atento da praça.' }));
    click(button('Gerar cérebro com IA')!);
    const newBrain = byLabel('Cérebro do novo personagem') as HTMLTextAreaElement;
    await waitFor(() => newBrain.value === 'Você é o guarda atento da praça.', 'cérebro gerado pela IA');
    click(button('Adicionar ao diálogo')!);
    await waitFor(() => byLabel('Cérebro de Guarda') && !document.querySelector('[role=dialog]'), 'Guarda adicionado');
    expect(text()).toContain('Mercador e Guarda');
    expect(byLabel('Personagens no diálogo')).toBeTruthy();
    expect(button('Passar a vez')!.getAttribute('data-tip')).toContain('deixar os personagens conversarem');

    // Usa o botão "Passar a vez" para ouvir os dois NPCs conversarem na rodada (e um sinaliza fim)
    gateway.queue(
      npcJson('Ah é mesmo, preciso te dar isso aqui {tira do bolso uma lata de suco e entrega a Guarda} toma aí', false),
      npcJson('{pega a lata, abre e dá um gole} Calma, Mercador, isso aqui tá azedo! {derrama o resto no chão}', true),
    );
    click(button('Passar a vez')!);
    await waitFor(
      () =>
        text().includes('Mercador: Ah é mesmo, preciso te dar isso aqui') &&
        text().includes('Mercador: toma aí') &&
        text().includes('Guarda: Calma, Mercador, isso aqui tá azedo!'),
      'falas e ações dos dois NPCs exibidas em linhas separadas',
    );
    const actionLines = Array.from(document.querySelectorAll<HTMLElement>('[data-dialogue-action="true"]')).map(
      (el) => el.textContent,
    );
    expect(actionLines).toEqual([
      'Mercador tira do bolso uma lata de suco e entrega a Guarda',
      'Guarda pega a lata, abre e dá um gole',
      'Guarda derrama o resto no chão',
    ]);
    // Chips e linhas de ação recebem cores sequenciais distintas (Mercador = 2, Guarda = 3)
    expect(byLabel('Cérebro de Mercador')!.getAttribute('data-speaker-color')).toBe('2');
    expect(byLabel('Cérebro de Guarda')!.getAttribute('data-speaker-color')).toBe('3');
    expect(byLabel('Cérebro de Mercador')!.querySelector('.dialogue-speaker-dot')).toBeTruthy();
    const actionColors = Array.from(document.querySelectorAll<HTMLElement>('[data-dialogue-action="true"]')).map(
      (el) => el.getAttribute('data-speaker-color'),
    );
    expect(actionColors).toEqual(['2', '3', '3']);
    expect(text()).toContain('Mercador e Guarda desejam encerrar a conversa.');

    // Se o 2º NPC falhar numa rodada, a fala do jogador e a do 1º NPC já aparecem na tela,
    // e o botão "Tentar novamente (Guarda)" permite retomar exatamente do Guarda.
    gateway.queue(npcJson('Está tudo bem por aqui.'), 'json inválido do guarda');
    await send('O que houve?', 'Falar');
    await waitFor(
      () =>
        text().includes('Kira: O que houve?') &&
        text().includes('Mercador: Está tudo bem por aqui.') &&
        !!button('Tentar novamente (Guarda)'),
      'fala do jogador + 1º NPC visíveis e botão Tentar novamente (Guarda)',
    );
    // Turno do jogador fica em bloco destacado com texto normal (sem itálico) e cor 1
    const playerTurn = document.querySelector<HTMLElement>('[data-dialogue-turn="player"]')!;
    expect(playerTurn).toBeTruthy();
    expect(playerTurn.querySelector('p')!.className).toContain('text-ink');
    expect(playerTurn.querySelector('p')!.className).not.toContain('italic');
    expect(playerTurn.querySelector('strong')!.getAttribute('data-speaker-color')).toBe('1');
    expect(document.querySelector('[data-dialogue-retry="true"]')).toBeTruthy();

    gateway.queue(npcJson('Desculpe a demora, Kira.'));
    click(button('Tentar novamente (Guarda)')!);
    await waitFor(
      () => text().includes('Guarda: Desculpe a demora, Kira.') && !document.querySelector('[data-dialogue-retry="true"]'),
      'retomada do turno do Guarda concluída',
    );
  });

  it('autoGrow: caixas de digitação (Nova Crônica e Doca) expandem até 50% da altura da tela e ligam rolagem ao redimensionar (teclado mobile)', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true, writable: true });
    await openNewChronicleFrame();
    const worldTa = byLabel('Contexto do mundo') as HTMLTextAreaElement;
    expect(worldTa.style.maxHeight).toBe('400px');

    // Simula conteúdo de 240px (< 400px = 50% de 800px): cresce sem rolagem
    Object.defineProperty(worldTa, 'scrollHeight', { value: 240, configurable: true });
    type(worldTa, 'Linha 1\nLinha 2\nLinha 3');
    expect(worldTa.style.height).toBe('240px');
    expect(worldTa.style.overflowY).toBe('hidden');

    // Simula conteúdo de 620px (> 400px): trava em 400px e ativa rolagem vertical
    Object.defineProperty(worldTa, 'scrollHeight', { value: 620, configurable: true });
    type(worldTa, 'Muitas linhas...');
    expect(worldTa.style.height).toBe('400px');
    expect(worldTa.style.overflowY).toBe('auto');

    await openNewSession();
    const dockTa = byLabel('Instrução para o Narrador') as HTMLTextAreaElement;
    expect(dockTa.style.maxHeight).toBe('400px');
    Object.defineProperty(dockTa, 'scrollHeight', { value: 300, configurable: true });
    type(dockTa, 'Rascunho longo que cabe em tela cheia...');
    expect(dockTa.style.height).toBe('300px');
    expect(dockTa.style.overflowY).toBe('hidden');

    // Teclado do celular abre → altura útil cai para 420px (maxPx = 210px): precisa encolher e ligar rolagem automaticamente!
    Object.defineProperty(window, 'innerHeight', { value: 420, configurable: true, writable: true });
    window.dispatchEvent(new Event('resize'));
    expect(dockTa.style.maxHeight).toBe('210px');
    expect(dockTa.style.height).toBe('210px');
    expect(dockTa.style.overflowY).toBe('auto');

    // Teclado fecha → volta para 800px e desliga a rolagem desnecessária
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true, writable: true });
    window.dispatchEvent(new Event('resize'));
    expect(dockTa.style.height).toBe('300px');
    expect(dockTa.style.overflowY).toBe('hidden');
  });

  it('decompositor de prompt: destaca o botão em prompts longos, abre modal editável e gera página composta', async () => {
    await openNewSession();
    const dockTa = byLabel('Instrução para o Narrador') as HTMLTextAreaElement;
    const decomposeBtn = byLabel('Decompor prompt em partes') as HTMLButtonElement;
    expect(decomposeBtn.disabled).toBe(true);
    expect(decomposeBtn.getAttribute('data-decompose-suggest')).toBeNull();

    // Prompt curto habilita sem destaque
    type(dockTa, 'Cena curta inicial.');
    expect(decomposeBtn.disabled).toBe(false);
    expect(decomposeBtn.getAttribute('data-decompose-suggest')).toBeNull();

    // Prompt longo (>= 1500 chars) ativa destaque visual sutil
    const longPrompt = 'Narre os cinco dias na torre com muitos diálogos. '.repeat(35);
    type(dockTa, longPrompt);
    expect(decomposeBtn.getAttribute('data-decompose-suggest')).toBe('true');

    // Abre o modal de decomposição (tela de configuração rápida com seletor Auto / 2..10)
    click(decomposeBtn);
    const targetSelect = await waitFor(
      () => document.querySelector<HTMLSelectElement>('[data-decompose-target-parts]'),
      'seletor de partes no modal de decomposição',
    );
    expect(targetSelect.value).toBe(''); // padrão Auto
    targetSelect.value = '2';
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }));

    gateway.queue(
      JSON.stringify({
        shared_context: 'Vitórias em 1 golpe.',
        parts: [
          { title: 'Dia 1', prompt: 'Sub-prompt do dia 1.' },
          { title: 'Dia 2', prompt: 'Sub-prompt do dia 2.' },
        ],
      }),
    );
    click(document.querySelector<HTMLButtonElement>('[data-decompose-start]')!);
    // Contexto compartilhado e partes começam recolhidos (só títulos + botão de lupa)
    const sharedToggle = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-decompose-shared-toggle]'),
      'modal de revisão da decomposição (recolhido)',
    );
    expect(byLabel('Contexto compartilhado da sequência')).toBeNull();
    expect(byLabel('Sub-prompt da Parte 1')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.className).toContain('max-w-6xl');

    // Expande Contexto compartilhado e Parte 1 via lupa (abertura independente)
    click(sharedToggle);
    const contextTa = byLabel('Contexto compartilhado da sequência') as HTMLTextAreaElement;
    expect(contextTa.value).toBe('Vitórias em 1 golpe.');
    click(document.querySelector<HTMLButtonElement>('[data-decompose-part-toggle="1"]')!);
    const part1Ta = byLabel('Sub-prompt da Parte 1') as HTMLTextAreaElement;
    expect(part1Ta.value).toBe('Sub-prompt do dia 1.');
    type(part1Ta, 'Sub-prompt do dia 1 editado.');

    // Confirma narração composta (2 partes -> 1 página concatenada com partes persistidas)
    gateway.queue(narratorJson('Prosa rica do Dia 1.'));
    gateway.queue(narratorJson('Prosa rica do Dia 2.'));
    click(button(/Narrar página composta \(2 partes\)/)!);
    await waitFor(() => text().includes('Prosa rica do Dia 1.') && text().includes('Prosa rica do Dia 2.') && !button('Narrando…'), 'página composta renderizada');
    expect(document.querySelectorAll('section.page-card')).toHaveLength(1);

    // Clicar em "Editar" abre o modal acordeão "Editar texto por partes"
    const editBtn = document.querySelector<HTMLButtonElement>('section.page-card button[aria-label="Editar texto da página"]')!;
    click(editBtn);
    const toggle2 = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-edit-part-toggle="2"]'),
      'acordeão da Parte 2 no modal Editar',
    );
    click(toggle2);
    const editPart2Ta = await waitFor(
      () => document.querySelector<HTMLTextAreaElement>('[data-edit-part-text="2"]'),
      'textarea da Parte 2',
    );
    type(editPart2Ta, 'Prosa rica do Dia 2 revisada na unha.');
    click(document.querySelector<HTMLButtonElement>('[data-edit-parts-save]')!);
    await waitFor(() => text().includes('Prosa rica do Dia 2 revisada na unha.'), 'texto da Parte 2 atualizado no Tome');

    // Clicar em "Prompt de Origem" abre o modal com 2 abas (Prompt Original e Sub-prompts)
    const promptBtn = document.querySelector<HTMLButtonElement>('section.page-card button[aria-label="Editar prompt e re-gerar"]')!;
    click(promptBtn);
    const subTab = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-prompt-tab="parts"]'),
      'aba Sub-prompts no modal Prompt de Origem',
    );
    click(subTab);
    const sub2Toggle = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-subprompt-toggle="2"]'),
      'botão de lupa da Parte 2 na aba Sub-prompts',
    );
    expect(byLabel('Sub-prompt da Parte 2')).toBeNull();
    click(sub2Toggle);
    const sub2Ta = byLabel('Sub-prompt da Parte 2') as HTMLTextAreaElement;
    type(sub2Ta, 'Sub-prompt do dia 2 modificado.');
    const cascadeBtn = document.querySelector<HTMLButtonElement>('[data-cascade-confirm]')!;
    expect(cascadeBtn.textContent).toContain('Re-gerar a partir da Parte 2 (1 parte)');

    // Confirma cascata -> só chama IA para a Parte 2, preservando a Parte 1
    gateway.requests.length = 0;
    gateway.queue(narratorJson('Prosa nova da Parte 2 via cascata.'));
    click(cascadeBtn);
    await waitFor(
      () => text().includes('Prosa rica do Dia 1.') && text().includes('Prosa nova da Parte 2 via cascata.') && !button('Narrando…'),
      'página composta atualizada via cascata',
    );
    expect(gateway.requests).toHaveLength(1);

    // Botão "Re-gerar daqui" na Parte 2 funciona mesmo sem alterar o sub-prompt
    click(document.querySelector<HTMLButtonElement>('section.page-card button[aria-label="Editar prompt e re-gerar"]')!);
    click(await waitFor(() => document.querySelector<HTMLButtonElement>('[data-prompt-tab="parts"]'), 'aba Sub-prompts (2)'));
    const regenHere2 = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-cascade-from="2"]'),
      'botão Re-gerar daqui da Parte 2',
    );
    gateway.requests.length = 0;
    gateway.queue(narratorJson('Prosa re-rolada da Parte 2.'));
    click(regenHere2);
    await waitFor(
      () => text().includes('Prosa rica do Dia 1.') && text().includes('Prosa re-rolada da Parte 2.') && !button('Narrando…'),
      'Parte 2 re-rolada via Re-gerar daqui',
    );
    expect(gateway.requests).toHaveLength(1);
  });

  it('tts_enabled = false oculta controles nativos de voz na página e no volume', async () => {
    await boot({
      withKey: true,
      seed: (repos) => {
        repos.settings.set('tts_enabled', '0');
        const s = repos.sessions.create({ title: 'Sem Áudio', system_rules: 'r', world_context: 'w' });
        repos.pages.append(s.id, { player_instruction: 'i1', generated_text: 'Prosa limpa para leitura no ElevenReader.' });
        return `#/s/${s.id}`;
      },
    });
    await waitFor(() => text().includes('Prosa limpa para leitura no ElevenReader.'), 'página carregada');

    expect(document.querySelector('button[aria-label="Ouvir esta página"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Reproduzir a partir daqui"]')).toBeNull();
  });

  it('página de diálogo cru exibe "Narrar diálogo" e converte em prosa preservando as falas', async () => {
    await boot({
      withKey: true,
      seed: (repos) => {
        const s = repos.sessions.create({ title: 'Diálogo Cru', system_rules: 'r', world_context: 'w' });
        repos.pages.append(s.id, {
          player_instruction: '**Protagonista:** Olá, Elena.\n\n**Elena:** Bem-vindo de volta.',
          generated_text: '**Protagonista:** Olá, Elena.\n\n**Elena:** Bem-vindo de volta.',
          kind: 'dialogue',
          npc_name: 'Elena',
          raw_dialogue: true,
        });
        return `#/s/${s.id}`;
      },
    });
    const narrateBtn = await waitFor(
      () => document.querySelector<HTMLButtonElement>('section.page-card button[aria-label="Narrar diálogo"]'),
      'botão Narrar diálogo na página crua',
    );

    gateway.queue(narratorJson('Ele sorriu ao vê-la.\n\n— Olá, Elena.\n\nEla respondeu sem hesitar:\n\n— Bem-vindo de volta.'));
    click(narrateBtn);
    const confirmBtn = await waitFor(() => button('Narrar diálogo'), 'confirmação de Narrar diálogo');
    click(confirmBtn);
    await waitFor(() => text().includes('Ele sorriu ao vê-la.'), 'diálogo narrado em prosa');
    expect(document.querySelector('section.page-card button[aria-label="Narrar diálogo"]')).toBeNull();
  });

  it('aba Crônica exibe controle de exportação EPUB/Markdown para volume compactado', async () => {
    let archId = '';
    await boot({
      withKey: true,
      seed: (repos) => {
        const s = repos.sessions.create({ title: 'Crônica EPUB', system_rules: 'r', world_context: 'w' });
        repos.pages.append(s.id, { player_instruction: 'i1', generated_text: 'Primeira página arquivada.' });
        repos.pages.archiveRange(s.id, 1, 1);
        archId = repos.archives.create(s.id, {
          title: 'O Início',
          summary_text: 'Sinopse do volume 1.',
          covered_page_start_index: 1,
          covered_page_end_index: 1,
        }).id;
        return `#/s/${s.id}`;
      },
    });
    const chronicleTab = await waitFor(() => button('Crônica'), 'aba Crônica');
    click(chronicleTab);
    const epubBtn = await waitFor(
      () => document.querySelector<HTMLButtonElement>('button[aria-label="Exportar Volume 1 em EPUB"]'),
      'botão Exportar Volume 1 em EPUB',
    );
    expect(epubBtn).not.toBeNull();

    // Troca o formato para Markdown e verifica atualização do aria-label
    const fmtSelect = document.querySelector<HTMLSelectElement>(`[data-volume-export-format="${archId}"]`)!;
    fmtSelect.value = 'md';
    fmtSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(epubBtn.getAttribute('aria-label')).toBe('Salvar Volume 1 em Markdown');
  });

  it('retomada pós-F5: abre automaticamente o modal de decomposição quando o plano terminou em segundo plano', async () => {
    let sessionId = '';
    await boot({
      withKey: true,
      seed: (repos) => {
        const s = repos.sessions.create({ title: 'Retomada F5', system_rules: 'r', world_context: 'w' });
        sessionId = s.id;
        return '#/';
      },
    });
    // Dispara decomposição diretamente no servidor (como se tivesse terminado enquanto o usuário dava F5)
    gateway.queue(
      JSON.stringify({
        shared_context: 'Contexto retomado após F5.',
        parts: [
          { title: 'Parte A', prompt: 'Sub A retomado.' },
          { title: 'Parte B', prompt: 'Sub B retomado.' },
        ],
      }),
    );
    const res = await fetch(`/api/sessions/${sessionId}/narrative/decompose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player_instruction: 'Prompt longo original.' }),
    });
    expect(res.status).toBe(200);

    // Agora navega para a sessão -> modal deve abrir automaticamente já preenchido (recolhido)!
    location.hash = `#/s/${sessionId}`;
    const sharedToggle = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-decompose-shared-toggle]'),
      'modal de decomposição reaberto automaticamente após F5',
    );
    click(sharedToggle);
    expect((byLabel('Contexto compartilhado da sequência') as HTMLTextAreaElement).value).toBe('Contexto retomado após F5.');
    click(document.querySelector<HTMLButtonElement>('[data-decompose-part-toggle="1"]')!);
    expect((byLabel('Sub-prompt da Parte 1') as HTMLTextAreaElement).value).toBe('Sub A retomado.');
  });

  it('Ctrl+Enter aciona decomposição automaticamente em prompts longos (>= 1500 chars) no modo de narração normal', async () => {
    await boot({
      withKey: true,
      seed: (repos) => {
        const s = repos.sessions.create({ title: 'Atalho Decompor', system_rules: 'r', world_context: 'w' });
        return `#/s/${s.id}`;
      },
    });
    const ta = (await waitFor(
      () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Instrução para o Narrador"]'),
      'textarea da doca',
    ))!;
    type(ta, 'A'.repeat(1500));
    const decBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Decompor prompt em partes"]')!;
    expect(decBtn.getAttribute('data-decompose-suggest')).toBe('true');

    ta.focus();
    expect(document.activeElement).toBe(ta);
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    const startBtn = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-decompose-start="true"]'),
      'modal de decomposição aberto via Ctrl+Enter',
    );
    expect(startBtn).not.toBeNull();
    // O foco saiu do textarea de fundo e foi diretamente para o botão Decompor no modal
    expect(document.activeElement).toBe(startBtn);
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(true);
    // Tentativa de focar o textarea sob o modal é bloqueada pelo focus trap
    ta.focus();
    expect(document.activeElement).not.toBe(ta);
    // Não disparou nenhuma chamada direta ao Narrador
    expect(gateway.requests).toHaveLength(0);
  });

  it('Modo Diálogo manual: botão alterna no espaço de Decompor quando a caixa está vazia (com >= 1 página) e abre o cartão de preparação', async () => {
    await boot({
      withKey: true,
      seed: (repos) => {
        const s = repos.sessions.create({ title: 'Diálogo Manual', system_rules: 'r', world_context: 'w' });
        const p1 = repos.pages.append(s.id, { player_instruction: 'i1', generated_text: 'Alric caminha pela praça.' });
        const prev = repos.dialogues.create(s.id, 'Trever Adlas', 'Persona.');
        repos.dialogues.conclude(prev.id, p1.id);
        return `#/s/${s.id}`;
      },
    });
    const ta = (await waitFor(
      () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Instrução para o Narrador"]'),
      'textarea da doca',
    ))!;

    // Caixa vazia + >= 1 página -> botão vira "Iniciar Modo Diálogo"
    const startDlgBtn = document.querySelector<HTMLButtonElement>('button[data-start-dialogue="true"]')!;
    expect(startDlgBtn).not.toBeNull();
    expect(startDlgBtn.getAttribute('aria-label')).toBe('Iniciar Modo Diálogo');

    // Digitar texto -> alterna para "Decompor prompt em partes"
    type(ta, 'Comecei a digitar');
    expect(document.querySelector('button[data-start-dialogue="true"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Decompor prompt em partes"]')).not.toBeNull();

    // Limpar texto -> volta para "Iniciar Modo Diálogo"
    type(ta, '');
    const startAgain = document.querySelector<HTMLButtonElement>('button[data-start-dialogue="true"]')!;
    expect(startAgain).not.toBeNull();

    // Clicar abre direto o cartão de preparação no Tome com campo do protagonista, personagem e datalist de NPCs conhecidos
    click(startAgain);
    await waitFor(() => document.querySelector('[data-dialogue-setup="true"]'), 'cartão de preparação do diálogo');
    expect(document.querySelector('input[aria-label="Nome do protagonista"]')).not.toBeNull();
    const npcInput = document.querySelector<HTMLInputElement>('input[aria-label="Nome do personagem 1"]')!;
    expect(npcInput).not.toBeNull();
    expect(npcInput.getAttribute('list')).toBe('known-npcs-datalist');
    const opts = Array.from(document.querySelectorAll('#known-npcs-datalist option')).map((o) => o.getAttribute('value'));
    expect(opts).toContain('Trever Adlas');
  });

  it('índice exibe estatística de palavras, indicador de diálogo em linha dedicada, áudio (conforme tts_enabled) e permalink', async () => {
    await boot({
      withKey: true,
      seed: (repos) => {
        const s = repos.sessions.create({ title: 'Índice Completo', system_rules: 'r', world_context: 'w' });
        repos.sessions.enableShare(s.id);
        repos.pages.append(s.id, {
          player_instruction: 'i1',
          generated_text: 'Primeira página arquivada com dez palavras exatas aqui agora.',
          kind: 'dialogue',
          npc_name: 'Elena',
        });
        repos.pages.archiveRange(s.id, 1, 1);
        repos.archives.create(s.id, {
          title: 'Vol 1',
          summary_text: 'Sinopse 1',
          covered_page_start_index: 1,
          covered_page_end_index: 1,
        });
        repos.pages.append(s.id, {
          player_instruction: 'i2',
          generated_text: 'palavra '.repeat(1420).trim(),
          kind: 'dialogue',
          npc_name: 'Marcus',
        });
        repos.pages.append(s.id, {
          player_instruction: 'i3',
          generated_text: 'Última página curta.',
        });
        return `#/s/${s.id}`;
      },
    });

    const row2 = await waitFor(() => document.querySelector<HTMLElement>('[data-index-page-row="2"]'), 'linha Página 2 no índice');
    const stat2 = row2.querySelector<HTMLElement>('[data-index-page-stats="2"]')!;
    expect(stat2.textContent).toBe('1,4k pal.');
    expect(stat2.title).toContain('1.420 palavras');

    // Badge de diálogo fica em linha dedicada (2º filho da linha, fora do botão da linha principal)
    expect(row2.children).toHaveLength(2);
    expect(row2.children[1]!.querySelector('[data-index-badge="dialogue"]')?.textContent).toContain('Diálogo com Marcus');

    // Com tts_enabled = true e share_enabled = true: Ouvir + Reproduzir a partir daqui + Permalink
    expect(row2.querySelector('button[aria-label="Ouvir esta página"]')).not.toBeNull();
    expect(row2.querySelector('button[aria-label="Reproduzir a partir daqui"]')).not.toBeNull();
    expect(row2.querySelector('button[aria-label="Copiar permalink da página"]')).not.toBeNull();

    // Liga "Mostrar páginas arquivadas em crônicas" e valida linha arquivada (estatística + áudio + permalink + diálogo em linha dedicada)
    const toggleArchived = byLabel('Mostrar páginas arquivadas em crônicas') as HTMLInputElement;
    toggleArchived.checked = true;
    toggleArchived.dispatchEvent(new Event('change', { bubbles: true }));
    const archRow = await waitFor(() => document.querySelector<HTMLElement>('[data-index-archived-row="1"]'), 'linha arquivada no índice');
    expect(archRow.querySelector('[data-index-page-stats="1"]')?.textContent).toBe('9 pal.');
    expect(archRow.querySelector('button[aria-label="Ouvir esta página"]')).not.toBeNull();
    expect(archRow.querySelector('button[aria-label="Reproduzir a partir daqui"]')).toBeNull();
    expect(archRow.querySelector('button[aria-label="Copiar permalink da página"]')).not.toBeNull();
    expect(archRow.children).toHaveLength(2);
    expect(archRow.children[1]!.querySelector('[data-index-badge="dialogue"]')?.textContent).toContain('Diálogo com Elena');
  });

  it('índice oculta botões de áudio quando tts_enabled = false, mantendo estatística e permalink', async () => {
    await boot({
      withKey: true,
      seed: (repos) => {
        repos.settings.set('tts_enabled', '0');
        const s = repos.sessions.create({ title: 'Índice Sem Áudio', system_rules: 'r', world_context: 'w' });
        repos.sessions.enableShare(s.id);
        repos.pages.append(s.id, { player_instruction: 'i1', generated_text: 'Cinco palavras nesta página aqui.' });
        return `#/s/${s.id}`;
      },
    });
    const row1 = await waitFor(() => document.querySelector<HTMLElement>('[data-index-page-row="1"]'), 'linha Página 1 sem áudio');
    expect(row1.querySelector('[data-index-page-stats="1"]')?.textContent).toBe('5 pal.');
    expect(row1.querySelector('button[aria-label="Ouvir esta página"]')).toBeNull();
    expect(row1.querySelector('button[aria-label="Reproduzir a partir daqui"]')).toBeNull();
    expect(row1.querySelector('button[aria-label="Copiar permalink da página"]')).not.toBeNull();
  });

  it('aba Opções da Crônica exibe botão de Estatísticas abaixo de Compartilhamento e abre modal com gráficos SVG', async () => {
    await boot({
      withKey: true,
      seed: (repos) => {
        const s = repos.sessions.create({ title: 'Crônica Estatística', system_rules: 'r', world_context: 'w' });
        repos.pages.append(s.id, {
          player_instruction: 'Comece a jornada.',
          generated_text: 'palavra '.repeat(300).trim(),
          model_identifier: 'gemini-4-hydrogen',
        });
        repos.pages.archiveRange(s.id, 1, 1);
        repos.archives.create(s.id, {
          title: 'Abertura',
          summary_text: 'resumo '.repeat(30).trim(),
          covered_page_start_index: 1,
          covered_page_end_index: 1,
        });
        repos.pages.append(s.id, {
          player_instruction: null,
          generated_text: 'fala '.repeat(150).trim(),
          model_identifier: 'gemini-4-hydrogen',
          kind: 'dialogue',
          npc_name: 'Elena',
        });
        return `#/s/${s.id}`;
      },
    });

    const optTab = await waitFor(() => byLabel('Opções da Crônica'), 'aba Opções da Crônica');
    click(optTab);
    const openStatsBtn = await waitFor(
      () => document.querySelector<HTMLButtonElement>('[data-open-stats]'),
      'botão Mostrar estatísticas da crônica',
    );
    expect(openStatsBtn.textContent).toContain('Mostrar estatísticas da crônica');
    click(openStatsBtn);

    const summary = await waitFor(() => document.querySelector('[data-stats-summary]'), 'modal de estatísticas');
    expect(summary.textContent).toContain('450');
    const pagesSvg = document.querySelector('[data-stats-chart="pages"]')!;
    const timelineSvg = document.querySelector('[data-stats-chart="timeline"]')!;
    expect(pagesSvg).not.toBeNull();
    expect(timelineSvg).not.toBeNull();
    // Garante que os SVGs usam as variáveis reais do motor de temas (light/dark aware)
    expect(pagesSvg.innerHTML).toContain('var(--text-muted)');
    expect(pagesSvg.innerHTML).toContain('var(--text-strong)');
    expect(pagesSvg.innerHTML).toContain('var(--border)');
    expect(pagesSvg.innerHTML).not.toContain('var(--muted)');
    expect(timelineSvg.innerHTML).toContain('var(--text-muted)');
    expect(document.querySelector('[data-stats-volumes]')?.textContent).toContain('Volume 1 — Abertura');
    expect(document.querySelector('[data-stats-npcs]')?.textContent).toContain('Elena');
    expect(document.querySelector('[data-stats-models]')?.textContent).toContain('gemini-4-hydrogen');
  });
});
