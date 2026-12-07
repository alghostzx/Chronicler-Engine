import { randomBytes } from 'node:crypto';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_V4_PARTICIPANT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-p\d+$/i;
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let lastMs = -1;
let lastSeq = 0;

/**
 * Gera um UUIDv7 (RFC 9562): 48 bits de timestamp Unix em milissegundos (big-endian),
 * versão `7`, variante RFC 4122 (`10xx`) e bits aleatórios/monotônicos dentro do mesmo ms.
 */
export function uuidv7(timestampMs?: number): string {
  const bytes = randomBytes(16);
  let ms = timestampMs !== undefined ? Math.max(0, Math.floor(timestampMs)) : Date.now();

  if (timestampMs === undefined) {
    if (ms <= lastMs) {
      ms = lastMs;
      lastSeq = (lastSeq + 1) & 0x0fff;
      if (lastSeq === 0) {
        ms += 1;
        lastMs = ms;
      }
    } else {
      lastMs = ms;
      lastSeq = ((bytes[6]! & 0x0f) << 8) | bytes[7]!;
    }
    bytes[6] = 0x70 | ((lastSeq >> 8) & 0x0f);
    bytes[7] = lastSeq & 0xff;
  } else {
    bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  }

  // 48-bit big-endian Unix ms timestamp
  const hi = Math.floor(ms / 0x10000);
  const lo = ms % 0x10000;
  bytes[0] = (hi >>> 24) & 0xff;
  bytes[1] = (hi >>> 16) & 0xff;
  bytes[2] = (hi >>> 8) & 0xff;
  bytes[3] = hi & 0xff;
  bytes[4] = (lo >>> 8) & 0xff;
  bytes[5] = lo & 0xff;

  // Variant 10xxxxxx
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Converte `created_at` do SQLite (`YYYY-MM-DD HH:MM:SS` UTC ou ISO) em milissegundos Unix. */
export function parseSqliteTimestampMs(value: string | null | undefined, fallbackMs = Date.now()): number {
  if (!value) return fallbackMs;
  const trimmed = value.trim();
  if (!trimmed) return fallbackMs;
  const iso = trimmed.includes('T') ? trimmed : `${trimmed.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/** Retorna true se o ID for um UUIDv4 (ou o padrão legado `<uuidv4>-p1` criado na migração v8). */
export function isLegacyUuidV4(id: string): boolean {
  return UUID_V4_RE.test(id) || UUID_V4_PARTICIPANT_RE.test(id);
}

/** Retorna true se o ID for um UUIDv7 válido (RFC 9562). */
export function isUuidV7(id: string): boolean {
  return UUID_V7_RE.test(id);
}
