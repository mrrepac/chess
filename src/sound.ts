import type { Move } from "chess.js";

export type SoundKind = "start" | "move" | "capture" | "check" | "win" | "loss" | "draw" | "undo";

type BufferKey =
  | SoundKind
  | "move0"
  | "move1"
  | "move2"
  | "castle"
  | "checkCapture";

interface ModeSpec {
  freq: number;
  decay: number;
  amp: number;
}

interface ImpactSpec {
  at: number;
  gain: number;
  attack?: number;
  pitchBend?: number;
  clickFreq: number;
  clickQ?: number;
  clickDecay: number;
  clickAmp: number;
  seed: number;
  modes: readonly ModeSpec[];
}

const MASTER_GAIN = 0.56;
const RESUME_WINDOW_MS = 180;

/**
 * Tactile wooden chess piece soundscape synthesised into cached PCM buffers.
 *
 * Uses short band-limited contact impulses and heavily damped non-harmonic
 * wood/board modes (2–15 ms decay) instead of pitched oscillator glides, so
 * moves and captures sound like dry Staunton wood on a veneered board.
 */
export class ChessSounds {
  private context: AudioContext | null = null;
  private buffers = new Map<BufferKey, AudioBuffer>();
  private bufferSampleRate = 0;
  private moveVariant = 0;
  private closed = false;

  constructor(private readonly volume: () => number) {}

  playMove(move: Move, isCheck: boolean, outcome: "win" | "loss" | "draw" | null): void {
    const isCapture = Boolean(move.captured);
    const isCastle = Boolean(move.flags && (move.flags.includes("k") || move.flags.includes("q")));

    if (outcome) {
      const landing: BufferKey = isCapture ? "capture" : isCastle ? "castle" : this.nextMoveKey();
      this.emit([
        { key: landing, delay: 0 },
        { key: outcome, delay: isCastle ? 0.13 : 0.088 }
      ]);
      return;
    }

    if (isCheck) {
      this.emit([{ key: isCapture ? "checkCapture" : "check", delay: 0 }]);
      return;
    }

    if (isCastle) {
      this.emit([{ key: "castle", delay: 0 }]);
      return;
    }

    this.emit([{ key: isCapture ? "capture" : this.nextMoveKey(), delay: 0 }]);
  }

  play(kind: SoundKind): void {
    const key: BufferKey = kind === "move" ? this.nextMoveKey() : kind;
    this.emit([{ key, delay: 0 }]);
  }

  close(): void {
    this.closed = true;
    this.buffers.clear();
    if (this.context) void this.context.close();
    this.context = null;
  }

  private nextMoveKey(): BufferKey {
    const key = (`move${this.moveVariant}` as "move0" | "move1" | "move2");
    this.moveVariant = (this.moveVariant + 1) % 3;
    return key;
  }

  private emit(events: readonly { key: BufferKey; delay: number }[]): void {
    const level = Math.max(0, Math.min(1, this.volume()));
    if (level <= 0) return;

    const audio = this.getContext();
    if (!audio) return;

    if (audio.state === "running") {
      this.schedule(audio, events, level);
      return;
    }

    // On mobile WebViews a suspended context only resumes inside a user
    // gesture. Drop queued events that do not wake promptly so background bot
    // moves never stack up and fire all at once on the next tap.
    const requestedAt = Date.now();
    void audio.resume().then(() => {
      if (this.closed || this.context !== audio || audio.state !== "running") return;
      if (Date.now() - requestedAt > RESUME_WINDOW_MS) return;
      this.schedule(audio, events, level);
    }, () => {});
  }

  private schedule(audio: AudioContext, events: readonly { key: BufferKey; delay: number }[], level: number): void {
    const base = audio.currentTime + 0.003;
    for (const event of events) {
      const buffer = this.getBuffer(audio, event.key);
      const source = audio.createBufferSource();
      const gain = audio.createGain();
      source.buffer = buffer;
      gain.gain.setValueAtTime(level * MASTER_GAIN, base + event.delay);
      source.connect(gain);
      gain.connect(audio.destination);
      source.start(base + event.delay);
    }
  }

