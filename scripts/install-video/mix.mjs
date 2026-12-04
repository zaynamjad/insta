// Adds a voice-over and background music to the rendered install video.
//
//   node scripts/install-video/mix.mjs
//   node scripts/install-video/mix.mjs --video in.mp4 --out out.mp4 --hold 1.5 --work some/folder
//
// What it does: speaks each line of narration.json with Windows' own voice (speak.ps1), composes the track (music.mjs),
// checks that every line finishes before the next one starts, then mixes the two: the music dips whenever the voice is
// speaking, and the picture's last frame is held for `--hold` seconds so the closing line isn't cut short. The video
// is not changed otherwise. Needs Windows (for the voice), ffmpeg and ffprobe.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { composeMusic, writeWav } from "./music.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);

const video = path.resolve(option("video", path.join(root, "dist", "install-video", "instant-view-stories-how-to-add.mp4")));
const out = path.resolve(option("out", path.join(root, "dist", "install-video", "instant-view-stories-how-to-add-narrated.mp4")));
const work = path.resolve(option("work", path.join(root, "dist", "install-video", "audio")));
const hold = Number(option("hold", 1.5));
const narration = path.join(here, "narration.json");
const { lines } = JSON.parse(readFileSync(narration, "utf8"));
mkdirSync(work, { recursive: true });

const run = (command, commandArgs, label) => {
  const result = spawnSync(command, commandArgs, { stdio: ["ignore", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`${label} failed (${result.status ?? result.error?.message})`);
};
const probe = (file, entry) => Number(spawnSync(process.env.FFPROBE ?? "ffprobe", ["-v", "error", "-show_entries", entry, "-of", "csv=p=0", file], { encoding: "utf8" }).stdout.trim());

// 1. The voice.
run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "speak.ps1"), "-Script", narration, "-Out", work], "speaking the narration");

// 2. How long each line is, and whether they fit between the steps.
const videoLength = probe(video, "format=duration");
const length = videoLength + hold;
let fits = true;
console.log("\nline        starts   ends   next starts");
lines.forEach((line, i) => {
  line.file = path.join(work, `${line.id}.wav`);
  line.length = probe(line.file, "format=duration");
  line.end = line.start + line.length;
  const next = lines[i + 1]?.start ?? length - 0.3;
  const ok = line.end <= next - 0.15;
  if (!ok) fits = false;
  console.log(`${line.id.padEnd(11)} ${line.start.toFixed(1).padStart(6)} ${line.end.toFixed(1).padStart(6)} ${next.toFixed(1).padStart(8)}  ${ok ? "ok" : "TOO LONG"}`);
});
if (!fits) throw new Error("A line runs into the next one: shorten its text, or move the start times in narration.json.");

// 3. The music.
const music = path.join(work, "music.wav");
writeWav(music, composeMusic(length + 0.5));

// 4. The mix.
const n = lines.length;
const delays = lines.map((line, i) => `[${i + 2}:a]aformat=sample_rates=44100:channel_layouts=mono,pan=stereo|c0=c0|c1=c0,adelay=${Math.round(line.start * 1000)}|${Math.round(line.start * 1000)}[v${i}]`);
const filter = [
  ...delays,
  `${lines.map((_, i) => `[v${i}]`).join("")}amix=inputs=${n}:normalize=0:duration=longest,apad=whole_dur=${length.toFixed(3)},highpass=f=80,acompressor=threshold=0.125:ratio=3:attack=5:release=60:makeup=1.6,volume=1.4,asplit=2[vo][vosc]`,
  `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,aecho=0.8:0.7:90|180:0.28|0.18,lowpass=f=9500,volume=0.55,atrim=0:${length.toFixed(3)},afade=t=in:st=0:d=1,afade=t=out:st=${(length - 2.5).toFixed(3)}:d=2.5[music]`,
  `[music][vosc]sidechaincompress=threshold=0.02:ratio=4:attack=30:release=600[ducked]`,
  `[ducked][vo]amix=inputs=2:normalize=0:duration=longest,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,atrim=0:${length.toFixed(3)}[audio]`,
  `[0:v]tpad=stop_mode=clone:stop_duration=${hold}[picture]`,
].join(";");

mkdirSync(path.dirname(out), { recursive: true });
run(process.env.FFMPEG ?? "ffmpeg", [
  "-y", "-loglevel", "error", "-i", video, "-i", music, ...lines.flatMap((line) => ["-i", line.file]),
  "-filter_complex", filter, "-map", "[picture]", "-map", "[audio]",
  "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-t", length.toFixed(3), out,
], "mixing");
console.log(`\nwrote ${out}  (${length.toFixed(1)}s)`);
