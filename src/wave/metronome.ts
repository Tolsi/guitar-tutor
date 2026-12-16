// Metronome: clicks on the audio clock, straight to the output, so it never gets into a recording by itself.
// In the desktop app the clicks are the native engine's, on its clock, to the sample.
import { native } from "./native-audio";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const KEY = "metronome-settings";
const TICK_MS = 25;
/** Clicks are queued this far ahead; a background tab's timers run about once a second. */
const AHEAD_S = 0.12;
const AHEAD_HIDDEN_S = 1.6;

export const BPM_MIN = 30;
export const BPM_MAX = 300;

const settings = { beats: 4, sub: 1, vol: 70, always: true, onPlay: true, onRec: true };
try {
  const { withTransport, ...saved } = JSON.parse(localStorage.getItem(KEY) ?? "{}");
  // One switch for playback and recording together used to be kept here.
  if (withTransport) saved.always ??= false;
  Object.assign(settings, saved);
} catch {
  /* storage unavailable */
}
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
};

interface Host {
  audio: () => Promise<AudioContext>;
  bpm: () => number;
  setBpm: (v: number) => void;
  /** What is playing or being recorded, if anything; `pos`: timeline time now, s (before the start of a recording about to begin). */
  running: () => { key: object; pos: number; playing: boolean; recording: boolean } | null;
}
let host: Host;

let ctx: AudioContext | null = null;
let out: GainNode | null = null;
let timer = 0;
let starting = false;
let nextAt = 0;
let beat = 0;
let sub = 0;
/** Clicks in the current beat; a change waits for the next beat. */
let subs = 1;
/** Queued beats, to light up when they sound. */
let queue: { at: number; beat: number }[] = [];
let lit = -1;
let taps: number[] = [];

const gainOf = (vol: number) => (vol / 100) ** 2;
/** The clock clicks are scheduled on. */
const clock = () => (native ? native.now() : ctx!.currentTime);

function click(at: number, kind: "accent" | "beat" | "sub") {
  if (native) {
    const peak = kind === "accent" ? 0.9 : kind === "beat" ? 0.6 : 0.25;
    native.tones([{ at, freq: kind === "accent" ? 1760 : kind === "beat" ? 1175 : 880, peak: peak * gainOf(settings.vol) }]);
    return;
  }
  const o = ctx!.createOscillator(), g = ctx!.createGain();
  o.frequency.value = kind === "accent" ? 1760 : kind === "beat" ? 1175 : 880;
  const peak = kind === "accent" ? 0.9 : kind === "beat" ? 0.6 : 0.25;
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(peak, at + 0.001);
  g.gain.exponentialRampToValueAtTime(0.001, at + 0.05);
  o.connect(g).connect(out!);
  o.start(at);
  o.stop(at + 0.06);
}

/** A gain of its own for each run: cutting it off drops the queued clicks. */
function newRun() {
  if (native) {
    native.cancelTones();
    beat = sub = 0;
    queue = [];
    nextAt = native.now() + 0.06;
    return;
  }
  out?.disconnect();
  out = ctx!.createGain();
  out.gain.value = gainOf(settings.vol);
  out.connect(ctx!.destination);
  beat = sub = 0;
  queue = [];
  nextAt = ctx!.currentTime + 0.06;
}

/** The playback or recording being clicked to, and the tempo it was put on the grid at. */
let runKey: object | null = null;
let runBpm = 0;

/** Keeps to the grid of what is playing or being recorded; false while there is nothing to click to. */
function followTransport(): boolean {
  const now = host.running();
  const run = now && (settings.always || (now.playing && settings.onPlay) || (now.recording && settings.onRec)) ? now : null;
  if (!run) {
    if (runKey && !settings.always) {
      newRun();
      lit = -1;
    }
    runKey = null;
    return settings.always;
  }
  const bpm = host.bpm();
  if (run.key === runKey && bpm === runBpm) return true;
  runKey = run.key;
  runBpm = bpm;
  newRun();
  // The next beat of the grid, or the one that has only just begun.
  const len = 60 / bpm;
  // Before a recording's start (its count-in) the position is negative, and so are the beats.
  const k = Math.ceil((run.pos - 0.02) / len - 1e-6);
  nextAt = clock() + Math.max(0, k * len - run.pos);
  beat = ((k % settings.beats) + settings.beats) % settings.beats;
  return true;
}

/** Whether a recording started now would be clicked to. */
export const clicksToRecording = () => timer !== 0 && (settings.always || settings.onRec);

function schedule() {
  if (!ctx && !native) return;
  if (!followTransport()) return;
  const now = clock();
  const ahead = now + (document.hidden ? AHEAD_HIDDEN_S : AHEAD_S);
  // Timers held up for long (a sleeping laptop): skip what was missed instead of firing it all at once.
  if (nextAt < now - 0.2) nextAt = now + 0.05;
  while (nextAt < ahead) {
    if (sub === 0) {
      subs = settings.sub;
      queue.push({ at: nextAt, beat });
    }
    click(nextAt, sub ? "sub" : beat === 0 && settings.beats > 1 ? "accent" : "beat");
    nextAt += 60 / host.bpm() / subs;
    if (++sub >= subs) {
      sub = 0;
      if (++beat >= settings.beats) beat = 0;
    }
  }
}

async function start() {
  if (timer || starting) return;
  starting = true;
  try {
    // The native engine plays the clicks itself; the page's audio context may wait for a first click.
    ctx = await host.audio();
    if (!native) await ctx.resume();
  } catch (e) {
    console.error(e);
    return;
  } finally {
    starting = false;
  }
  runKey = null;
  newRun();
  timer = window.setInterval(schedule, TICK_MS);
  schedule();
  renderState();
  requestAnimationFrame(light);
}

