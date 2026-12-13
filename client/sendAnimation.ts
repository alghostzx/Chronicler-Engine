/**
 * Micro-animação de envio: condensa o texto digitado em uma orbe luminosa na cor do tema (`--accent`)
 * que voa em arco suave com rastro curto até o cartão fantasma do Narrador ou o fim do Modo Diálogo.
 *
 * As âncoras de origem e destino são consultadas dinamicamente a cada frame (`requestAnimationFrame`),
 * acompanhando em tempo real o fechamento do teclado virtual no celular e a rolagem do Tome.
 *
 * Respeita `prefers-reduced-motion: reduce` e é no-op em ambientes sem layout (ex.: jsdom).
 */

export interface SendOrigin {
  rect: DOMRect;
  previewText: string;
}

function reducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Captura geometria inicial e prévia do texto da `<textarea>` antes de esvaziá-la. */
export function captureSendOrigin(ta: HTMLTextAreaElement | null): SendOrigin | null {
  if (!ta || reducedMotion()) return null;
  const rect = ta.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    rect,
    previewText: ta.value.trim().slice(0, 320),
  };
}

function quadBezier(p0: number, p1: number, p2: number, t: number): number {
  const u = 1 - t;
  return u * u * p0 + 2 * u * t * p1 + t * t * p2;
}

function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
}

function measureOriginPoint(originEl: HTMLElement | null, fallback: DOMRect): { x: number; y: number; rect: DOMRect } {
  const r = originEl?.isConnected ? originEl.getBoundingClientRect() : null;
  const rect = r && r.width > 0 && r.height > 0 ? r : fallback;
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + Math.min(rect.height / 2, 48),
    rect,
  };
}

function measureTargetPoint(targetEl: HTMLElement | null, fallback: DOMRect, originTop: number): { x: number; y: number; rect: DOMRect } {
  const r = targetEl?.isConnected ? targetEl.getBoundingClientRect() : null;
  const rect = r && (r.width > 0 || r.height > 0) ? r : fallback;
  const x = rect.left + Math.min(rect.width * 0.25, 140);
  const y = Math.max(64, Math.min(rect.top + 36, originTop - 24));
  return { x, y, rect };
}

/**
 * Dispara a animação de condensação → voo em arco da orbe com rastro → pulso na chegada,
 * recalculando origem e destino a cada frame para acompanhar mudanças de layout (ex.: teclado fechando).
 */
export function launchSendSpark(
  origin: SendOrigin | null,
  getOriginEl: () => HTMLElement | null,
  getTargetEl: () => HTMLElement | null,
): void {
  if (!origin || reducedMotion() || typeof requestAnimationFrame !== 'function') return;

  const initialTargetEl = getTargetEl();
  const initialTargetRect = initialTargetEl?.getBoundingClientRect();
  if (!initialTargetRect || (initialTargetRect.width <= 0 && initialTargetRect.height <= 0)) return;

  let lastOriginRect = origin.rect;
  let lastTargetRect = initialTargetRect;

  // Fase 1: bloco fantasma que condensa acompanhando a posição atual da caixa (~190 ms)
  const ghostBox = document.createElement('div');
  ghostBox.className = 'send-condense';
  ghostBox.style.width = `${origin.rect.width}px`;
  ghostBox.style.height = `${Math.min(origin.rect.height, 220)}px`;
  ghostBox.style.left = `${origin.rect.left}px`;
  ghostBox.style.top = `${origin.rect.top}px`;
  ghostBox.textContent = origin.previewText;
  document.body.appendChild(ghostBox);

  const condenseStart = performance.now();
  const trackCondense = (now: number) => {
    const elapsed = now - condenseStart;
    if (elapsed >= 200 || !ghostBox.isConnected) {
      ghostBox.remove();
      return;
    }
    const o = measureOriginPoint(getOriginEl(), lastOriginRect);
    lastOriginRect = o.rect;
    ghostBox.style.left = `${o.rect.left}px`;
    ghostBox.style.top = `${o.rect.top}px`;
    requestAnimationFrame(trackCondense);
  };
  requestAnimationFrame(trackCondense);

  // Fase 2: orbe + rastro curto em curva Bézier quadrática com âncoras dinâmicas (~360 ms, começa aos 110 ms)
  window.setTimeout(() => {
    const TRAIL_COUNT = 4;
    const orb = document.createElement('div');
    orb.className = 'send-orb';
    const trails: HTMLDivElement[] = [];
    for (let i = 0; i < TRAIL_COUNT; i++) {
      const dot = document.createElement('div');
      dot.className = 'send-orb-trail';
      const scale = 0.78 - i * 0.14;
      dot.style.opacity = '0';
      dot.dataset.scale = String(scale);
      document.body.appendChild(dot);
      trails.push(dot);
    }
    document.body.appendChild(orb);

    const duration = 360;
    const t0 = performance.now();

    const step = (now: number) => {
      const raw = Math.min(1, (now - t0) / duration);
      const t = easeOutCubic(raw);

      const o = measureOriginPoint(getOriginEl(), lastOriginRect);
      lastOriginRect = o.rect;
      const dst = measureTargetPoint(getTargetEl(), lastTargetRect, o.rect.top);
      lastTargetRect = dst.rect;

      const ctrlX = (o.x + dst.x) / 2 + (dst.x >= o.x ? -42 : 42);
      const ctrlY = Math.min(o.y, dst.y) - 44;

      const x = quadBezier(o.x, ctrlX, dst.x, t);
      const y = quadBezier(o.y, ctrlY, dst.y, t);
      orb.style.transform = `translate3d(${x - 6}px, ${y - 6}px, 0) scale(${1 - raw * 0.15})`;

      for (let i = 0; i < trails.length; i++) {
        const lag = Math.max(0, raw - (i + 1) * 0.06);
        const tl = easeOutCubic(lag);
        const tx = quadBezier(o.x, ctrlX, dst.x, tl);
        const ty = quadBezier(o.y, ctrlY, dst.y, tl);
        const sc = Number(trails[i]!.dataset.scale);
        trails[i]!.style.transform = `translate3d(${tx - 5}px, ${ty - 5}px, 0) scale(${sc})`;
        trails[i]!.style.opacity = lag <= 0 ? '0' : String((0.52 - i * 0.11) * (1 - raw * 0.35));
      }

      if (raw < 1) {
        requestAnimationFrame(step);
        return;
      }

      orb.remove();
      for (const dot of trails) dot.remove();

      // Pulso luminoso sutil na chegada usando a âncora final real
      const burst = document.createElement('div');
      burst.className = 'send-burst';
      burst.style.left = `${dst.x - 10}px`;
      burst.style.top = `${dst.y - 10}px`;
      document.body.appendChild(burst);
      window.setTimeout(() => burst.remove(), 260);
    };

    requestAnimationFrame(step);
  }, 110);
}