  /** Once closed, stay closed: a bot move can still land after the pane is gone,
   *  and re-creating a context there leaks one nobody will ever close. */
  private getContext(): AudioContext | null {
    if (this.closed) return null;
    if (this.context) return this.context;
    try {
      const Ctor = window.AudioContext
        ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      this.context = new Ctor();
      return this.context;
    } catch {
      return null;
    }
  }

  private getBuffer(audio: AudioContext, key: BufferKey): AudioBuffer {
    if (this.bufferSampleRate !== audio.sampleRate) {
      this.buffers.clear();
      this.bufferSampleRate = audio.sampleRate;
    }
    const cached = this.buffers.get(key);
    if (cached) return cached;

    const samples = synthesizeSound(key, audio.sampleRate);
    const buffer = audio.createBuffer(1, samples.length, audio.sampleRate);
    buffer.getChannelData(0).set(samples);
    this.buffers.set(key, buffer);
    return buffer;
  }
}

function piecePlacement(at: number, gain: number, pitch: number, preDelay: number, seed: number): ImpactSpec[] {
  return [
    // Subtle rim pre-contact just before the weighted base settles flat.
    {
      at,
      gain: gain * 0.16,
      attack: 0.00035,
      pitchBend: 0.02,
      clickFreq: 2180 * pitch,
      clickQ: 1.3,
      clickDecay: 0.0017,
      clickAmp: 0.52,
      seed,
      modes: [
        { freq: 645 * pitch, decay: 0.0026, amp: 0.44 },
        { freq: 1350 * pitch, decay: 0.0018, amp: 0.3 }
      ]
    },
    // Main weighted felt/boxwood base settling onto the wooden board plate.
    {
      at: at + preDelay,
      gain,
      attack: 0.00045,
      pitchBend: 0.042,
      clickFreq: 1860 * pitch,
      clickQ: 1.15,
      clickDecay: 0.0024,
      clickAmp: 0.5,
      seed: seed ^ 0x9e3779b9,
      modes: [
        { freq: 198 * pitch, decay: 0.0135, amp: 0.56 },
        { freq: 344 * pitch, decay: 0.0096, amp: 0.42 },
        { freq: 518 * pitch, decay: 0.0068, amp: 0.48 },
        { freq: 990 * pitch, decay: 0.0041, amp: 0.29 },
        { freq: 1810 * pitch, decay: 0.0021, amp: 0.15 }
      ]
    }
  ];
}

function pieceCollisionClack(at: number, gain: number, seed: number): ImpactSpec {
  return {
    at,
    gain,
    attack: 0.0003,
    pitchBend: 0.025,
    clickFreq: 2580,
    clickQ: 1.35,
    clickDecay: 0.002,
    clickAmp: 0.68,
    seed,
    modes: [
      { freq: 690, decay: 0.0042, amp: 0.54 },
      { freq: 1310, decay: 0.003, amp: 0.45 },
      { freq: 2390, decay: 0.0018, amp: 0.27 }
    ]
  };
}

function firmBoardImpact(at: number, gain: number, pitch: number, seed: number): ImpactSpec {
  return {
    at,
    gain,
    attack: 0.0004,
    pitchBend: 0.048,
    clickFreq: 1980 * pitch,
    clickQ: 1.1,
    clickDecay: 0.0026,
    clickAmp: 0.58,
    seed,
    modes: [
      { freq: 182 * pitch, decay: 0.015, amp: 0.64 },
      { freq: 324 * pitch, decay: 0.0105, amp: 0.48 },
      { freq: 492 * pitch, decay: 0.0074, amp: 0.52 },
      { freq: 950 * pitch, decay: 0.0044, amp: 0.34 },
      { freq: 1860 * pitch, decay: 0.0022, amp: 0.18 }
    ]
  };
}

function hardwoodRap(at: number, gain: number, pitch: number, seed: number): ImpactSpec {
  return {
    at,
    gain,
    attack: 0.00032,
    pitchBend: 0.03,
    clickFreq: 2640 * pitch,
    clickQ: 1.4,
    clickDecay: 0.002,
    clickAmp: 0.6,
    seed,
    modes: [
      { freq: 395 * pitch, decay: 0.0075, amp: 0.36 },
      { freq: 625 * pitch, decay: 0.0054, amp: 0.52 },
      { freq: 1210 * pitch, decay: 0.0034, amp: 0.42 },
      { freq: 2240 * pitch, decay: 0.0019, amp: 0.22 }
    ]
  };
}