export function stopMetronome() {
  if (!timer) return;
  clearInterval(timer);
  timer = 0;
  out?.disconnect();
  out = null;
  queue = [];
  renderState();
}

/** Playback or recording has just started: click along at once. */
export function pokeMetronome() {
  if (timer) schedule();
}

export const toggleMetronome = () => (timer ? stopMetronome() : void start());
export const startMetronome = start;
/** Beats counted in before a recording made to the metronome: one bar. */
export const countInBeats = () => settings.beats;
/** A note of a rhythm pattern, played by the metronome at an audio-clock time: lower and woodier than its clicks. */
export function metronomeNote(at: number) {
  if (native) {
    native.tones([{ at, freq: 330, freqEnd: 160, sweep: 0.08, attack: 0.002, decay: 0.12, stop: 0.13, peak: gainOf(settings.vol), wave: "triangle" }]);
    return;
  }
  if (!ctx || !out) return;
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = "triangle";
  o.frequency.setValueAtTime(330, at);
  o.frequency.exponentialRampToValueAtTime(160, at + 0.08);
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(1, at + 0.002);
  g.gain.exponentialRampToValueAtTime(0.001, at + 0.12);
  o.connect(g).connect(out);
  o.start(at);
  o.stop(at + 0.13);
}
export const metronomeOn = () => timer !== 0;

function light() {
  const dots = $("mt-dots").children;
  if (!timer || !ctx) {
    lit = -1;
    for (const d of dots) d.classList.remove("on");
    return;
  }
  // When it is heard, not when it is handed to the output.
  const now = native ? native.now() - native.outLatency : ctx.currentTime - (ctx.outputLatency || 0);
  while (queue.length && queue[0].at <= now) lit = queue.shift()!.beat;
  for (let i = 0; i < dots.length; i++) dots[i].classList.toggle("on", i === lit);
  requestAnimationFrame(light);
}

function renderState() {
  const on = timer !== 0;
  $("mt-play").textContent = on ? "Стоп" : "Старт";
  $("mt-btn").classList.toggle("on", on);
  $("mt-btn").setAttribute("aria-pressed", String(on));
}

/** Shows the tempo, also when it was changed elsewhere. */
export function showMetronomeBpm() {
  const v = String(host.bpm());
  $<HTMLInputElement>("mt-bpm").value = v;
  $<HTMLInputElement>("mt-bpm-r").value = v;
}

function renderDots() {
  $("mt-dots").replaceChildren(...Array.from({ length: settings.beats }, () => document.createElement("i")));
}

function tap() {
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > 2500) taps = [];
  taps.push(now);
  taps = taps.slice(-6);
  if (taps.length < 2) return;
  host.setBpm(Math.min(BPM_MAX, Math.max(BPM_MIN, Math.round((60000 * (taps.length - 1)) / (now - taps[0])))));
}

export function initMetronome(h: Host) {
  host = h;
  const dlg = $<HTMLDialogElement>("metronome");
  // Not modal: it stays beside the timeline while playing and recording.
  $("mt-open").addEventListener("click", () => {
    if (!dlg.open) dlg.show();
  });
  $("mt-close").addEventListener("click", () => dlg.close());
  $("mt-play").addEventListener("click", toggleMetronome);
  $("mt-btn").addEventListener("click", toggleMetronome);
  $("mt-tap").addEventListener("click", tap);
  const bpm = $<HTMLInputElement>("mt-bpm"), range = $<HTMLInputElement>("mt-bpm-r");
  const set = (v: number) => {
    if (v >= BPM_MIN && v <= BPM_MAX) host.setBpm(Math.round(v));
    else showMetronomeBpm();
  };
  bpm.addEventListener("change", () => set(Number(bpm.value)));
  range.addEventListener("input", () => set(Number(range.value)));
  $("mt-minus").addEventListener("click", () => set(host.bpm() - 1));
  $("mt-plus").addEventListener("click", () => set(host.bpm() + 1));
  const beats = $<HTMLSelectElement>("mt-beats"), subSel = $<HTMLSelectElement>("mt-sub"), vol = $<HTMLInputElement>("mt-vol");
  beats.value = String(settings.beats);
  subSel.value = String(settings.sub);
  vol.value = String(settings.vol);
  beats.addEventListener("change", () => {
    settings.beats = Number(beats.value);
    if (beat >= settings.beats) beat = 0;
    renderDots();
    save();
  });
  subSel.addEventListener("change", () => {
    settings.sub = Number(subSel.value);
    save();
  });
  vol.addEventListener("input", () => {
    settings.vol = Number(vol.value);
    if (out && ctx) out.gain.setTargetAtTime(gainOf(settings.vol), ctx.currentTime, 0.01);
    save();
  });
  const when = { always: $<HTMLInputElement>("mt-always"), onPlay: $<HTMLInputElement>("mt-onplay"), onRec: $<HTMLInputElement>("mt-onrec") };
  const showWhen = () => {
    for (const k of ["always", "onPlay", "onRec"] as const) when[k].checked = settings[k];
    when.onPlay.disabled = when.onRec.disabled = settings.always;
  };
  for (const k of ["always", "onPlay", "onRec"] as const)
    when[k].addEventListener("change", () => {
      settings[k] = when[k].checked;
      showWhen();
      runKey = null;
      if (timer) newRun();
      save();
    });
  showWhen();
  renderDots();
  renderState();
  showMetronomeBpm();
}
