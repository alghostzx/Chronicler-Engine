// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureSendOrigin, launchSendSpark } from '../client/sendAnimation.js';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

describe('sendAnimation', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retorna null em captureSendOrigin quando prefers-reduced-motion está ativo ou sem layout', () => {
    const ta = document.createElement('textarea');
    ta.value = 'Texto digitado';
    document.body.appendChild(ta);

    // Sem matchMedia (ou reduced-motion = true) -> null
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true }),
    });
    expect(captureSendOrigin(ta)).toBeNull();

    // Com layout zerado -> null
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false }),
    });
    vi.spyOn(ta, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 0, 0));
    expect(captureSendOrigin(ta)).toBeNull();

    // Com layout válido -> captura rect e prévia truncada em 320 chars
    ta.value = 'a'.repeat(500);
    vi.spyOn(ta, 'getBoundingClientRect').mockReturnValue(rect(20, 400, 300, 80));
    const origin = captureSendOrigin(ta);
    expect(origin).not.toBeNull();
    expect(origin!.previewText).toHaveLength(320);
  });

  it('launchSendSpark cria o bloco condensado, anima a orbe e limpa todos os nós do DOM ao final', () => {
    vi.useFakeTimers();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false }),
    });

    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const ta = document.createElement('textarea');
    ta.value = 'Ação do jogador';
    const target = document.createElement('div');
    document.body.append(ta, target);
    vi.spyOn(ta, 'getBoundingClientRect').mockReturnValue(rect(20, 500, 300, 80));
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(rect(40, 120, 500, 200));

    const origin = captureSendOrigin(ta);
    launchSendSpark(origin, () => ta, () => target);

    // Fase 1: bloco .send-condense criado
    expect(document.querySelector('.send-condense')).not.toBeNull();

    // Avança para disparar a Fase 2 (setTimeout 110ms)
    vi.advanceTimersByTime(120);
    expect(document.querySelector('.send-orb')).not.toBeNull();
    expect(document.querySelectorAll('.send-orb-trail')).toHaveLength(4);

    // Simula término de todas as animações (elapsed >= 400ms)
    now = 600;
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift()!;
      cb(now);
    }
    vi.advanceTimersByTime(500);

    // Todos os elementos temporários foram removidos do DOM
    expect(document.querySelector('.send-condense')).toBeNull();
    expect(document.querySelector('.send-orb')).toBeNull();
    expect(document.querySelector('.send-orb-trail')).toBeNull();
    expect(document.querySelector('.send-burst')).toBeNull();
  });
});