function specsFor(key: BufferKey): ImpactSpec[] {
  switch (key) {
    case "move":
    case "move0":
      return piecePlacement(0, 0.8, 1.0, 0.0064, 0x13579bdf);
    case "move1":
      return piecePlacement(0, 0.78, 0.965, 0.0074, 0x2468ace1);
    case "move2":
      return piecePlacement(0, 0.82, 1.035, 0.0056, 0x369cf258);
    case "capture":
      return [
        pieceCollisionClack(0, 0.62, 0x51a7c3d9),
        firmBoardImpact(0.0135, 0.96, 0.99, 0x7bc41e23)
      ];
    case "castle":
      return [
        ...piecePlacement(0, 0.8, 0.96, 0.0062, 0x41c92a17),
        ...piecePlacement(0.072, 0.76, 1.045, 0.0055, 0x68e31b4d)
      ];
    case "check":
      return [
        firmBoardImpact(0, 0.92, 1.04, 0x2f91a4c7),
        hardwoodRap(0.034, 0.56, 1.06, 0x6d3b8e15)
      ];
    case "checkCapture":
      return [
        pieceCollisionClack(0, 0.62, 0x51a7c3d9),
        firmBoardImpact(0.013, 0.96, 1.01, 0x7bc41e23),
        hardwoodRap(0.046, 0.55, 1.07, 0x6d3b8e15)
      ];
    case "undo":
      return [
        {
          at: 0,
          gain: 0.44,
          attack: 0.00035,
          pitchBend: 0.02,
          clickFreq: 2050,
          clickQ: 1.25,
          clickDecay: 0.0018,
          clickAmp: 0.48,
          seed: 0x19a4e731,
          modes: [
            { freq: 560, decay: 0.0042, amp: 0.48 },
            { freq: 1120, decay: 0.0028, amp: 0.34 },
            { freq: 2020, decay: 0.0016, amp: 0.18 }
          ]
        },
        {
          at: 0.042,
          gain: 0.38,
          attack: 0.0005,
          pitchBend: 0.03,
          clickFreq: 1350,
          clickQ: 1.05,
          clickDecay: 0.0022,
          clickAmp: 0.36,
          seed: 0x4b72c913,
          modes: [
            { freq: 210, decay: 0.01, amp: 0.52 },
            { freq: 385, decay: 0.0068, amp: 0.42 },
            { freq: 710, decay: 0.0038, amp: 0.24 }
          ]
        }
      ];
    case "start":
      return [
        ...piecePlacement(0, 0.58, 1.05, 0.0052, 0x3a81f209),
        ...piecePlacement(0.056, 0.76, 0.97, 0.0064, 0x71c04d5b)
      ];
    case "win":
      return [
        hardwoodRap(0, 0.46, 0.94, 0x17c3a911),
        hardwoodRap(0.052, 0.56, 1.1, 0x2b84d523),
        firmBoardImpact(0.108, 0.76, 1.14, 0x5e19f347)
      ];
    case "loss":
      return [
        hardwoodRap(0, 0.44, 0.88, 0x44d19a2b),
        {
          at: 0.068,
          gain: 0.62,
          attack: 0.00055,
          pitchBend: 0.035,
          clickFreq: 1220,
          clickQ: 1.0,
          clickDecay: 0.0025,
          clickAmp: 0.38,
          seed: 0x79e23c1f,
          modes: [
            { freq: 164, decay: 0.0155, amp: 0.66 },
            { freq: 286, decay: 0.011, amp: 0.48 },
            { freq: 468, decay: 0.0072, amp: 0.36 }
          ]
        }
      ];
    case "draw":
      return [
        ...piecePlacement(0, 0.52, 1.01, 0.005, 0x29f18c43),
        ...piecePlacement(0.062, 0.5, 0.98, 0.0054, 0x63a82d19)
      ];
  }
}

