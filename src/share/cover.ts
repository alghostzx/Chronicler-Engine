import { createHash } from 'node:crypto';
import { Resvg } from '@resvg/resvg-js';
import type { ShareCoversRepository } from '../db/repositories/shareCovers.js';

export interface CoverInput {
  cacheKey: string;
  sessionId: string;
  theme: string;
  /** Título principal em destaque no centro da capa (crônica ou título do volume). */
  title: string;
  /** Título da série/crônica acima do título principal (usado em volumes nomeados). */
  seriesTitle?: string | null;
  /** Rótulo principal abaixo do divisor (ex.: "Página 12" ou "Volume 2"). */
  label: string;
  /** Subtítulo opcional (ex.: "Páginas 1 a 24" em volumes). */
  sublabel?: string | null;
  /** Quando preenchido, renderiza o selo de diálogo ("Diálogo com {NPC}"). */
  dialogueNpc?: string | null;
}

interface ThemeVisual {
  bgOuter: string;
  bgInner: string;
  accent: string;
  title: string;
  muted: string;
  border: string;
  fontDisplay: string;
  fontBody: string;
  ornament: (accent: string, border: string) => string;
}

const THEME_VISUALS: Record<string, ThemeVisual> = {
  medieval: {
    bgOuter: '#1e1710',
    bgInner: '#2a2016',
    accent: '#d99a4e',
    title: '#f3e4c0',
    muted: '#a8946f',
    border: '#5a452b',
    fontDisplay: 'DejaVu Serif, Georgia, serif',
    fontBody: 'DejaVu Serif, Georgia, serif',
    ornament: (a, b) => `
      <rect x="44" y="44" width="712" height="1112" rx="10" fill="none" stroke="${b}" stroke-width="3"/>
      <rect x="60" y="60" width="680" height="1080" rx="6" fill="none" stroke="${a}" stroke-width="1.5" stroke-opacity="0.7"/>
      <path d="M44 120 L120 44 M756 120 L680 44 M44 1080 L120 1156 M756 1080 L680 1156" stroke="${a}" stroke-width="2" stroke-opacity="0.75"/>
      <g transform="translate(400 225)" fill="none" stroke="${a}">
        <polygon points="0,-54 44,0 0,54 -44,0" stroke-width="2.5"/>
        <polygon points="0,-36 28,0 0,36 -28,0" stroke-width="1.5" stroke-opacity="0.8"/>
        <circle cx="0" cy="0" r="9" fill="${a}"/>
        <path d="M-120,0 L-56,0 M56,0 L120,0" stroke-width="1.5" stroke-opacity="0.6"/>
        <circle cx="-132" cy="0" r="3.5" fill="${a}"/>
        <circle cx="132" cy="0" r="3.5" fill="${a}"/>
      </g>`,
  },
  aventura: {
    bgOuter: '#12110f',
    bgInner: '#182d31',
    accent: '#2ecc71',
    title: '#fbbf24',
    muted: '#98bbb6',
    border: '#2f5459',
    fontDisplay: 'DejaVu Serif, Georgia, serif',
    fontBody: 'DejaVu Serif, Georgia, serif',
    ornament: (a, b) => `
      <rect x="42" y="42" width="716" height="1116" rx="14" fill="none" stroke="${b}" stroke-width="3"/>
      <rect x="58" y="58" width="684" height="1084" rx="10" fill="none" stroke="${a}" stroke-width="1.5" stroke-opacity="0.55" stroke-dasharray="10 6"/>
      <g transform="translate(400 225)">
        <circle cx="0" cy="0" r="58" fill="none" stroke="${b}" stroke-width="2"/>
        <circle cx="0" cy="0" r="46" fill="none" stroke="${a}" stroke-width="1.2" stroke-opacity="0.7"/>
        <polygon points="0,-54 11,-11 54,0 11,11 0,54 -11,11 -54,0 -11,-11" fill="#fbbf24" fill-opacity="0.9"/>
        <polygon points="0,-36 7,-7 36,0 7,7 0,36 -7,7 -36,0 -7,-7" fill="${a}"/>
        <circle cx="0" cy="0" r="6" fill="#182d31"/>
      </g>`,
  },
  cyberpunk: {
    bgOuter: '#0d1117',
    bgInner: '#161b22',
    accent: '#ff0055',
    title: '#00ffcc',
    muted: '#8b949e',
    border: '#30363d',
    fontDisplay: 'DejaVu Sans Mono, monospace',
    fontBody: 'DejaVu Sans Mono, monospace',
    ornament: (a, b) => `
      <path d="M72 44 H728 L756 72 V1128 L728 1156 H72 L44 1128 V72 Z" fill="none" stroke="${b}" stroke-width="2.5"/>
      <path d="M44 130 V72 L72 44 H150 M650 44 H728 L756 72 V130 M44 1070 V1128 L72 1156 H150 M650 1156 H728 L756 1128 V1070" fill="none" stroke="${a}" stroke-width="4"/>
      <g transform="translate(400 220)" stroke="#00ffcc" fill="none">
        <polygon points="0,-48 42,-24 42,24 0,48 -42,24 -42,-24" stroke-width="2.5"/>
        <polygon points="0,-28 24,-14 24,14 0,28 -24,14 -24,-14" stroke="${a}" stroke-width="2"/>
        <path d="M-140,0 H-54 M54,0 H140" stroke="${a}" stroke-width="2" stroke-opacity="0.7"/>
      </g>`,
  },
  'pos-apocaliptico': {
    bgOuter: '#1c1a17',
    bgInner: '#26231f',
    accent: '#c86432',
    title: '#e8dccf',
    muted: '#a09282',
    border: '#4a443b',
    fontDisplay: 'DejaVu Sans Mono, monospace',
    fontBody: 'DejaVu Sans Mono, monospace',
    ornament: (a, b) => `
      <rect x="46" y="46" width="708" height="1108" fill="none" stroke="${b}" stroke-width="4"/>
      <rect x="62" y="62" width="676" height="1076" fill="none" stroke="${a}" stroke-width="1.5" stroke-dasharray="14 8 4 8" stroke-opacity="0.75"/>
      <g transform="translate(400 222)" fill="none" stroke="${a}">
        <circle cx="0" cy="0" r="46" stroke-width="3"/>
        <path d="M-64,0 H-20 M20,0 H64 M0,-64 V-20 M0,20 V64" stroke-width="3"/>
        <circle cx="0" cy="0" r="10" fill="${a}"/>
      </g>`,
  },
  contemporaneo: {
    bgOuter: '#0f1115',
    bgInner: '#171a21',
    accent: '#60a5fa',
    title: '#f9fafb',
    muted: '#9ca3af',
    border: '#343a48',
    fontDisplay: 'DejaVu Sans, sans-serif',
    fontBody: 'DejaVu Serif, Georgia, serif',
    ornament: (a, b) => `
      <rect x="52" y="52" width="696" height="1096" rx="8" fill="none" stroke="${b}" stroke-width="2"/>
      <rect x="52" y="52" width="10" height="1096" rx="4" fill="${a}"/>
      <g transform="translate(400 218)">
        <circle cx="0" cy="0" r="38" fill="none" stroke="${a}" stroke-width="2.5"/>
        <line x1="-110" y1="0" x2="-52" y2="0" stroke="${b}" stroke-width="2"/>
        <line x1="52" y1="0" x2="110" y2="0" stroke="${b}" stroke-width="2"/>
        <rect x="-12" y="-12" width="24" height="24" transform="rotate(45)" fill="${a}" fill-opacity="0.85"/>
      </g>`,
  },
};

function escXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ['Crônica'];
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = w.length > maxChars ? `${w.slice(0, maxChars - 1)}…` : w;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  // Se sobrou texto além de maxLines, adiciona reticências na última linha
  const consumed = lines.join(' ').replace(/…$/, '').length;
  if (consumed < text.trim().length && lines.length === maxLines) {
    const last = lines[lines.length - 1]!;
    if (!last.endsWith('…')) lines[lines.length - 1] = `${last.slice(0, Math.max(1, maxChars - 1))}…`;
  }
  return lines;
}

/** Calcula o fingerprint determinístico da capa para invalidação automática de cache. */
export function coverFingerprint(input: Omit<CoverInput, 'cacheKey' | 'sessionId'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        v: 1,
        theme: input.theme,
        title: input.title,
        seriesTitle: input.seriesTitle ?? null,
        label: input.label,
        sublabel: input.sublabel ?? null,
        dialogueNpc: input.dialogueNpc ?? null,
      }),
    )
    .digest('hex');
}

/** Monta o SVG vetorial da capa de livro (800×1200) usando a paleta escura do tema. */
export function buildCoverSvg(input: Omit<CoverInput, 'cacheKey' | 'sessionId'>): string {
  const v = THEME_VISUALS[input.theme] ?? THEME_VISUALS.medieval!;
  const seriesClean = input.seriesTitle?.trim() || '';
  const seriesLines = seriesClean ? wrapText(seriesClean, 30, 2) : [];
  const seriesLineHeight = 32;
  const seriesStartY = 336;
  const seriesSvg = seriesLines
    .map(
      (line, i) =>
        `<text x="400" y="${seriesStartY + i * seriesLineHeight}" text-anchor="middle" fill="${v.muted}" font-family="${v.fontDisplay}" font-size="22" font-weight="600" letter-spacing="2.5">${escXml(line.toUpperCase())}</text>`,
    )
    .join('\n  ');

  const titleLen = input.title.trim().length;
  const titleSize = seriesClean
    ? titleLen > 48
      ? 42
      : titleLen > 24
        ? 52
        : 62
    : titleLen > 52
      ? 42
      : titleLen > 28
        ? 50
        : 58;
  const maxChars = titleLen > 52 ? 24 : titleLen > 28 ? 20 : 17;
  const titleLines = wrapText(input.title, maxChars, 4);
  const lineHeight = Math.round(titleSize * 1.24);
  const centerY = seriesClean ? 470 + (seriesLines.length - 1) * 16 : 420;
  const titleStartY = centerY - Math.round(((titleLines.length - 1) * lineHeight) / 2);

  const titleSvg = titleLines
    .map(
      (line, i) =>
        `<text x="400" y="${titleStartY + i * lineHeight}" text-anchor="middle" fill="${v.title}" font-family="${v.fontDisplay}" font-size="${titleSize}" font-weight="700">${escXml(line)}</text>`,
    )
    .join('\n  ');

  const dividerY = Math.max(seriesClean ? 620 : 570, titleStartY + titleLines.length * lineHeight + 36);
  const labelY = dividerY + 86;
  const sublabelY = labelY + 46;

  const dialogueText =
    input.dialogueNpc !== undefined && input.dialogueNpc !== null
      ? input.dialogueNpc.trim()
        ? `Diálogo com ${input.dialogueNpc.trim()}`
        : 'Diálogo'
      : null;
  const dialogueLine = dialogueText ? wrapText(dialogueText, 34, 1)[0]! : null;
  const badgeY = (input.sublabel ? sublabelY : labelY) + 74;
  const badgeSvg = dialogueLine
    ? `
  <g transform="translate(400 ${badgeY})">
    <rect x="-250" y="-30" width="500" height="60" rx="30" fill="${v.bgOuter}" stroke="${v.accent}" stroke-width="2"/>
    <path d="M-212,-10 h22 a5,5 0 0 1 5,5 v12 a5,5 0 0 1 -5,5 h-10 l-7,6 v-6 h-5 a5,5 0 0 1 -5,-5 v-12 a5,5 0 0 1 5,-5 z" fill="none" stroke="${v.accent}" stroke-width="2.2"/>
    <text x="14" y="8" text-anchor="middle" fill="${v.title}" font-family="${v.fontBody}" font-size="23" font-weight="700">${escXml(dialogueLine)}</text>
  </g>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200" viewBox="0 0 800 1200">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${v.bgOuter}"/>
      <stop offset="50%" stop-color="${v.bgInner}"/>
      <stop offset="100%" stop-color="${v.bgOuter}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="32%" r="55%">
      <stop offset="0%" stop-color="${v.accent}" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="${v.bgOuter}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="800" height="1200" fill="url(#bg)"/>
  <rect width="800" height="1200" fill="url(#glow)"/>
  ${v.ornament(v.accent, v.border)}
  ${seriesSvg}
  ${titleSvg}
  <line x1="210" y1="${dividerY}" x2="590" y2="${dividerY}" stroke="${v.accent}" stroke-width="2" stroke-opacity="0.8"/>
  <circle cx="400" cy="${dividerY}" r="5" fill="${v.accent}"/>
  <text x="400" y="${labelY}" text-anchor="middle" fill="${v.accent}" font-family="${v.fontDisplay}" font-size="40" font-weight="700" letter-spacing="3">${escXml(input.label.toUpperCase())}</text>
  ${
    input.sublabel
      ? `<text x="400" y="${sublabelY}" text-anchor="middle" fill="${v.muted}" font-family="${v.fontBody}" font-size="25">${escXml(input.sublabel)}</text>`
      : ''
  }
  ${badgeSvg}
  <line x1="250" y1="1040" x2="550" y2="1040" stroke="${v.border}" stroke-width="1.5"/>
  <text x="400" y="1084" text-anchor="middle" fill="${v.muted}" font-family="${v.fontDisplay}" font-size="18" letter-spacing="6">CHRONICLER ENGINE</text>
</svg>`;
}

/** Renderiza a capa PNG (800×1200) ou devolve a versão em cache se o fingerprint não mudou. */
export function getOrRenderCover(cache: ShareCoversRepository, input: CoverInput): Buffer {
  const fingerprint = coverFingerprint(input);
  const cached = cache.get(input.cacheKey, fingerprint);
  if (cached) return cached;

  const svg = buildCoverSvg(input);
  const png = Buffer.from(
    new Resvg(svg, {
      font: {
        loadSystemFonts: true,
        defaultFontFamily: 'DejaVu Serif',
      },
    })
      .render()
      .asPng(),
  );
  cache.save({
    cacheKey: input.cacheKey,
    sessionId: input.sessionId,
    theme: input.theme,
    fingerprint,
    png,
  });
  return png;
}
