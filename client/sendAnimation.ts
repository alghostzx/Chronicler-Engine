/**
 * Micro-animação de envio: condensa o texto digitado em uma orbe luminosa na cor do tema (`--accent`)
 * que voa em arco suave com rastro curto até o cartão fantasma do Narrador ou o fim do Modo Diálogo.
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

/** Captura geometria e prévia do texto da `<textarea>` antes de esvaziá-la. */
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

/**
 * Dispara a animação de condensação → voo em arco da orbe com rastro → pulso na chegada.
 * Não bloqueia nem atrasa a requisição de rede.
 */
export function launchSendSpark(origin: SendOrigin | null, target: HTMLElement | null): void {
  if (!origin || !target || reducedMotion() || typeof requestAnimationFrame !== 'function') return;

  const targetRect = target.getBoundingClientRect();
  if (targetRect.width <= 0 && targetRect.height <= 0) return;

  const startX = origin.rect.left + origin.rect.width / 2;
  const startY = origin.rect.top + Math.min(origin.rect.height / 2, 64);

  // Alvo: início visual do cartão fantasma ou parte inferior visível do cartão de diálogo
  const endX = targetRect.left + Math.min(targetRect.width * 0.25, 140);
  const endY = Math.max(64, Math.min(targetRect.top + 36, origin.rect.top - 24));

  // Fase 1: bloco fantasma que condensa no ponto de partida (~180 ms)
  const ghostBox = document.createElement('div');
  ghostBox.className = 'send-condense';
  ghostBox.style.left = `${origin.rect.left}px`;
  ghostBox.style.top = `${origin.rect.top}px`;
  ghostBox.style.width = `${origin.rect.width}px`;
  ghostBox.style.height = `${Math.min(origin.rect.height, 220)}px`;
  ghostBox.textContent = origin.previewText;
  document.body.appendChild(ghostBox);
  window.setTimeout(() => ghostBox.remove(), 220);

  // Fase 2: orbe + rastro curto em curva Bézier quadrática (~360 ms, começa aos 110 ms)
  const ctrlX = (startX + endX) / 2 + (endX >= startX ? -42 : 42);
  const ctrlY = Math.min(startY, endY) - 44;

  window.setTimeout(() => {
    const TRAIL_COUNT = 4;
    const orb = document.createElement('div');
    orb.className = 'send-orb';
    const trails: HTMLDivElement[] = [];
    for (let i = 0; i < TRAIL_COUNT; i++) {
      const dot = document.createElement('div');
      dot.className = 'send-orb-trail';
      const scale = 0.78 - i * 0.14;
      dot.style.opacity = String(0.55 - i * 0.12);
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
      const x = quadBezier(startX, ctrlX, endX, t);
      const y = quadBezier(startY, ctrlY, endY, t);
      orb.style.transform = `translate3d(${x - 6}px, ${y - 6}px, 0) scale(${1 - raw * 0.15})`;

      for (let i = 0; i < trails.length; i++) {
        const lag = Math.max(0, raw - (i + 1) * 0.06);
        const tl = easeOutCubic(lag);
        const tx = quadBezier(startX, ctrlX, endX, tl);
        const ty = quadBezier(startY, ctrlY, endY, tl);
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

      // Pulso luminoso sutil na chegada
      const burst = document.createElement('div');
      burst.className = 'send-burst';
      burst.style.left = `${endX - 10}px`;
      burst.style.top = `${endY - 10}px`;
      document.body.appendChild(burst);
      window.setTimeout(() => burst.remove(), 260);
    };

    requestAnimationFrame(step);
  }, 110);
}