export function synthesizeSound(key: BufferKey, sampleRate: number): Float32Array {
  const sr = Math.max(8000, sampleRate);
  const specs = specsFor(key);
  let duration = 0.04;
  for (const spec of specs) {
    const longest = Math.max(spec.clickDecay, ...spec.modes.map(m => m.decay));
    duration = Math.max(duration, spec.at + longest * 7.5 + 0.006);
  }

  const length = Math.max(64, Math.ceil(duration * sr));
  const out = new Float32Array(length);

  for (const spec of specs) {
    addWoodImpact(out, sr, spec);
  }

  // Remove sub-80 Hz rumble/DC so small mobile speakers stay tight and clean,
  // then apply gentle soft-clipping headroom protection.
  const hpPole = Math.exp((-2 * Math.PI * 80) / sr);
  let prevIn = 0;
  let prevOut = 0;
  let peak = 0;
  for (let i = 0; i < length; i++) {
    const x = out[i];
    const hp = x - prevIn + hpPole * prevOut;
    prevIn = x;
    prevOut = hp;
    const shaped = Math.tanh(hp * 1.15);
    out[i] = shaped;
    const abs = Math.abs(shaped);
    if (abs > peak) peak = abs;
  }

  if (peak > 0.92) {
    const scale = 0.92 / peak;
    for (let i = 0; i < length; i++) out[i] *= scale;
  }

  // Smooth 3 ms tail fade-out so buffers always end at exact digital zero.
  const fadeSamples = Math.min(length, Math.ceil(0.003 * sr));
  for (let i = 0; i < fadeSamples; i++) {
    const idx = length - fadeSamples + i;
    out[idx] *= 0.5 * (1 + Math.cos((Math.PI * i) / fadeSamples));
  }
  out[length - 1] = 0;

  return out;
}

function addWoodImpact(out: Float32Array, sr: number, spec: ImpactSpec): void {
  const start = Math.max(0, Math.round(spec.at * sr));
  if (start >= out.length) return;

  const maxDecay = Math.max(spec.clickDecay, ...spec.modes.map(m => m.decay));
  const span = Math.min(out.length - start, Math.ceil((maxDecay * 7.5 + 0.004) * sr));
  if (span <= 0) return;

  const attack = spec.attack ?? 0.00045;
  const pitchBend = spec.pitchBend ?? 0.04;

  // 2-pole constant-0-dB-peak bandpass filter for the wood contact transient.
  const w0 = (2 * Math.PI * Math.min(spec.clickFreq, sr * 0.42)) / sr;
  const alpha = Math.sin(w0) / (2 * (spec.clickQ ?? 1.2));
  const invA0 = 1 / (1 + alpha);
  const b0 = alpha * invA0;
  const b2 = -alpha * invA0;
  const a1 = (-2 * Math.cos(w0)) * invA0;
  const a2 = (1 - alpha) * invA0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let lp = 0;
  let rng = (spec.seed | 0) || 0x12345678;

  const phases = new Float64Array(spec.modes.length);
  const twoPiOverSr = (2 * Math.PI) / sr;

  for (let n = 0; n < span; n++) {
    const t = n / sr;
    const attackEnv = t < attack ? 0.5 * (1 - Math.cos((Math.PI * t) / attack)) : 1;

    // Deterministic xorshift32 noise + crisp initial mechanical contact impulse.
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    const white = rng / 2147483648;
    const impulse = n < Math.ceil(0.00035 * sr) ? 0.65 : 0;
    const rawClick = (white * 0.85 + impulse) * attackEnv * Math.exp(-t / spec.clickDecay);

    const bp = b0 * rawClick + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = rawClick;
    y2 = y1;
    y1 = bp;
    lp += 0.52 * (bp - lp);

    const bend = 1 + pitchBend * Math.exp(-t / 0.0018);
    let modal = 0;
    for (let k = 0; k < spec.modes.length; k++) {
      const mode = spec.modes[k];
      phases[k] += twoPiOverSr * mode.freq * bend;
      modal += mode.amp * Math.sin(phases[k]) * Math.exp(-t / mode.decay);
    }

    out[start + n] += spec.gain * (spec.clickAmp * lp + attackEnv * modal);
  }
}
