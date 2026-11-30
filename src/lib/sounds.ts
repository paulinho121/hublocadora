/**
 * Sons do app: avisam quando o pedido muda de etapa, chega mensagem ou pedido novo.
 * Gerados na hora (Web Audio), sem arquivo para baixar. A pessoa pode desligar
 * (fica salvo no aparelho).
 */

export type SoundKind = 'status' | 'success' | 'message' | 'order';

const KEY = 'cinehub-sounds';
const EVENT = 'cinehub-sounds-change';

// Notas de cada som: [frequência Hz, início s, duração s]
const PATTERNS: Record<SoundKind, [number, number, number][]> = {
  status:  [[880, 0, 0.12], [1175, 0.12, 0.2]],                    // dois toques: mudou de etapa
  success: [[523, 0, 0.12], [659, 0.11, 0.12], [784, 0.22, 0.28]], // acorde subindo: entregue/concluído
  message: [[1320, 0, 0.07], [1760, 0.08, 0.12]],                  // "plim" curto: mensagem
  order:   [[660, 0, 0.12], [880, 0.13, 0.12], [1320, 0.26, 0.3]], // três toques: pedido novo
};

let ctx: AudioContext | null = null;
const lastPlayed: Partial<Record<SoundKind, number>> = {};

export function soundsEnabled() {
  try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; }
}

export function setSoundsEnabled(on: boolean) {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* sem armazenamento */ }
  window.dispatchEvent(new Event(EVENT));
  if (on) playSound('message');
}

export function onSoundsChange(cb: () => void) {
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
}

function audio() {
  if (!ctx) {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return null;
    ctx = new Ctor();
  }
  return ctx;
}

/** Navegadores só tocam som depois de um toque/clique: libera no primeiro */
export function unlockAudioOnFirstGesture() {
  const unlock = () => {
    const a = audio();
    a?.resume?.();
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock, { once: true });
  window.addEventListener('keydown', unlock, { once: true });
}

export function playSound(kind: SoundKind) {
  if (!soundsEnabled()) return;
  // Vários eventos juntos (ex.: 3 itens mudando de etapa) tocam uma vez só
  const now = Date.now();
  if (now - (lastPlayed[kind] || 0) < 1500) return;
  lastPlayed[kind] = now;

  const a = audio();
  if (!a || a.state === 'suspended') return;
  const start = a.currentTime + 0.01;
  for (const [freq, at, dur] of PATTERNS[kind]) {
    const osc = a.createOscillator();
    const gain = a.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, start + at);
    gain.gain.exponentialRampToValueAtTime(0.18, start + at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + at + dur);
    osc.connect(gain).connect(a.destination);
    osc.start(start + at);
    osc.stop(start + at + dur + 0.02);
  }
}
