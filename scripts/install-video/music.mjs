// An original background track for the install video, made from plain sine waves and noise (so there is nothing to
// license): soft pads, a kalimba-like arpeggio, a light beat, 100 BPM, C - G - Am - F. It is built to the video's
// shape: two bars of just pads and plucks under the title card, the beat from bar 3, a thinner ending under the closing
// card, then one long final chord.
//
//   node scripts/install-video/music.mjs out.wav 41
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SR = 44100;
const BEAT = 60 / 100;
const BAR = BEAT * 4;
const TAU = Math.PI * 2;
const mtof = (midi) => 440 * 2 ** ((midi - 69) / 12);

// One chord per bar: the bass note, then three close notes for the pads and the arpeggio.
const CHORDS = [
  { root: 36, notes: [60, 64, 67] }, // C
  { root: 43, notes: [59, 62, 67] }, // G
  { root: 45, notes: [60, 64, 69] }, // Am
  { root: 41, notes: [60, 65, 69] }, // F
];
const ARP = [0, 1, 2, 3, 2, 1, 2, 4]; // which of the five high notes each eighth note plays

export function composeMusic(seconds) {
  const total = Math.ceil(seconds * SR);
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  let seed = 20260101; // the same noise every time, so the same track every time
  const noise = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };

  // Adds `length` seconds of sound made by fn(secondsIntoNote) at `start`; pan runs from -1 (left) to 1 (right).
  const put = (start, length, fn, pan = 0) => {
    const first = Math.round(start * SR);
    const count = Math.round(length * SR);
    const l = Math.cos(((pan + 1) * Math.PI) / 4);
    const r = Math.sin(((pan + 1) * Math.PI) / 4);
    for (let i = 0; i < count; i++) {
      const at = first + i;
      if (at < 0 || at >= total) continue;
      const v = fn(i / SR);
      left[at] += v * l;
      right[at] += v * r;
    }
  };

  const pad = (start, length, midi, gain, pan) => {
    const f = mtof(midi);
    put(start, length, (t) => {
      const env = Math.min(1, t / 0.45) * Math.min(1, Math.max(0, (length - t) / 0.7));
      const body = 0.5 * (Math.sin(TAU * f * 0.997 * t) + Math.sin(TAU * f * 1.003 * t)) + 0.25 * Math.sin(TAU * 2 * f * t);
      return gain * env * body;
    }, pan);
  };
  const pluck = (start, midi, gain, pan) => {
    const f = mtof(midi);
    put(start, 1.4, (t) => {
      const tone = Math.sin(TAU * f * t) * Math.exp(-t * 4.5) + 0.35 * Math.sin(TAU * 2 * f * t) * Math.exp(-t * 9) + 0.12 * Math.sin(TAU * 4.01 * f * t) * Math.exp(-t * 22);
      return gain * Math.min(1, t / 0.004) * tone;
    }, pan);
  };
  const bass = (start, length, midi, gain) => {
    const f = mtof(midi);
    put(start, length, (t) => {
      const env = Math.min(1, t / 0.01) * Math.exp(-t * 1.6) * Math.min(1, Math.max(0, (length - t) / 0.06));
      return gain * env * (Math.sin(TAU * f * t) + 0.3 * Math.sin(TAU * 2 * f * t));
    });
  };
  const kick = (start, gain) => {
    let phase = 0;
    put(start, 0.4, (t) => {
      phase += (TAU * (48 + 110 * Math.exp(-t * 32))) / SR;
      return gain * Math.exp(-t * 12) * Math.sin(phase) * Math.min(1, t / 0.002);
    });
  };
  const hat = (start, gain, pan, open) => {
    let previous = 0;
    put(start, open ? 0.25 : 0.07, (t) => {
      const n = noise();
      const highs = n - previous;
      previous = n;
      return gain * highs * Math.exp(-t * (open ? 14 : 70));
    }, pan);
  };
  const clap = (start, gain) => {
    let low = 0;
    put(start, 0.25, (t) => {
      low += 0.35 * (noise() - low);
      return gain * low * Math.exp(-t * 20);
    }, 0.1);
  };

  const bars = Math.ceil(seconds / BAR);
  for (let b = 0; b < bars; b++) {
    const t0 = b * BAR;
    const chord = CHORDS[b % 4];
    const intro = b < 2;
    const closing = b >= 14 && b < 16;
    const ending = b >= 16;

    // Pads, a little longer than the bar so they overlap the next chord; the last chord rings out.
    const length = BAR + (ending ? 3 : 0.45);
    chord.notes.forEach((midi, k) => pad(t0 - 0.05, length, midi, ending ? 0.05 : 0.04, (k - 1) * 0.35));
    pad(t0 - 0.05, length, chord.notes[0] - 12, 0.035, 0);

    // The arpeggio: sparse under the title card, one note for the final chord.
    const high = [...chord.notes.map((m) => m + 12), chord.notes[0] + 24, chord.notes[1] + 24];
    for (let step = 0; step < 8; step++) {
      if (intro && ![0, 3, 6].includes(step)) continue;
      if (ending && step > 0) break;
      pluck(t0 + (step * BEAT) / 2, high[ARP[step]], intro ? 0.13 : 0.15, (step % 2 ? 0.3 : -0.3));
    }

    if (ending) {
      bass(t0, 3, chord.root, 0.28);
      continue;
    }
    if (intro) continue;

    bass(t0, 1.3 * BEAT, chord.root, 0.3);
    if (!closing) bass(t0 + 2 * BEAT, BEAT, chord.root, 0.26);
    if (!closing && b % 2) bass(t0 + 3.5 * BEAT, 0.4 * BEAT, chord.root + 12, 0.14);
    kick(t0, closing ? 0.45 : 0.55);
    if (!closing) kick(t0 + 2 * BEAT, 0.5);
    if (!closing) {
      for (let h = 0; h < 4; h++) hat(t0 + (h + 0.5) * BEAT, 0.07, h % 2 ? 0.4 : -0.4, h === 3 && b % 2 === 0);
    }
    if (b >= 4 && !closing) {
      clap(t0 + BEAT, 0.25);
      clap(t0 + 3 * BEAT, 0.25);
    }
  }

  // Round off any peaks, then bring the loudest one to 0.85.
  let peak = 0;
  for (let i = 0; i < total; i++) {
    left[i] = Math.tanh(left[i] * 1.2);
    right[i] = Math.tanh(right[i] * 1.2);
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  const scale = 0.85 / peak;
  for (let i = 0; i < total; i++) { left[i] *= scale; right[i] *= scale; }
  return { left, right };
}

// 16-bit stereo WAV.
export function writeWav(file, { left, right }) {
  const frames = left.length;
  const data = Buffer.alloc(44 + frames * 4);
  data.write("RIFF", 0); data.writeUInt32LE(36 + frames * 4, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22);
  data.writeUInt32LE(SR, 24); data.writeUInt32LE(SR * 4, 28); data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, left[i])) * 32767), 44 + i * 4);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, right[i])) * 32767), 46 + i * 4);
  }
  writeFileSync(file, data);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [out, seconds = "41"] = process.argv.slice(2);
  if (!out) throw new Error("usage: node music.mjs <out.wav> [seconds]");
  writeWav(out, composeMusic(Number(seconds)));
  console.log(`wrote ${out} (${seconds}s)`);
}
