/** Ícones SVG inline (traço de 24×24). Sem dependências externas e sem innerHTML. */

type Shape = [tag: 'path' | 'circle' | 'rect' | 'polyline' | 'line', attrs: Record<string, string>];

const ICONS = {
  /** Biblioteca de crônicas. */
  library: [
    ['path', { d: 'm16 6 4 14' }],
    ['path', { d: 'M12 6v14' }],
    ['path', { d: 'M8 8v12' }],
    ['path', { d: 'M4 4v16' }],
  ],
  /** Salvar/baixar arquivo. */
  download: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '7 10 12 15 17 10' }],
    ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }],
  ],
  /** Painel lateral de contexto. */
  panel: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
    ['path', { d: 'M15 3v18' }],
  ],
  palette: [
    ['circle', { cx: '13.5', cy: '6.5', r: '0.5' }],
    ['circle', { cx: '17.5', cy: '10.5', r: '0.5' }],
    ['circle', { cx: '8.5', cy: '7.5', r: '0.5' }],
    ['circle', { cx: '6.5', cy: '12.5', r: '0.5' }],
    [
      'path',
      {
        d: 'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z',
      },
    ],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 2v2' }],
    ['path', { d: 'M12 20v2' }],
    ['path', { d: 'm4.93 4.93 1.41 1.41' }],
    ['path', { d: 'm17.66 17.66 1.41 1.41' }],
    ['path', { d: 'M2 12h2' }],
    ['path', { d: 'M20 12h2' }],
    ['path', { d: 'm6.34 17.66-1.41 1.41' }],
    ['path', { d: 'm19.07 4.93-1.41 1.41' }],
  ],
  moon: [['path', { d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }]],
  monitor: [
    ['rect', { x: '2', y: '3', width: '20', height: '14', rx: '2' }],
    ['path', { d: 'M8 21h8' }],
    ['path', { d: 'M12 17v4' }],
  ],
  check: [['polyline', { points: '20 6 9 17 4 12' }]],
  /** Editar o texto da página: lápis. */
  pencil: [
    ['path', { d: 'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z' }],
    ['path', { d: 'm15 5 4 4' }],
  ],
  /** Editar o prompt (a instrução enviada ao Narrador) e re-gerar: balão de fala com linhas de texto. */
  prompt: [
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
    ['path', { d: 'M7 8h10' }],
    ['path', { d: 'M7 12h6' }],
  ],
  /** Página de diálogo (selo do cabeçalho): dois balões de fala. */
  dialogue: [
    ['path', { d: 'M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z' }],
    ['path', { d: 'M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1' }],
  ],
  /** Refazer o diálogo: balão de fala com seta circular. */
  redoDialogue: [
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
    ['path', { d: 'M15.5 10a3.5 3.5 0 1 1-1.03-2.47' }],
    ['polyline', { points: '14.5 5.5 14.5 7.5 12.5 7.5' }],
  ],
  /** Narrar o diálogo (o Narrador escreve a prosa em volta das falas): pena de escrever. */
  narrateDialogue: [
    ['path', { d: 'M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5z' }],
    ['line', { x1: '16', y1: '8', x2: '2', y2: '22' }],
    ['line', { x1: '17.5', y1: '15', x2: '9', y2: '15' }],
  ],
  /** Ramificar a história a partir da página: bifurcação. */
  branch: [
    ['line', { x1: '6', y1: '3', x2: '6', y2: '15' }],
    ['circle', { cx: '18', cy: '6', r: '3' }],
    ['circle', { cx: '6', cy: '18', r: '3' }],
    ['path', { d: 'M18 9a9 9 0 0 1-9 9' }],
  ],
  /** Inspecionar/expandir item recolhido: lupa com "+". */
  zoomIn: [
    ['circle', { cx: '11', cy: '11', r: '8' }],
    ['line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }],
    ['line', { x1: '11', y1: '8', x2: '11', y2: '14' }],
    ['line', { x1: '8', y1: '11', x2: '14', y2: '11' }],
  ],
  /** Recolher item expandido: lupa com "-". */
  zoomOut: [
    ['circle', { cx: '11', cy: '11', r: '8' }],
    ['line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }],
    ['line', { x1: '8', y1: '11', x2: '14', y2: '11' }],
  ],
  /** Estatísticas da crônica: gráfico de barras. */
  barChart: [
    ['line', { x1: '18', y1: '20', x2: '18', y2: '10' }],
    ['line', { x1: '12', y1: '20', x2: '12', y2: '4' }],
    ['line', { x1: '6', y1: '20', x2: '6', y2: '14' }],
  ],
  /** Ler um volume (páginas já consumidas pela crônica): livro aberto (🕮). */
  book: [
    ['path', { d: 'M12 7v14' }],
    ['path', { d: 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z' }],
  ],
  /** Aba Índice da gaveta: página pautada (🗎). */
  pageIndex: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
    ['line', { x1: '8', y1: '13', x2: '16', y2: '13' }],
    ['line', { x1: '8', y1: '17', x2: '16', y2: '17' }],
    ['line', { x1: '8', y1: '9', x2: '10', y2: '9' }],
  ],
  /** Aba Mundo da gaveta: globo terrestre com meridianos e paralelos (🌍︎). */
  world: [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['path', { d: 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20' }],
    ['path', { d: 'M2 12h20' }],
  ],
  /** Aba Regras da gaveta: balança de pratos (⚖). */
  rules: [
    ['path', { d: 'm16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z' }],
    ['path', { d: 'm2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z' }],
    ['path', { d: 'M7 21h10' }],
    ['path', { d: 'M12 3v18' }],
    ['path', { d: 'M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2' }],
  ],
  /** Aba Modelo da gaveta: quatro losangos em cruz (❖). */
  model: [
    ['path', { d: 'M12 2 15 6.5 12 11 9 6.5Z' }],
    ['path', { d: 'M12 13 15 17.5 12 22 9 17.5Z' }],
    ['path', { d: 'M2 12 6.5 9 11 12 6.5 15Z' }],
    ['path', { d: 'M13 12 17.5 9 22 12 17.5 15Z' }],
  ],
  /** Aba Voz da gaveta: silhueta falando com ondas sonoras (🗣︎). */
  voice: [
    ['path', { d: 'M9 4a5 5 0 0 0-5 5v2a3 3 0 0 0 1.5 2.6L4 19h9l-1-3.5h1.5A1.5 1.5 0 0 0 15 14v-2l1.5-1.5L14 8a5 5 0 0 0-5-4Z' }],
    ['path', { d: 'M18.5 9.5a3.5 3.5 0 0 1 0 5' }],
    ['path', { d: 'M21 7a7 7 0 0 1 0 10' }],
  ],
  /** Ouvir a página (narração): alto-falante com ondas. */
  volume: [
    ['path', { d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }],
    ['path', { d: 'M16 9a5 5 0 0 1 0 6' }],
    ['path', { d: 'M19.364 18.364a9 9 0 0 0 0-12.728' }],
  ],
  /** Tocar. */
  play: [['path', { d: 'M6 4v16l14-8z' }]],
  /** Reproduzir a partir daqui (reprodução contínua): lista de páginas com seta de tocar. */
  playFrom: [
    ['path', { d: 'M3 6h12' }],
    ['path', { d: 'M3 12h8' }],
    ['path', { d: 'M3 18h8' }],
    ['path', { d: 'M15 10.5 21 14.5 15 18.5z' }],
  ],
  /** Página anterior / próxima (reprodução contínua): seta com barra. */
  skipBack: [
    ['path', { d: 'M19 20 9 12l10-8z' }],
    ['line', { x1: '5', y1: '19', x2: '5', y2: '5' }],
  ],
  skipForward: [
    ['path', { d: 'm5 4 10 8-10 8z' }],
    ['line', { x1: '19', y1: '5', x2: '19', y2: '19' }],
  ],
  /** Mais opções: três pontos. */
  more: [
    ['circle', { cx: '12', cy: '5', r: '1' }],
    ['circle', { cx: '12', cy: '12', r: '1' }],
    ['circle', { cx: '12', cy: '19', r: '1' }],
  ],
  /** Interromper. */
  stop: [['rect', { x: '6', y: '6', width: '12', height: '12', rx: '1.5' }]],
  /** Pausar. */
  pause: [
    ['rect', { x: '6', y: '4', width: '4', height: '16', rx: '1' }],
    ['rect', { x: '14', y: '4', width: '4', height: '16', rx: '1' }],
  ],
  /** Gerar de novo / tentar de novo: seta circular. */
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
  ],
  /** Apagar. */
  trash: [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }],
    ['path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }],
  ],
  /** Cancelar / fechar. */
  close: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ],
  /** Trabalhando (gira por CSS). */
  loader: [['path', { d: 'M21 12a9 9 0 1 1-6.219-8.56' }]],
  /** Voltar. */
  back: [
    ['path', { d: 'm12 19-7-7 7-7' }],
    ['path', { d: 'M19 12H5' }],
  ],
  /** Copiar permalink (elo de corrente). */
  link: [
    ['path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' }],
    ['path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' }],
  ],
  /** Aba Opções da Crônica (engrenagem). */
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    [
      'path',
      {
        d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
      },
    ],
  ],
  /** Enviar / Falar (seta para cima). */
  sendUp: [
    ['path', { d: 'M12 19V5' }],
    ['path', { d: 'm5 12 7-7 7 7' }],
  ],
  /** Restaurar padrão / desfazer (seta curva para trás). */
  undo: [
    ['path', { d: 'M3 7v6h6' }],
    ['path', { d: 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13' }],
  ],
  /** Revisar / enriquecer com IA (brilhos). */
  sparkles: [
    ['path', { d: 'M12 3 9.5 9.5 3 12l6.5 2.5L12 21l2.5-6.5L21 12l-6.5-2.5Z' }],
  ],
  /** Decompor prompt longo em partes (camadas). */
  layers: [
    ['path', { d: 'M12 2 2 7l10 5 10-5-10-5Z' }],
    ['polyline', { points: '2 17 12 22 22 17' }],
    ['polyline', { points: '2 12 12 17 22 12' }],
  ],
} satisfies Record<string, Shape[]>;

export type IconName = keyof typeof ICONS;

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Cria um ícone decorativo (aria-hidden); o rótulo fica no botão que o contém. */
export function icon(name: IconName, size = 18): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const attrs: Record<string, string> = {
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
    class: name === 'loader' ? 'shrink-0 audio-spin' : 'shrink-0',
  };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  for (const [tag, a] of ICONS[name] as Shape[]) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(a)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}
