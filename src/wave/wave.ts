import workletUrl from "./capture-worklet.ts?worker&url";
import { SampleStore } from "./store";
import type { ChannelMode } from "./capture-worklet";
import { PM_LIMITS_MS, checkPitches, isPalmMuted, noteOf, pmLimitFor, stringOf, type PitchCheck, type PmNote } from "./pm";
import { AMPS, MONITOR_DEFAULTS, Monitor, NativeMonitor, type DistType, type MonitorSettings } from "./monitor";
import { NATIVE_DEFAULTS, native, nativeSave, type NativeConfig } from "./native-audio";
import { BPM_MAX, BPM_MIN, clicksToRecording, countInBeats, initMetronome, metronomeNote, metronomeOn, pokeMetronome, showMetronomeBpm, startMetronome, stopMetronome, toggleMetronome } from "./metronome";
import { PATTERNS, judgeRhythm, slotName, type RhythmHit } from "./rhythm";
import { findExtra, type Extra } from "./extra";
import { SPEC_HI, SPEC_LO, specPos } from "./spectro";
import { feedTuner, initTuner } from "./tuner";
import { loudness, loudSummary, type LoudNote } from "./loudness";
import { ISSUE_LABEL, LIMITS, noteName, summarize, type IssueKind, type Note, type Strictness } from "../legato/notes";
import { Timeline, clipEnd, encodeWav, type Clip, type Take } from "./timeline";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const SETTINGS_KEY = "wave-settings";

type GridDiv = "off" | "1" | "4" | "8" | "16";

/** What the exercises judge; each can be switched off. */
const CHECKS = {
  mute: "приглушение",
  pitch: "высота как у открытой струны",
  attack: "длина атаки",
  double: "двойная атака",
  tune: "строй ноты",
  loud: "ровность громкости",
  extra: "лишние звуки",
  rhythm: "ритм",
  note: "нужная нота",
  lgWobble: "отклонение",
  lgStart: "начало ноты (пережим, подъезд, завышение)",
  lgDrift: "уплывание",
  lgTune: "строй ноты",
  lgLoud: "ровность громкости",
} as const;
type Check = keyof typeof CHECKS;
const PM_CHECKS: Check[] = ["rhythm", "note", "mute", "pitch", "attack", "double", "tune", "loud", "extra"];
const LG_CHECKS: Check[] = ["lgWobble", "lgStart", "lgDrift", "lgTune", "lgLoud"];
const LG_ISSUES: Partial<Record<Check, IssueKind[]>> = {
  lgWobble: ["wobble"],
  lgStart: ["overshoot", "pickSharp", "undershoot"],
  lgDrift: ["driftUp", "driftDown"],
  lgTune: ["sharp", "flat"],
};

const PM_LIM_MIN = 50, PM_LIM_MAX = 2000;
interface Settings {
  deviceId: string;
  outId: string;
  channel: ChannelMode;
  /** Headphone monitoring through the amp; also used for playback. */
  monOn: boolean;
  exercise: "free" | "pm" | "pmopen" | "pmrhythm" | "legato";
  /** Rhythm exercise: the pattern (index into PATTERNS), how far off the grid a note may be, ms, and the note to play ("" any). */
  rhPattern: number;
  rhTolMs: number;
  rhNote: string;
  /** What counts as a note's start for rhythm and delay calibration: the pick touching the string, or the note sounding. */
  onsetAt: "touch" | "sound";
  /** What the timeline shows: the waveform, the spectrogram, the pitch and the loudness of the notes, in any mix (never nothing). */
  showWave: boolean;
  showPitch: boolean;
  showLoud: boolean;
  showSpec: boolean;
  lgStrict: Strictness;
  /** 20 dB decay limits per string, the 6th first. */
  pmLimsMs: number[];
  attLimMs: number;
  /** Delay compensation of recordings made to the metronome: by what the browser reports, or latMs. */
  latAuto: boolean;
  latMs: number | null;
  /** Checks switched off in the exercises. */
  checksOff: Check[];
  /** A note this many dB louder or quieter than its neighbours on the string is uneven. */
  loudTolDb: number;
  bpm: number;
  grid: GridDiv;
  /** Digital gain on the input, dB (set by hand, or the last value auto-level arrived at). */
  inGainDb: number;
  /** Auto-level: raise or lower the input gain so played notes peak near targetDb. */
  autoInGain: boolean;
  targetDb: number;
  /** Noise gate after the input gain, opening this many dB above the measured noise floor. */
  gateOn: boolean;
  gateMarginDb: number;
  /** Fit the wave height to the visible peak. */
  autoGain: boolean;
  mon: MonitorSettings;
  /** The sound card of the desktop app. */
  audio: NativeConfig;
  /** Settings format revision, for moving old defaults. */
  rev: number;
}
function loadSettings(): Settings {
  const def = (): Settings => ({
    deviceId: "",
    outId: "",
    channel: "auto",
    monOn: true,
    exercise: "free",
    rhPattern: 0,
    rhTolMs: 40,
    rhNote: "E2",
    onsetAt: "touch",
    showWave: true,
    showPitch: false,
    showLoud: false,
    showSpec: false,
    lgStrict: "normal",
    pmLimsMs: [...PM_LIMITS_MS],
    attLimMs: 70,
    latAuto: true,
    latMs: null,
    // Legato is played softer on hammer-ons and pull-offs; judging its loudness is asked for, not assumed.
    checksOff: ["lgLoud"],
    loudTolDb: 2.5,
    bpm: 120,
    grid: "4",
    inGainDb: 0,
    autoInGain: true,
    targetDb: -12,
    gateOn: true,
    gateMarginDb: 10,
    autoGain: true,
    mon: { ...MONITOR_DEFAULTS },
    audio: { ...NATIVE_DEFAULTS },
    rev: 3,
  });
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
    const d = def();
    // Rev 2: real recordings put a clean pick attack at 30–55 ms, so the old 40 ms default flagged most notes.
    if ((saved.rev ?? 1) < 2 && saved.attLimMs === 40) delete saved.attLimMs;
    // Rev 3: the legato loudness check came, off unless switched on.
    if ((saved.rev ?? 1) < 3 && Array.isArray(saved.checksOff) && !saved.checksOff.includes("lgLoud")) saved.checksOff.push("lgLoud");
    // The two views used to exclude each other.
    if (saved.view === "pitch" && saved.showPitch === undefined) Object.assign(saved, { showWave: false, showPitch: true });
    delete saved.view;
    // One limit for all strings used to be kept here.
    delete saved.pmLimMs;
    if (!Array.isArray(saved.checksOff)) delete saved.checksOff;
    const lims = saved.pmLimsMs;
    if (!Array.isArray(lims) || lims.length !== 6 || !lims.every((v) => v >= PM_LIM_MIN && v <= PM_LIM_MAX)) delete saved.pmLimsMs;
    return { ...d, ...saved, rev: 3, mon: { ...d.mon, ...(saved.mon ?? {}) }, audio: { ...d.audio, ...(saved.audio ?? {}) } };
  } catch {
    return def();
  }
}
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
}
const settings = loadSettings();
// A custom .nam file is not kept between visits.
if (settings.mon.amp === "file") settings.mon.amp = MONITOR_DEFAULTS.amp;

let ctx: AudioContext | null = null;
let stream: MediaStream | null = null;
let source: MediaStreamAudioSourceNode | null = null;
/** The desktop app's native engine has the sound card open. */
let nativeOn = false;
/** Monitoring to the computer's speakers was switched on by hand. */
let speakersOk = false;
/** The native engine plays to the computer's own speakers, next to its microphone. */
let nativeSpeakers = false;
/** The input is on: the browser's or the native one. */
const inputOn = () => !!source || nativeOn;
/** The clock recordings and clicks are timed by: the native engine's in the desktop app. */
const clockNow = () => (native ? native.now() : ctx!.currentTime);
/** Input settings, to the capture worklet or to the native engine. */
function inputMsg(m: { mode?: ChannelMode; gain?: number; gate?: boolean; gateMarginDb?: number }) {
  if (native) void native.input(m);
  else node?.port.postMessage(m);
}
let node: AudioWorkletNode | null = null;
/** Records the processed signal; fed by the effect chain, or straight by the input until it is up. */
let tap: AudioWorkletNode | null = null;
let tapFrom: AudioNode | null = null;
let tl: Timeline | null = null;
if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__wave = () => ({ tl });
let sr = 48000;

let visible = false;
let recording = false;
/** The take being recorded and its clip. */
/**
 * `at`: audio clock when the timeline passes `start` (samples), where the take was started. `keepFrom`: the clock
 * from which sound is kept: later by the way out to the ears and back in, so what is played on a click lands on its
 * place on the grid, and a moment earlier for the quiet before the first note (the clip starts as much before `start`).
 */
let rec: { take: Take; clip: Clip; at: number; keepFrom: number; start: number } | null = null;
/** Time for the click on the very first beat to be scheduled, s. */
const REC_LEAD_S = 0.05;
/** Kept from before a recording made to the metronome starts, s. */
const PRE_ROLL_S = 0.1;
/** Keep the right edge of the view on the recording head. */
let follow = true;
let viewStart = 0;
let viewSpan = 3;
let gain = 1;
let levelDb = -Infinity;
let hover: { x: number; y: number } | null = null;
let play: { src: AudioBufferSourceNode; from: number; at: number } | null = null;
/** Where Space starts playback (set by a click on the wave). */
let marker: number | null = null;
/** Where playback was paused; Space resumes from here until a new marker is set. */
let pausedAt: number | null = null;
/** Time range selected for playback and export, seconds. */
let selection: { a: number; b: number } | null = null;
let selClip: Clip | null = null;
/** Block peaks (time, dBFS) of the last 3 s, for the weak-signal warning. */
const recentPeaks: [number, number][] = [];
let inputSince = 0;

const wave = $<HTMLCanvasElement>("wv-canvas");
const over = $<HTMLCanvasElement>("wv-over");

interface Colors {
  stage: string;
  wave: string;
  clip: string;
  grid: string;
  axis: string;
  text: string;
  play: string;
  warn: string;
  good: string;
  box: string;
}
function readColors(): Colors {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return {
    stage: v("--stage"),
    wave: v("--scope-wave"),
    clip: v("--scope-clip"),
    grid: v("--scope-grid"),
    axis: v("--scope-axis"),
    text: v("--scope-text"),
    play: v("--scope-play"),
    warn: v("--scope-warn"),
    good: v("--scope-good"),
    box: v("--scope-box"),
  };
}
let col = readColors();
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => (col = readColors()));

/** The input is switched on by itself once, the first time the tab is shown; after that only by hand. */
let autoInput = true;

export function setWaveVisible(v: boolean) {
  visible = v;
  if (v && autoInput) {
    autoInput = false;
    if (!inputOn()) void openInput();
  }
  // The rhythm exercise is played to the metronome; leaving the tab stops it, coming back starts it again.
  if (v && rhythmEx() && !metronomeOn()) void startMetronome();
  if (v) {
    col = readColors();
    requestAnimationFrame(loop);
  } else stopMetronome(); // its controls are on this tab
}

const total = () => (tl ? tl.length / sr : 0);
/** Where new audio is arriving (the end of the recording clip), or the end of the timeline. */
const head = () => (rec ? clipEnd(rec.clip) / sr : total());

function clampView() {
  const t = total();
  // While live (or empty) allow a window wider than the recording so it can fill up.
  const maxSpan = Math.max(t, recording || t === 0 ? 10 : 0.01);
  viewSpan = Math.min(Math.max(viewSpan, 16 / sr), maxSpan);
  if (follow) viewStart = Math.max(0, head() - viewSpan);
  else viewStart = Math.min(Math.max(viewStart, 0), Math.max(0, t - viewSpan));
}

/** Blocks of the raw input (after channel choice and input gain): only the level meter and warning. */
function onInputBlock(d: Float32Array) {
  feedTuner(d, sr);
  let pk = 0;
  for (let i = 0; i < d.length; i++) pk = Math.max(pk, Math.abs(d[i]));
  const db = pk > 0 ? 20 * Math.log10(pk) : -Infinity;
  levelDb = db > levelDb ? db : levelDb - 0.6;
  const now = performance.now();
  recentPeaks.push([now, db]);
  while (recentPeaks.length && recentPeaks[0][0] < now - 3000) recentPeaks.shift();
  autoLevel(pk, d.length / sr, now);
}

/** Raw (pre-gain) block peaks of the last 6 s. */
const rawPeaks: [number, number][] = [];
let lastGainSave = 0;

/**
 * Slow auto-level of the input. Gain moves only between takes (6 dB/s up, 10 dB/s down) so it never
 * reshapes a note's decay; during recording it only backs off to stop clipping.
 */
function autoLevel(pk: number, dt: number, now: number) {
  const raw = pk / 10 ** (settings.inGainDb / 20);
  rawPeaks.push([now, raw]);
  while (rawPeaks.length && rawPeaks[0][0] < now - 6000) rawPeaks.shift();
  if (!settings.autoInGain) return;
  if (pk > 0.89) {
    // Clipping: drop at once so the peak lands near −6 dB.
    setInGain(settings.inGainDb - 20 * Math.log10(pk / 0.5));
    return;
  }
  if (recording || rawPeaks.length < 50) return;
  const sorted = rawPeaks.map((p) => p[1]).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.2)];
  let loud = 0;
  for (const [t, v] of rawPeaks) if (t >= now - 4000) loud = Math.max(loud, v);
  // Only adjust while something is being played (12 dB above the background).
  if (loud < 1e-6 || loud < floor * 4) return;
  let want = settings.targetDb - 20 * Math.log10(loud);
  // Never lift the hiss above NOISE_CEIL_DB: past that, more gain is mostly more noise.
  if (noiseDb !== null) want = Math.min(want, NOISE_CEIL_DB - noiseDb);
  want = Math.min(50, Math.max(0, want));
  const diff = want - settings.inGainDb;
  // Only ever turns down: the gain set by hand is the ceiling, auto-level never raises it (nor the hiss).
  if (diff > -1.5) return;
  setInGain(settings.inGainDb + Math.max(-10 * dt, diff));
}

/** Highest level the input noise may reach after auto-gain, dB RMS. */
const NOISE_CEIL_DB = -60;

function showNoise() {
  const el = document.getElementById("st-noise");
  if (!el) return;
  el.textContent =
    noiseDb === null
      ? "Шум входа ещё не измерен — включите вход."
      : `Шум входа: ${Math.round(noiseDb)} дБ, после усиления ${Math.round(noiseDb + settings.inGainDb)} дБ. ` +
        `Автоусиление не поднимает шум выше ${NOISE_CEIL_DB} дБ.`;
}

function setInGain(db: number) {
  settings.inGainDb = Math.min(50, Math.max(0, db));
  inputMsg({ gain: 10 ** (settings.inGainDb / 20) });
  const now = performance.now();
  if (now - lastGainSave > 2000) {
    lastGainSave = now;
    saveSettings();
  }
}

/**
 * Recorded blocks: the processed signal (after all effects) is what is shown, played and saved; the clean
 * guitar beside it is what the exercise analysis listens to (distortion flattens attacks and pitch).
 */
function onTapBlock(wet: Float32Array, dry: Float32Array, t: number) {
  if (cal) cal.blocks.push({ t, x: dry.slice() });
  if (!recording || !rec) return;
  const skip = Math.round((rec.keepFrom - t) * sr);
  if (skip >= wet.length) return;
  if (skip > 0) {
    wet = wet.subarray(skip);
    dry = dry.subarray(skip);
  }
  rec.take.store.push(wet);
  rec.take.dry?.push(dry);
  rec.clip.to = rec.take.store.length;
}

function routeTap(from: AudioNode) {
  if (!tap) return;
  if (tapFrom) {
    try {
      tapFrom.disconnect(tap, 0, 0); // only the processed input: the clean one may come from the same node
    } catch {
      /* was not connected */
    }
  }
  from.connect(tap, 0, 0);
  tapFrom = from;
}

/**
 * The audio context and timeline, created on first use (input, a file import, the metronome). Callers that
 * come while it is being made wait for the same one: two contexts would each have a recorder, and both would
 * write into the take, block by block, one of them silence.
 */
let ctxMaking: Promise<AudioContext> | null = null;
function ensureCtx() {
  return (ctxMaking ??= makeCtx().catch((e) => {
    ctxMaking = null; // try again next time
    throw e;
  }));
}
async function makeCtx() {
  // NAM models are trained at 48 kHz.
  let c: AudioContext;
  try {
    c = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
  } catch {
    c = new AudioContext({ latencyHint: "interactive" });
  }
  await c.audioWorklet.addModule(workletUrl);
  ctx = c;
  sr = c.sampleRate;
  tl = new Timeline(sr);
  tap = new AudioWorkletNode(c, "wave-tap", {
    numberOfInputs: 2,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
    channelInterpretation: "discrete",
  });
  // In the desktop app the native engine records; this one would add silence of its own.
  if (!native)
    tap.port.onmessage = (e: MessageEvent<{ wet: Float32Array; dry: Float32Array; t: number }>) => onTapBlock(e.data.wet, e.data.dry, e.data.t);
  const mute = c.createGain();
  mute.gain.value = 0;
  tap.connect(mute).connect(c.destination);
  return c;
}

/**
 * One tab at a time holds the input: two would both send the guitar to the headphones, doubled and out of
 * step. A tab that switches its input on tells the others, which switch theirs off.
 */
const inputBus = "BroadcastChannel" in window ? new BroadcastChannel("guitar-tutor-input") : null;
inputBus?.addEventListener("message", (e) => {
  if (e.data !== "input-on" || !inputOn()) return;
  closeInput();
  $("wv-status").textContent = "Вход выключен: его включили в другой вкладке приложения.";
});

/** Browsers start sound only after the person has acted on the page: resume at the first click or key. */
function resumeOnGesture(c: AudioContext) {
  const strip = () => {
    const s = $("wv-status");
    s.textContent = s.textContent!.replace(/ — звук и запись пойдут.*$/, "");
  };
  c.addEventListener("statechange", () => c.state === "running" && strip());
  // A site the browser already lets play sound starts at once.
  void c.resume();
  const go = () => {
    void c.resume();
    for (const t of ["pointerdown", "keydown"]) window.removeEventListener(t, go, true);
  };
  for (const t of ["pointerdown", "keydown"]) window.addEventListener(t, go, true);
}

/** In the desktop app: the sound card through the native engine. */
async function openNativeInput() {
  const status = $("wv-status");
  const start = $<HTMLButtonElement>("wv-start");
  status.textContent = "Открываю звуковую карту…";
  start.disabled = true;
  try {
    const c = await ensureCtx();
    resumeOnGesture(c); // only for playing back takes
    native!.targetRate = sr; // blocks at another rate are converted to the timeline's
    const r = await native!.open(settings.audio);
    if (!r.ok) {
      status.textContent = `Не удалось открыть звуковую карту: ${r.error}`;
      start.disabled = false;
      return;
    }
    nativeOn = true;
    // Windows calls headsets' outputs "Speakers (…)" too: those are on the head, not next to the mic.
    const outName = r.name.split(" → ").at(-1) ?? "";
    nativeSpeakers = /динамики|speakers/i.test(outName) && !/headset|headphone|наушник|гарнитур/i.test(outName);
    // The guitar input is chosen when the card is opened.
    inputMsg({ gain: 10 ** (settings.inGainDb / 20), gate: settings.gateOn, gateMarginDb: settings.gateMarginDb });
    native!.onBlock = (dry, wet, t) => {
      onInputBlock(dry);
      onTapBlock(wet, dry, t);
    };
    native!.onChannels = (rep) => onChannels(rep);
    inputSince = performance.now();
    inputBus?.postMessage("input-on");
    const lat = Math.round((native!.inLatency + native!.outLatency) * 1000);
    status.textContent =
      `Вход: ${r.name}, ${r.sampleRate / 1000} кГц, задержка ${lat} мс (нативный звук)` +
      (r.sampleRate !== sr ? ` — карта работает на ${r.sampleRate / 1000} кГц: запись пересчитывается в ${sr / 1000} кГц, но усилители обучены на ${sr / 1000} кГц и звучат на другой частоте чуть иначе` : "");
    start.textContent = "Выключить вход";
    start.disabled = false;
    if (!monitor) void startMonitor();
    $<HTMLButtonElement>("wv-rec").disabled = false;
    await fillDevices(settings.deviceId);
  } catch (e) {
    console.error(e);
    status.textContent = `Не удалось включить вход: ${(e as Error).message}`;
    start.disabled = false;
  }
}

async function openInput() {
  if (native) return openNativeInput();
  const status = $("wv-status");
  const start = $<HTMLButtonElement>("wv-start");
  status.textContent = "Жду разрешения на микрофон…";
  start.disabled = true;
  stream?.getTracks().forEach((t) => t.stop());
  source?.disconnect();
  node?.disconnect();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: settings.deviceId ? { ideal: settings.deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        // Interfaces often carry the guitar on input 2; ask for both channels and pick one.
        channelCount: { ideal: 2 },
      },
    });
    const c = await ensureCtx();
    // Opened by itself on load the context stays suspended until the page is clicked or a key is pressed.
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) resumeOnGesture(c);
    else await c.resume();
    source = c.createMediaStreamSource(stream);
    node = new AudioWorkletNode(c, "wave-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
    });
    node.port.onmessage = (e: MessageEvent<Float32Array | ChannelReport>) =>
      e.data instanceof Float32Array ? onInputBlock(e.data) : onChannels(e.data);
    node.port.postMessage({
      mode: settings.channel,
      gain: 10 ** (settings.inGainDb / 20),
      gate: settings.gateOn,
      gateMarginDb: settings.gateMarginDb,
    });
    const mute = c.createGain();
    mute.gain.value = 0;
    source.connect(node).connect(mute).connect(c.destination);
    // The clean guitar goes to the recorder's second input, for the analysis.
    if (tap) node.connect(tap, 0, 1);
    // The effect chain always runs (the headphone switch only mutes it); recording taps its output.
    if (monitor instanceof Monitor) {
      node.connect(monitor.input);
      routeTap(monitor.wet);
    } else {
      routeTap(node);
      void startMonitor();
    }

    inputSince = performance.now();
    inputBus?.postMessage("input-on");
    const track = stream.getAudioTracks()[0];
    status.textContent = `Вход: ${track.label || "микрофон"}, ${sr / 1000} кГц` + (c.state === "running" ? "" : " — звук и запись пойдут после первого клика или нажатия клавиши на странице");
    start.textContent = "Выключить вход";
    start.disabled = false;
    $<HTMLButtonElement>("wv-rec").disabled = !monitor;
    await fillDevices(track.getSettings().deviceId ?? "");
  } catch (e) {
    console.error(e);
    const err = e as DOMException;
    status.textContent =
      err.name === "NotAllowedError"
        ? "Доступ к микрофону запрещён. Разрешите его в настройках сайта и нажмите снова."
        : err.name === "NotFoundError"
          ? "Аудиовход не найден. Подключите звуковую карту или микрофон."
          : `Не удалось включить вход: ${err.message}`;
    start.disabled = false;
  }
}

/**
 * Turns the input off and puts the input panel back as it was before it was switched on: recording and
 * playback stop (what was recorded stays on the timeline), the device is released and can be chosen anew.
 */
function closeInput() {
  stopAll();
  if (nativeOn) {
    void native!.close();
    native!.onBlock = native!.onChannels = null;
    nativeOn = false;
  }
  stream?.getTracks().forEach((t) => t.stop());
  source?.disconnect();
  if (node) {
    node.port.onmessage = null; // reports already on their way must not light the panel up again
    node.disconnect();
  }
  if (tapFrom === node) tapFrom = null;
  stream = null;
  source = null;
  node = null;
  levelDb = -Infinity;
  recentPeaks.length = 0;
  rawPeaks.length = 0;
  noiseDb = null;
  showNoise();
  const start = $<HTMLButtonElement>("wv-start");
  start.textContent = "Включить аудиовход";
  start.disabled = false;
  $<HTMLButtonElement>("wv-rec").disabled = true;
  const dev = $<HTMLSelectElement>("wv-device");
  dev.replaceChildren(new Option("—"));
  dev.disabled = true;
  const chan = $<HTMLSelectElement>("wv-chan");
  ["Авто", "Канал 1", "Канал 2"].forEach((t, i) => (chan.options[i].textContent = t));
  chan.value = String(settings.channel);
  chan.disabled = true;
  $("wv-status").textContent = "Вход выключен.";
}

interface ChannelReport {
  sel: number;
  channels: number;
  db: number[];
  /** Noise floor of the raw input (mean square, dB), null until measured. */
  floorDb: number | null;
  gateOpen: boolean;
}
/** Raw input noise floor, dB RMS. */
let noiseDb: number | null = null;
function onChannels(r: ChannelReport) {
  noiseDb = r.floorDb;
  showNoise();
  const sel = $<HTMLSelectElement>("wv-chan");
  // The app's list is the card's inputs; only the automatic choice reports which one it took.
  if (native) {
    if (settings.audio.channel < 0 && sel.options.length > 2) sel.options[0].textContent = `Авто: громкий из 1 и 2 (сейчас ${r.sel + 1})`;
    return;
  }
  sel.disabled = r.channels < 2;
  const auto = sel.options[0];
  auto.textContent = r.channels < 2 ? "Один канал" : `Авто (сейчас ${r.sel + 1})`;
  // Show per-channel levels so a silent input is obvious.
  for (let c = 0; c < 2; c++) {
    const o = sel.options[c + 1];
    const db = r.db[c];
    o.textContent = `Канал ${c + 1}${db !== undefined ? ` · ${db < -90 ? "тишина" : `${Math.round(db)} дБ`}` : ""}`;
  }
}

/** The native engine's sound cards, by name; empty: the system's. */
async function fillNativeDevices() {
  const d = await native!.devices();
  const opts = (list: string[], cur: string, def: string) => [
    new Option(def, ""),
    ...list.map((n) => {
      const o = new Option(n, n);
      o.selected = n === cur;
      return o;
    }),
  ];
  const inSel = $<HTMLSelectElement>("wv-device"), outSel = $<HTMLSelectElement>("mo-out");
  const a = settings.audio;
  inSel.replaceChildren(...opts(d.inputs, a.input, "Системный вход"));
  outSel.replaceChildren(...opts(d.outputs, a.output, "Системный выход"));
  inSel.value = d.inputs.includes(a.input) ? a.input : "";
  outSel.value = d.outputs.includes(a.output) ? a.output : "";
  inSel.disabled = outSel.disabled = false;
  outSel.title = "";
  await fillNativeChannels();
}

/**
 * The app opens one input of the card or two to pick the louder: every input of the card is offered, by its
 * name (an aggregate device can put the guitar at input 67).
 */
async function fillNativeChannels() {
  const s = await native!.setup();
  const sel = $<HTMLSelectElement>("wv-chan");
  const names = s.inputChannels;
  sel.replaceChildren(
    new Option(names.length > 1 ? "Авто: громкий из 1 и 2" : "Один канал", "auto"),
    ...names.map((n, i) => new Option(`${i + 1}: ${n}`, String(i))),
  );
  sel.value = settings.audio.channel >= 0 && settings.audio.channel < names.length ? String(settings.audio.channel) : "auto";
  sel.disabled = names.length < 2;
}

async function fillDevices(currentId: string) {
  if (native) return fillNativeDevices();
  const sel = $<HTMLSelectElement>("wv-device");
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
  sel.replaceChildren(
    ...devs.map((d, i) => {
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || `Вход ${i + 1}`;
      o.selected = d.deviceId === currentId;
      return o;
    }),
  );
  sel.disabled = false;
  await fillOutputs();
}

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };

async function fillOutputs() {
  const sel = $<HTMLSelectElement>("mo-out");
  if (!(ctx as SinkContext | null)?.setSinkId) {
    sel.title = "Этот браузер не умеет выбирать выход: используется системный.";
    return;
  }
  const outs = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "audiooutput" && d.deviceId !== "default",
  );
  const def = document.createElement("option");
  def.value = "";
  def.textContent = "Системный по умолчанию";
  sel.replaceChildren(
    def,
    ...outs.map((d, i) => {
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || `Выход ${i + 1}`;
      return o;
    }),
  );
  if (!outs.some((d) => d.deviceId === settings.outId)) settings.outId = "";
  sel.value = settings.outId;
  sel.disabled = false;
  await applySink();
}

async function applySink() {
  const c = ctx as SinkContext | null;
  if (!c?.setSinkId) return;
  try {
    await c.setSinkId(settings.outId);
  } catch (e) {
    console.error(e);
    moStatus(`Не удалось переключить выход: ${(e as Error).message}`);
  }
}

const ICON = {
  play: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z"/></svg>',
  pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z"/></svg>',
};

/** From a sound being scheduled to the player's answer to it arriving, as far as the browser knows, s. */
function browserLatency() {
  if (native) return native.inLatency + native.outLatency;
  return (ctx?.outputLatency || ctx?.baseLatency || 0) + inputLatency();
}
/** From the guitar to the recording, as far as the browser knows, s. */
const inputLatency = () =>
  native ? native.inLatency : ((stream?.getAudioTracks()[0]?.getSettings() as { latency?: number } | undefined)?.latency ?? 0);

/** The delay compensated for. */
const latencyMs = () => (settings.latAuto ? browserLatency() * 1000 : (settings.latMs ?? Math.round(browserLatency() * 1000)));

/** During the count-in the metronome plays the rhythm exercise's pattern too: twice in a 4/4 bar. */
function countIn(at: number, startPos: number) {
  status("Отсчёт: запись начнётся через такт…");
  const from = startPos - (at - clockNow());
  if (rhythmEx()) {
    const step = eighth();
    for (let k = Math.ceil(from / step - 1e-6); k * step < startPos - 1e-6; k++)
      if (pattern()[((k % 4) + 4) % 4] === "x") metronomeNote(at + k * step - startPos);
  }
  const r = rec;
  setTimeout(() => rec === r && r && status(`Запись: ${r.take.name}`), Math.max(0, (at - clockNow()) * 1000));
}

function setRecording(on: boolean) {
  if (on === recording) return;
  if (on) {
    if (!ctx || !tl || !inputOn()) return;
    stopPlay();
    // A new take starts at the marker (or the end); over existing audio it goes on a free lane, one with
    // nothing after the marker, since the take may grow without limit.
    const pos = marker !== null ? Math.min(Math.round(marker * sr), tl.length) : tl.length;
    const lane = tl.freeLane(pos, Infinity);
    const take = tl.newTake(`Дубль ${tl.takeCount + 1}`, new SampleStore(), new SampleStore());
    tl.checkpoint();
    const now = clockNow();
    const clicks = clicksToRecording();
    // To the metronome, a bar is counted in first and nothing is kept from it.
    const countIn = clicks ? (countInBeats() * 60) / settings.bpm : 0;
    const at = clicks ? now + REC_LEAD_S + countIn : now;
    // To the metronome a first note comes right on the take's start; a moment kept from before it gives the
    // analysis the quiet before that note. The clip starts that much earlier, so the timeline stays as is.
    const pre = clicks ? Math.min(PRE_ROLL_S, pos / sr) : 0;
    rec = {
      take,
      clip: tl.addClip(take, 0, 0, pos - Math.round(pre * sr), lane),
      at,
      keepFrom: clicks ? at + latencyMs() / 1000 - pre : 0,
      start: pos,
    };
    selClip = rec.clip;
    selection = null;
    follow = true;
  } else if (rec && tl) {
    // An empty take leaves no clip behind.
    if (rec.clip.to === 0) tl.clips = tl.clips.filter((c) => c !== rec!.clip);
    marker = clipEnd(rec.clip) / sr;
    rec = null;
  }
  recording = on;
  if (on) {
    pokeMetronome();
    if (rec && rec.at > clockNow() + REC_LEAD_S) countIn(rec.at, rec.start / sr);
  }
  $("wv-rec").classList.toggle("on", on);
  $("wv-rec").setAttribute("aria-pressed", String(on));
  clampView();
  renderEditState();
}

function stopAll() {
  if (recording) setRecording(false);
  if (play) stopPlay();
  // Stop returns the playhead to the marker.
  pausedAt = null;
}

function toStart() {
  const wasPlaying = !!play;
  stopAll();
  marker = 0;
  follow = false;
  viewStart = 0;
  clampView();
  if (wasPlaying) togglePlay();
}

function toEnd() {
  stopAll();
  marker = total();
  follow = true;
  clampView();
}

/** Space: stops a recording, otherwise play / pause. */
function spaceAction() {
  if (recording) setRecording(false);
  else togglePlay();
}

const playPos = () => (play && ctx ? play.from + (ctx.currentTime - play.at) : null);

function stopPlay(pause = false) {
  if (!play) return;
  pausedAt = pause ? playPos() : null;
  play.src.onended = null;
  play.src.stop();
  play = null;
  $("wv-play").innerHTML = ICON.play;
  $("wv-play").classList.remove("on");
}

function setMarker(t: number) {
  marker = Math.min(Math.max(t, 0), total());
  pausedAt = null;
  if (play) {
    stopPlay();
    togglePlay();
  }
}

function togglePlay() {
  if (play) return stopPlay(true);
  if (!ctx || !tl || !tl.length) return;
  if (recording) setRecording(false);
  let from = pausedAt ?? marker ?? selection?.a ?? viewStart;
  if (from >= total() - 0.01) from = marker ?? 0;
  // Inside a selection, play to its end.
  const end = selection && from >= selection.a && from < selection.b ? selection.b : total();
  pausedAt = null;
  const data = tl.render(from * sr, end * sr);
  if (!data.length) return;
  const buf = ctx.createBuffer(1, data.length, sr);
  buf.copyToChannel(data, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  // Takes are recorded after the effects: play them straight to the output.
  src.connect(monitor ? monitor.playIn : ctx.destination);
  src.onended = () => stopPlay();
  void ctx.resume();
  src.start();
  play = { src, from, at: ctx.currentTime };
  pokeMetronome();
  $("wv-play").innerHTML = ICON.pause;
  $("wv-play").classList.add("on");
}

function clearAll() {
  if (recording) setRecording(false);
  stopPlay();
  tl?.clear();
  selClip = null;
  selection = null;
  follow = true;
  viewSpan = 3;
  hover = null;
  marker = pausedAt = null;
  pmKey = "";
  clampView();
  renderEditState();
}

// ---------- editing ----------

/** Grid step in seconds, or null when snapping is off. */
function gridStep() {
  if (settings.grid === "off") return null;
  const beat = 60 / settings.bpm;
  return settings.grid === "1" ? beat * 4 : (beat * 4) / Number(settings.grid);
}

function splitAtMarker() {
  if (!tl || marker === null || recording) return;
  const s = Math.round(marker * sr);
  const own = selClip && s > selClip.pos && s < clipEnd(selClip) ? selClip : null;
  const made = tl.split(s, own);
  if (made.length) {
    selClip = made[0];
    status(`Разрезано: ${made.length === 1 ? "1 кусочек" : `${made.length} кусочка`} по маркеру.`);
  } else status("Под маркером нет кусочка, который можно разрезать.");
  renderEditState();
}

function deleteClip() {
  if (!tl || !selClip || recording) return;
  tl.remove(selClip);
  selClip = null;
  renderEditState();
}

function undo() {
  if (!tl || recording) return;
  if (tl.undo()) {
    selClip = null;
    status("Отменено.");
  }
  renderEditState();
}

const status = (t: string) => ($("wv-edit-status").textContent = t);

function renderEditState() {
  const has = !!tl && tl.clips.length > 0;
  $<HTMLButtonElement>("ed-split").disabled = !has || recording;
  $<HTMLButtonElement>("ed-del").disabled = !selClip || recording;
  $<HTMLButtonElement>("ed-undo").disabled = !tl?.canUndo || recording;
  $<HTMLButtonElement>("ed-save-all").disabled = !has || recording;
  $<HTMLButtonElement>("ed-save-sel").disabled = !has || !selection || recording;
  $("ed-sel").textContent = selection
    ? `Выделено ${fmtClock(selection.a)}–${fmtClock(selection.b)} (${fmtSpan(selection.b - selection.a)})`
    : "";
}

function fileStamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}

function saveWav(part: boolean) {
  if (!tl || !tl.length) return;
  const a = part && selection ? selection.a : 0;
  const b = part && selection ? selection.b : total();
  const blob = encodeWav(tl.render(a * sr, b * sr), sr);
  const name = `guitar_${fileStamp()}${part ? "_fragment" : ""}.wav`;
  if (native) {
    nativeSave(name, blob).then(
      (path) => path && status(`Сохранено: ${path} (${fmtSpan(b - a)}, WAV 24 бит, ${sr / 1000} кГц).`),
      (e: Error) => status(`Не удалось сохранить: ${e.message}`),
    );
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  status(`Сохранено: ${link.download} (${fmtSpan(b - a)}, WAV 24 бит, ${sr / 1000} кГц).`);
}

/** Adds an audio file at `at` (or the marker, or the end). Returns its clip, or null if it could not be read. */
async function importFile(f: File, at?: { t: number; lane: number }): Promise<Clip | null> {
  try {
    const c = await ensureCtx();
    status(`Читаю «${f.name}»…`);
    const audio = await c.decodeAudioData(await f.arrayBuffer());
    const len = audio.length;
    const mono = new Float32Array(len);
    for (let ch = 0; ch < audio.numberOfChannels; ch++) {
      const d = audio.getChannelData(ch);
      for (let i = 0; i < len; i++) mono[i] += d[i] / audio.numberOfChannels;
    }
    const store = new SampleStore();
    store.push(mono);
    const t = tl!;
    const take = t.newTake(f.name.replace(/\.[^.]+$/, ""), store);
    const want = at ? at.t : marker;
    const pos = want !== null ? Math.min(Math.max(0, Math.round(want * sr)), t.length) : t.length;
    t.checkpoint();
    const clip = t.addClip(take, 0, len, pos, t.freeLane(pos, len, Math.min(at?.lane ?? 0, t.lanes - 1)));
    selClip = clip;
    follow = false;
    status(`Добавлен «${take.name}» (${fmtSpan(len / sr)}).`);
    renderEditState();
    return clip;
  } catch (e) {
    console.error(e);
    status(`Не удалось открыть «${f.name}»: это не аудиофайл или формат не поддерживается.`);
    return null;
  }
}

// ---------- drawing ----------

function fit(c: HTMLCanvasElement) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const g = c.getContext("2d")!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  return { g, W: w, H: h, dpr };
}

function niceStep(x: number) {
  const p = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 2, 5, 10]) if (m * p >= x) return m * p;
  return 10 * p;
}

function fmtTime(t: number, step: number) {
  if (step < 0.001) {
    const d = Math.max(0, Math.ceil(-Math.log10(step * 1000) - 1e-9));
    return `${(t * 1000).toFixed(d)} мс`;
  }
  const d = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
  const m = Math.floor(t / 60);
  const s = (t - m * 60).toFixed(d).padStart(d ? d + 3 : 2, "0");
  return `${m}:${s}`;
}

const fmtClock = (t: number) => {
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(3).padStart(6, "0")}`;
};

function fmtSpan(s: number) {
  if (s < 0.001) return `${(s * 1e6).toFixed(0)} мкс`;
  if (s < 1) return `${(s * 1000).toFixed(s < 0.01 ? 2 : s < 0.1 ? 1 : 0)} мс`;
  return `${s.toFixed(s < 10 ? 2 : 1)} с`;
}

const fmtDb = (v: number) => (v > 1e-6 ? `${(20 * Math.log10(v)).toFixed(1)} дБ` : "−∞ дБ");

const RULER = 22;
const MAX_GAIN = 300;
/** Auto height never scales up sounds below this peak (−24 dBFS): they are not what is being played. */
const AUTO_FLOOR = 10 ** (-24 / 20);
let peakCache = { key: "", at: 0, peak: 0 };
/** Loudest sample on the whole timeline, refreshed at most 5 times a second. */
function loudestPeak() {
  if (!tl) return 0;
  const key = `${tl.clips.length}:${tl.length}`;
  const now = performance.now();
  if (key !== peakCache.key && now - peakCache.at > 200) {
    const [mn, mx] = tl.range(0, tl.length);
    peakCache = { key, at: now, peak: Math.max(-mn, mx, 0) };
  }
  return peakCache.peak;
}
/** Lanes shown: the used ones, plus an empty one while a clip is being dragged. */
// No spare lane while dragging: it would shrink every lane (and the wave) the moment a clip is grabbed.
// A new lane appears only when a clip is dropped into the bottom strip of the last lane (see pointermove).
const laneCount = () => (tl ? tl.lanes : 1);

function drawWave() {
  const { g, W, H, dpr } = fit(wave);
  g.fillStyle = col.stage;
  g.fillRect(0, 0, W, H);
  const top = RULER * dpr;
  const lanes = laneCount();
  const laneH = (H - top) / lanes;
  const xOf = (t: number) => ((t - viewStart) / viewSpan) * W;

  // musical grid
  const gs = gridStep();
  if (gs && (gs / viewSpan) * W >= 6 * dpr) {
    const beat = 60 / settings.bpm;
    for (let k = Math.ceil(viewStart / gs); k * gs <= viewStart + viewSpan; k++) {
      const t = k * gs;
      const bar = Math.abs(t / (beat * 4) - Math.round(t / (beat * 4))) < 1e-6;
      g.fillStyle = bar ? col.axis : col.grid;
      g.fillRect(Math.round(xOf(t)), top, dpr, H - top);
    }
  }
  // time ruler
  const step = niceStep((viewSpan * 110 * dpr) / W);
  g.font = `${11 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
  g.textBaseline = "middle";
  for (let t = Math.ceil(viewStart / step) * step; t <= viewStart + viewSpan; t += step) {
    const x = Math.round(xOf(t));
    g.fillStyle = col.grid;
    g.fillRect(x, 0, dpr, top);
    if (!gs) g.fillRect(x, top, dpr, H - top);
    g.fillStyle = col.text;
    g.fillText(fmtTime(t, step), x + 4 * dpr, top / 2);
  }
  // lane separators
  g.fillStyle = col.grid;
  for (let l = 1; l < lanes; l++) g.fillRect(0, Math.round(top + l * laneH), W, dpr);

  if (selection) {
    const x0 = xOf(selection.a), x1 = xOf(selection.b);
    g.fillStyle = col.play;
    g.globalAlpha = 0.14;
    g.fillRect(x0, top, x1 - x0, H - top);
    g.globalAlpha = 0.6;
    g.fillRect(Math.round(x0), top, dpr, H - top);
    g.fillRect(Math.round(x1), top, dpr, H - top);
    g.globalAlpha = 1;
  }

  if (settings.autoGain && tl && tl.length) {
    // One steady height for the whole session: the loudest sound recorded so far fills 85 %, and nothing
    // quieter than AUTO_FLOOR is ever blown up (silence and hiss at the start of a take stay small).
    const want = Math.min(MAX_GAIN, Math.max(1, 0.85 / Math.max(loudestPeak(), AUTO_FLOOR)));
    gain += (want - gain) * (want < gain ? 0.5 : 0.15);
  }
  if (tl && tl.clips.length) {
    const checks = new Map<Take, Map<PmNote, PitchCheck>>();
    if (pitchView()) fitPitch();
    const loud = new Map<Take, LoudNote[]>();
    const loudOf = (t: Take) => {
      let l = loud.get(t);
      if (!l) loud.set(t, (l = loudNotes(t)));
      return l;
    };
    if (settings.showLoud) fitLoud(loudOf);
    const mainH = laneH - loudH(laneH);
    specDeadline = performance.now() + SPEC_BUDGET_MS;
    for (const c of tl.clips) {
      const x0 = xOf(c.pos / sr), x1 = xOf(clipEnd(c) / sr);
      if (x1 < 0 || x0 > W) continue;
      drawClip(g, c, x0, x1, top + c.lane * laneH, laneH, W, dpr);
      if (settings.showSpec) drawSpec(g, W, top + c.lane * laneH, mainH, dpr, xOf, c);
      if (pitchView()) drawPitch(g, W, top + c.lane * laneH, mainH, dpr, xOf, c);
      if (settings.showLoud) drawLoud(g, W, top + c.lane * laneH, laneH, dpr, xOf, c, loudOf(c.take));
      if (settings.showWave && pmEx()) {
        let ch = checks.get(c.take);
        if (!ch) checks.set(c.take, (ch = pitchChecks(c.take.pm.notes)));
        drawPmMarks(g, W, top + c.lane * laneH, waveH(mainH), dpr, xOf, c, ch, loudAtOf(loudOf(c.take)));
      }
    }
    if (rhythmEx()) drawRhythm(g, W, top, H, dpr, xOf);
  } else {
    g.fillStyle = col.text;
    g.textAlign = "center";
    g.fillText(
      ctx ? "Нажмите ● или клавишу R, чтобы записать, или перетащите сюда аудиофайл." : "Включите аудиовход или перетащите сюда аудиофайл.",
      W / 2,
      top + (H - top) / 2 - 20 * dpr,
    );
    g.textAlign = "start";
  }

  if (marker !== null) {
    const x = Math.round(xOf(marker));
    if (x >= 0 && x <= W) {
      g.fillStyle = col.axis;
      g.fillRect(x, 0, dpr, H);
    }
  }
  const pos = playPos() ?? pausedAt;
  if (pos !== null) {
    const x = xOf(pos);
    if (x >= 0 && x <= W) {
      g.fillStyle = col.play;
      g.globalAlpha = play ? 1 : 0.55;
      g.fillRect(Math.round(x), 0, 2 * dpr, H);
      g.globalAlpha = 1;
    }
  }
}

function drawClip(g: CanvasRenderingContext2D, c: Clip, x0: number, x1: number, y0: number, h: number, W: number, dpr: number) {
  const st = c.take.store;
  const pad = 2 * dpr;
  const head = h > 46 * dpr ? 14 * dpr : 0;
  g.fillStyle = col.box;
  g.fillRect(x0, y0 + pad, x1 - x0, h - 2 * pad);
  if (c === selClip) {
    g.strokeStyle = col.play;
    g.lineWidth = 1.5 * dpr;
    g.strokeRect(x0 + dpr, y0 + pad + dpr, x1 - x0 - 2 * dpr, h - 2 * pad - 2 * dpr);
  }
  if (head) {
    g.save();
    g.beginPath();
    g.rect(Math.max(0, x0), y0, Math.min(W, x1) - Math.max(0, x0), h);
    g.clip();
    g.fillStyle = c === selClip ? col.play : col.text;
    g.font = `${10 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
    g.textBaseline = "top";
    g.fillText(c.take.name, Math.max(x0, 0) + 5 * dpr, y0 + pad + 2 * dpr);
    g.textBaseline = "middle";
    g.restore();
  }
  if (!settings.showWave) return;
  h = waveH(h - loudH(h));
  const mid = y0 + head / 2 + h / 2;
  const amp = ((h - head) / 2 - 4 * dpr) * gain;
  const yTop = y0 + pad + head, yBot = y0 + h - pad;
  const yOf = (v: number) => Math.min(yBot, Math.max(yTop, mid - (v - wCenter()) * amp));
  g.fillStyle = col.grid;
  const zero = mid + wCenter() * amp;
  if (zero >= yTop && zero <= yBot) g.fillRect(Math.max(0, x0), Math.round(zero), Math.min(W, x1) - Math.max(0, x0), dpr);

  const spp = (viewSpan * sr) / W;
  const s0 = viewStart * sr;
  const off = c.from - c.pos; // timeline sample → take sample
  if (spp >= 2) {
    const pxA = Math.max(0, Math.floor(x0)), pxB = Math.min(W, Math.ceil(x1));
    for (let px = pxA; px < pxB; px++) {
      const a = Math.max(c.pos, Math.floor(s0 + px * spp));
      // +1 overlaps the next column so steep edges stay connected.
      const b = Math.min(clipEnd(c), Math.max(a + 1, Math.floor(s0 + (px + 1) * spp)) + 1);
      if (b <= a) continue;
      const [mn, mx] = st.range(a + off, b + off);
      if (mn > mx) continue;
      g.fillStyle = mx >= 0.995 || mn <= -0.995 ? col.clip : col.wave;
      const y1 = yOf(mx), y2 = yOf(mn);
      if (y1 === y2 && (y1 === yTop || y1 === yBot) && mx > mn) continue; // all of it outside the magnified part
      g.fillRect(px, y1, 1, Math.max(dpr, y2 - y1));
    }
  } else {
    const i0 = Math.max(c.pos, Math.floor(s0) - 1);
    const i1 = Math.min(clipEnd(c) - 1, Math.ceil(s0 + W * spp) + 1);
    if (i1 < i0) return;
    g.strokeStyle = col.wave;
    g.lineWidth = 1.5 * dpr;
    g.beginPath();
    for (let i = i0; i <= i1; i++) {
      const x = (i - s0) / spp, y = yOf(st.at(i + off));
      if (i === i0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
    if (1 / spp > 7 * dpr) {
      g.fillStyle = col.wave;
      for (let i = i0; i <= i1; i++) {
        g.beginPath();
        g.arc((i - s0) / spp, yOf(st.at(i + off)), 2.5 * dpr, 0, Math.PI * 2);
        g.fill();
      }
    }
  }
}

/** Verdict on a note, worse is higher; where lanes overlap the worse one shows. */
const RANK = { none: 0, wait: 1, good: 2, warn: 3, bad: 4 } as const;

/** Verdict per overview column, or null outside the exercises. */
function overviewRanks(W: number, spp: number): Uint8Array | null {
  if (!tl || (!pmEx() && !lgEx())) return null;
  const ranks = new Uint8Array(W);
  // From a sample of the take to another, as seen through the clip; at least 2 columns, so none is missed.
  const mark = (c: Clip, from: number, to: number, rank: number) => {
    const off = c.pos - c.from;
    const a = Math.floor((Math.max(from, c.from) + off) / spp);
    const b = Math.max(a + 2, Math.ceil((Math.min(to, c.to) + off) / spp));
    for (let px = Math.max(0, a); px < Math.min(W, b); px++) ranks[px] = Math.max(ranks[px], rank);
  };
  const judged = new Map<Take, { from: number; to: number; rank: number }[]>();
  const judge = (take: Take) => {
    if (lgEx())
      return (take.lg.current ? [...take.lg.notes, take.lg.current] : take.lg.notes).map((n) => ({
        from: n.start * sr,
        to: n.end * sr,
        rank: !n.eval ? RANK.wait : lgClean(n, take) ? RANK.good : RANK.bad,
      }));
    const notes = take.pm.notes;
    const checks = pitchChecks(notes), loudAt = loudAtOf(loudNotes(take));
    return notes.map((n, i) => {
      const v = judgePm(n, checks, loudAt);
      return {
        from: n.start,
        to: Math.min(notes[i + 1]?.start ?? Infinity, n.start + (n.t20 ?? 0.2) * sr),
        rank: v.state === "wait" ? RANK.wait : v.state === "open" ? RANK.bad : v.state === "pm" && clean(v) ? RANK.good : RANK.warn,
      };
    });
  };
  // Eighths of the rhythm pattern that were not played.
  if (rhythmEx() && checked("rhythm"))
    for (const t of rhMissed) for (let px = Math.floor((t * sr) / spp), e = px + 2; px < e; px++) if (px >= 0 && px < W) ranks[px] = RANK.bad;
  for (const c of tl.clips) {
    let list = judged.get(c.take);
    if (!list) judged.set(c.take, (list = judge(c.take)));
    for (const n of list)
      // A palm-mute note belongs to the clip with its attack; a legato one to every clip it sounds in.
      if (lgEx() ? n.to > c.from && n.from < c.to : n.from >= c.from && n.from < c.to) mark(c, n.from, n.to, n.rank);
  }
  return ranks;
}

function drawOverview() {
  const { g, W, H, dpr } = fit(over);
  g.fillStyle = col.stage;
  g.fillRect(0, 0, W, H);
  const n = tl?.length ?? 0;
  if (!tl || !n) return;
  const mid = H / 2, amp = H / 2 - 3 * dpr;
  const spp = n / W;
  // In an exercise the wave is grey but for the notes, in the colour of their verdict; a strip below shows
  // the quiet ones too.
  const ranks = overviewRanks(W, spp);
  const colors = [col.text, col.wave, col.good, col.warn, col.clip];
  g.fillStyle = col.wave;
  for (let px = 0; px < W; px++) {
    if (ranks) {
      g.fillStyle = colors[ranks[px]];
      if (ranks[px]) g.fillRect(px, H - 4 * dpr, 1, 3 * dpr);
    }
    const a = Math.floor(px * spp);
    const b = Math.max(a + 1, Math.floor((px + 1) * spp));
    const [mn, mx] = tl.range(a, b);
    if (mn > mx) continue;
    g.fillRect(px, mid - mx * amp, 1, Math.max(dpr, (mx - mn) * amp));
  }
  const t = total();
  const x0 = (viewStart / t) * W;
  const w = Math.max(2 * dpr, (viewSpan / t) * W);
  g.fillStyle = col.grid;
  g.fillRect(0, 0, x0, H);
  g.fillRect(x0 + w, 0, W - x0 - w, H);
  g.strokeStyle = col.play;
  g.lineWidth = 1.5 * dpr;
  g.strokeRect(x0 + dpr, dpr, w - 2 * dpr, H - 2 * dpr);
}

function renderStats() {
  const len = total();
  $("wv-dur").textContent = `${len.toFixed(1)} с`;
  $("wv-rate").textContent = ctx ? `${(sr / 1000).toFixed(1)}` : "—";
  $("wv-span").textContent = fmtSpan(viewSpan);
  const spp = (viewSpan * sr) / Math.max(1, wave.clientWidth);
  $("wv-spp").textContent = spp >= 1 ? `${spp.toFixed(spp < 10 ? 1 : 0)} сэмпл./пиксель` : `${(1 / spp).toFixed(1)} пикс./сэмпл`;
  if (tl && tl.length) {
    const [mn, mx] = tl.range(Math.floor(viewStart * sr), Math.ceil((viewStart + viewSpan) * sr));
    $("wv-peak").textContent = mn <= mx ? fmtDb(Math.max(-mn, mx)) : "—";
  } else $("wv-peak").textContent = "—";
  $("wv-gain").textContent = `×${gain < 10 ? gain.toFixed(1) : gain.toFixed(0)}${settings.autoGain ? " авто" : ""}`;
  renderWeak();
  showInGain();
  const lv = Math.max(0, Math.min(1, (levelDb + 60) / 60));
  const lvl = $("wv-level");
  lvl.style.width = `${lv * 100}%`;
  lvl.classList.toggle("hot", levelDb > -1);

  const cur = $("wv-cursor");
  if (hover && tl && tl.length) {
    const { t, lane } = locate(hover.x, hover.y);
    const i = Math.round(t * sr);
    if (i >= 0 && i < tl.length) {
      const c = tl.clipAt(i, lane);
      const v = tl.sampleAt(i);
      cur.textContent = `${fmtClock(t)} · сэмпл ${i} · ${v >= 0 ? "+" : ""}${v.toFixed(4)} (${fmtDb(Math.abs(v))})${c ? ` · ${c.take.name}` : ""}`;
      return;
    }
  }
  const at = playPos() ?? pausedAt ?? marker;
  if (at !== null) {
    const what = play ? "Играет" : pausedAt !== null ? "Пауза на" : "Маркер";
    cur.textContent = `${what} ${fmtClock(at)}`;
  } else cur.textContent = recording ? "Идёт запись · пробел — стоп" : "Клик — маркер, протяжка — выделение";
}

function renderTime() {
  const t = recording ? head() : (playPos() ?? pausedAt ?? marker ?? 0);
  $("wv-time").textContent = fmtClock(t);
  $("wv-time").classList.toggle("rec", recording);
}

function loop() {
  if (!visible) return;
  renderTime();
  if ((pmEx() || (settings.showLoud && !lgEx())) && tl) {
    for (const t of tl.takes) {
      t.pm.update(t.dry ?? t.store);
      if (pmEx()) findExtras(t);
    }
    if (rhythmEx()) findRhythm();
    const ft = focusTake();
    const key = ft ? `${ft.id}:${ft.pm.version}` : "";
    if (pmEx() && key !== pmKey) renderPm();
  }
  if ((pitchView() || lgEx()) && tl) {
    // The take on screen first; a long import is worked through a little per frame.
    const deadline = performance.now() + 10;
    const ft = focusTake();
    for (const t of [...(ft ? [ft] : []), ...tl.takes.filter((t) => t !== ft)]) {
      t.lg.setLimits(LIMITS[settings.lgStrict], lgOff);
      t.lg.update(t.dry ?? t.store, t !== rec?.take, deadline);
    }
    if (lgEx()) {
      const key = wlKeyOf(ft);
      if (key !== wlKey) renderWl();
      drawWlDetail();
    }
  }
  const pos = playPos();
  if (pos !== null && !drag && (pos > viewStart + viewSpan || pos < viewStart)) {
    follow = false;
    viewStart = pos - viewSpan * 0.05;
  }
  clampView();
  drawWave();
  drawOverview();
  renderStats();
  const live = $("wv-live");
  live.hidden = follow || !tl?.length;
  live.textContent = recording ? "К реальному времени →" : "К концу записи →";
  requestAnimationFrame(loop);
}

// ---------- interaction ----------

/** Timeline time and lane under a point in canvas CSS pixels. */
function locate(x: number, y: number) {
  const t = viewStart + (x / wave.clientWidth) * viewSpan;
  const laneH = (wave.clientHeight - RULER) / laneCount();
  const lane = Math.max(0, Math.floor((y - RULER) / laneH));
  return { t, lane };
}

wave.addEventListener(
  "wheel",
  (e) => {
    const rect = wave.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
    const dx = e.deltaX * k, dy = e.deltaY * k;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      const anchor = viewStart + x * viewSpan;
      const factor = Math.exp(Math.max(-1, Math.min(1, (dy || dx) * 0.003)));
      if (follow && factor < 1 && x < 0.85) follow = false;
      viewSpan *= factor;
      clampView();
      if (!follow) {
        viewStart = anchor - x * viewSpan;
        clampView();
      }
    } else if (e.altKey) {
      e.preventDefault();
      const zoom = Math.exp(-(dy || dx) * 0.003);
      const at = pitchAt(e.clientY - rect.top, rect.height);
      if (at !== null) {
        zoomPitch(zoom, at, viewStart + x * viewSpan, locate(e.clientX - rect.left, e.clientY - rect.top).lane);
        return;
      }
      settings.autoGain = false;
      saveSettings();
      renderViewMenu();
      gain = Math.min(MAX_GAIN, Math.max(1, gain * zoom));
    } else if (e.shiftKey || Math.abs(dx) > Math.abs(dy)) {
      e.preventDefault();
      const d = Math.abs(dx) > Math.abs(dy) ? dx : dy;
      panBy((d / rect.width) * viewSpan);
    } else if (waveAt(e.clientY - rect.top, rect.height)) {
      if (panWave(-dy / waveAmpPx(rect.height))) e.preventDefault();
    } else if (pManual && pitchAt(e.clientY - rect.top, rect.height) !== null) {
      // At the end of the range the page scrolls on.
      if (panPitch((-dy / pitchPx(rect.height)) * (pHi - pLo))) e.preventDefault();
    }
  },
  { passive: false },
);

function panBy(dt: number) {
  follow = false;
  viewStart += dt;
  clampView();
  if (recording && viewStart + viewSpan >= head() - 1e-4 && dt > 0) follow = true;
}

type Drag =
  | { mode: "pan"; x: number; y: number; start: number; pitch: boolean; wave: boolean; moved: boolean }
  | { mode: "select"; x: number; anchor: number; moved: boolean }
  | { mode: "clip"; x: number; y: number; clip: Clip; grab: number; copy: boolean; moved: boolean };
let drag: Drag | null = null;

wave.addEventListener("pointerdown", (e) => {
  const rect = wave.getBoundingClientRect();
  const px = e.clientX - rect.left, py = e.clientY - rect.top;
  wave.setPointerCapture(e.pointerId);
  if (e.button === 1) {
    e.preventDefault();
    drag = { mode: "pan", x: e.clientX, y: e.clientY, start: viewStart, pitch: pManual && pitchAt(py, rect.height) !== null, wave: waveAt(py, rect.height), moved: false };
    wave.classList.add("dragging");
    return;
  }
  if (e.button !== 0) return;
  const { t, lane } = locate(px, py);
  const hit = !e.shiftKey && tl && !recording ? tl.clipAt(Math.round(t * sr), lane) : null;
  if (hit) {
    drag = { mode: "clip", x: e.clientX, y: e.clientY, clip: hit, grab: t * sr - hit.pos, copy: e.altKey, moved: false };
    selClip = hit;
    renderEditState();
  } else drag = { mode: "select", x: e.clientX, anchor: t, moved: false };
});

wave.addEventListener("pointermove", (e) => {
  const rect = wave.getBoundingClientRect();
  const px = e.clientX - rect.left, py = e.clientY - rect.top;
  hover = { x: px, y: py };
  if (!drag) return;
  if (!drag.moved && Math.abs(e.clientX - drag.x) + (drag.mode === "select" ? 0 : Math.abs(e.clientY - drag.y)) <= 3) return;
  const first = !drag.moved;
  drag.moved = true;
  const { t, lane } = locate(px, py);
  if (drag.mode === "pan") {
    if (drag.wave) {
      panWave((e.clientY - drag.y) / waveAmpPx(rect.height));
      drag.y = e.clientY;
    }
    if (drag.pitch) {
      panPitch(((e.clientY - drag.y) / pitchPx(rect.height)) * (pHi - pLo));
      drag.y = e.clientY;
    }
    if (Math.abs(e.clientX - drag.x) > 3) follow = false;
    viewStart = drag.start + ((drag.x - e.clientX) / rect.width) * viewSpan;
    clampView();
  } else if (drag.mode === "select") {
    const a = Math.max(0, Math.min(drag.anchor, t)), b = Math.min(total(), Math.max(drag.anchor, t));
    selection = b > a ? { a, b } : null;
    renderEditState();
  } else if (tl) {
    if (first) {
      tl.checkpoint();
      if (drag.copy) {
        // Alt-drag leaves the original in place and moves a copy.
        const c = drag.clip;
        drag.clip = tl.addClip(c.take, c.from, c.to, c.pos, c.lane);
        selClip = drag.clip;
      }
      wave.classList.add("dragging");
    }
    let pos = t * sr - drag.grab;
    const gs = gridStep();
    if (gs && !e.shiftKey) pos = Math.round(pos / (gs * sr)) * gs * sr;
    drag.clip.pos = Math.max(0, Math.round(pos));
    // Bottom 15 % of the last lane (or below the wave) means "a new lane under the others".
    const c = drag.clip;
    let others = -1;
    for (const o of tl.clips) if (o !== c) others = Math.max(others, o.lane);
    const laneH = (wave.clientHeight - RULER) / laneCount();
    const last = laneCount() - 1;
    let want = lane;
    if (lane >= last && py > RULER + (last + 0.85) * laneH) want = last + 1;
    c.lane = Math.max(0, Math.min(want, others + 1));
    follow = false;
  }
});

const endDrag = (e: PointerEvent) => {
  const d = drag;
  drag = null;
  wave.classList.remove("dragging");
  if (!d || e.type !== "pointerup") return;
  const rect = wave.getBoundingClientRect();
  const { t } = locate(e.clientX - rect.left, e.clientY - rect.top);
  if (d.mode === "select") {
    if (!d.moved) {
      selection = null;
      selClip = null;
      if (tl?.length) setMarker(t);
    } else if (selection) {
      marker = selection.a;
      pausedAt = null;
    }
  } else if (d.mode === "clip") {
    if (!d.moved) {
      selection = null;
      setMarker(t);
    } else if (tl) compactLanes();
  }
  renderEditState();
};
wave.addEventListener("pointerup", endDrag);
wave.addEventListener("pointercancel", endDrag);
wave.addEventListener("pointerleave", () => (hover = null));
wave.addEventListener("dblclick", () => showAll());
wave.addEventListener("auxclick", (e) => e.preventDefault());

/** Removes empty lanes between used ones. */
function compactLanes() {
  if (!tl) return;
  const used = [...new Set(tl.clips.map((c) => c.lane))].sort((a, b) => a - b);
  const map = new Map(used.map((l, i) => [l, i]));
  for (const c of tl.clips) c.lane = map.get(c.lane)!;
}

function showAll() {
  viewSpan = Math.max(total(), 0.01);
  viewStart = 0;
  follow = recording;
  clampView();
}

function seekOverview(e: PointerEvent) {
  const rect = over.getBoundingClientRect();
  const t = ((e.clientX - rect.left) / rect.width) * total();
  follow = false;
  viewStart = t - viewSpan / 2;
  clampView();
  if (recording && viewStart + viewSpan >= head() - 1e-4) follow = true;
}
over.addEventListener("pointerdown", (e) => {
  over.setPointerCapture(e.pointerId);
  seekOverview(e);
});
over.addEventListener("pointermove", (e) => {
  if (over.hasPointerCapture(e.pointerId)) seekOverview(e);
});

$("wv-start").addEventListener("click", () => (inputOn() ? closeInput() : void openInput()));
$("wv-rec").addEventListener("click", () => setRecording(!recording));
$("wv-stop").addEventListener("click", stopAll);
$("wv-home").addEventListener("click", toStart);
$("wv-end").addEventListener("click", toEnd);
$("wv-clear").addEventListener("click", clearAll);
$("wv-play").addEventListener("click", togglePlay);
$("ed-split").addEventListener("click", splitAtMarker);
$("ed-del").addEventListener("click", deleteClip);
$("ed-undo").addEventListener("click", undo);
$("ed-save-all").addEventListener("click", () => saveWav(false));
$("ed-save-sel").addEventListener("click", () => saveWav(true));
const edFile = $<HTMLInputElement>("ed-file");
$("ed-add").addEventListener("click", () => edFile.click());
edFile.addEventListener("change", async () => {
  for (const f of [...(edFile.files ?? [])]) await importFile(f);
  edFile.value = "";
});

// Files dropped anywhere in the window: on the timeline they land where dropped, elsewhere as from the menu.
const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
const dropHint = $("drop-hint");
window.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  // Without this the browser would leave the page for the file.
  e.preventDefault();
  const ok = !recording && !dlg.open;
  e.dataTransfer!.dropEffect = ok ? "copy" : "none";
  dropHint.hidden = !ok;
});
window.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) dropHint.hidden = true;
});
window.addEventListener("drop", async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dropHint.hidden = true;
  if (recording || dlg.open) {
    if (recording) status("Идёт запись: остановите её, чтобы добавить файл.");
    return;
  }
  const files = [...e.dataTransfer!.files];
  const rect = wave.getBoundingClientRect();
  const onWave =
    visible && tl?.length && e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
  let at = onWave ? locate(e.clientX - rect.left, e.clientY - rect.top) : undefined;
  if (!visible) location.hash = "wave";
  // Several files go one after another.
  for (const f of files) {
    const clip = await importFile(f, at);
    if (clip) at = { t: clipEnd(clip) / sr, lane: clip.lane };
  }
});

const gridSel = $<HTMLSelectElement>("ed-grid");
const bpmIn = $<HTMLInputElement>("ed-bpm");
gridSel.value = settings.grid;
bpmIn.value = String(settings.bpm);
gridSel.addEventListener("change", () => {
  settings.grid = gridSel.value as GridDiv;
  saveSettings();
});
bpmIn.addEventListener("change", () => {
  const v = Number(bpmIn.value);
  setBpm(v >= BPM_MIN && v <= BPM_MAX ? v : settings.bpm);
});
/** The tempo is one for the grid and the metronome. */
function setBpm(v: number) {
  settings.bpm = v;
  bpmIn.value = String(v);
  showMetronomeBpm();
  if (settings.exercise === "pmrhythm") renderRhythmControls();
  saveSettings();
}

const KEYS: Record<string, () => void> = {
  Space: spaceAction,
  Home: toStart,
  End: toEnd,
  KeyR: () => setRecording(!recording),
  KeyM: toggleMetronome,
  KeyS: splitAtMarker,
  Delete: deleteClip,
  Backspace: deleteClip,
  Escape: () => {
    selection = null;
    selClip = null;
    renderEditState();
  },
};
window.addEventListener("keydown", (e) => {
  // In a modal dialog the keys are its own.
  if (!visible || document.querySelector("dialog:modal")) return;
  const t = e.target as HTMLElement;
  if (t.closest("input, select, textarea, [contenteditable]")) return;
  if ((e.metaKey || e.ctrlKey) && e.code === "KeyZ" && !e.shiftKey) {
    e.preventDefault();
    undo();
    return;
  }
  const act = KEYS[e.code];
  if (!act || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  // Space on a focused button would also click it.
  if (t instanceof HTMLButtonElement) t.blur();
  act();
});
$("wv-all").addEventListener("click", showAll);
$("vw-all").addEventListener("click", showAll);
$("vw-live").addEventListener("click", () => {
  follow = true;
  clampView();
});
const zoomBy = (k: number) => {
  const mid = viewStart + viewSpan / 2;
  follow = false;
  viewSpan *= k;
  viewStart = mid - viewSpan / 2;
  clampView();
};
$("vw-zin").addEventListener("click", () => zoomBy(0.5));
$("vw-zout").addEventListener("click", () => zoomBy(2));
$("vw-gain").addEventListener("click", () => {
  gain = 1;
  pManual = false;
  wPan = 0;
  settings.autoGain = false;
  saveSettings();
  renderViewMenu();
});
$("vw-auto").addEventListener("click", () => {
  settings.autoGain = !settings.autoGain;
  if (!settings.autoGain) gain = 1;
  saveSettings();
  renderViewMenu();
});
type View = "wave" | "pitch" | "loud" | "spec";
const VIEW_KEY = { wave: "showWave", pitch: "showPitch", loud: "showLoud", spec: "showSpec" } as const;
function toggleView(v: View) {
  settings[VIEW_KEY[v]] = !settings[VIEW_KEY[v]];
  // Something must stay on screen: turning off the only view switches to another one.
  if (!settings.showWave && !settings.showPitch && !settings.showLoud && !settings.showSpec) settings[v === "wave" ? "showPitch" : "showWave"] = true;
  saveSettings();
  renderViewMenu();
}
for (const el of document.querySelectorAll<HTMLElement>("[data-view]"))
  el.addEventListener("click", () => toggleView(el.dataset.view as View));
function renderViewMenu() {
  for (const el of document.querySelectorAll<HTMLElement>("[data-view]"))
    el.setAttribute("aria-checked", String(settings[VIEW_KEY[el.dataset.view as View]]));
  $("vw-auto").setAttribute("aria-checked", String(settings.autoGain));
}
renderViewMenu();

/** Warns when the input has stayed very quiet for 3 s: a gain knob at zero or the wrong input. */
function renderWeak() {
  const el = $("wv-weak");
  if (!node || performance.now() - inputSince < 3000 || !recentPeaks.length) {
    el.hidden = true;
    return;
  }
  const pk = Math.max(...recentPeaks.map((p) => p[1]));
  el.hidden = pk > -40;
  if (!el.hidden)
    el.textContent = `Сигнал очень слабый: пик ${pk < -100 ? "−∞" : Math.round(pk)} дБ. Поднимите Gain на звуковой карте (вход INST для гитары) или «Усиление входа» здесь; проверьте «Канал».`;
}

const inGain = $<HTMLInputElement>("wv-ingain");
let shownGain = "";
/** Keeps the input-gain slider in step with auto-level. */
function showInGain() {
  const text = `${settings.autoInGain ? "авто " : ""}+${Math.round(settings.inGainDb)} дБ`;
  if (text === shownGain) return;
  shownGain = text;
  $("wv-ingain-v").textContent = text;
  inGain.value = String(Math.round(settings.inGainDb));
  inGain.title = settings.autoInGain ? "Автоусиление только убавляет его, если игра громче целевого пика" : "";
}
showInGain();
inGain.addEventListener("input", () => {
  setInGain(Number(inGain.value));
  saveSettings();
  showInGain();
});
$("wv-ingain-reset").addEventListener("click", () => {
  setInGain(0);
  saveSettings();
  showInGain();
  if (dlg.open) fillSettings();
});

initMetronome({ audio: ensureCtx, bpm: () => settings.bpm, setBpm, running: () => {
  if (play) return { key: play, pos: playPos() ?? 0, playing: true, recording: false };
  return rec && { key: rec, pos: rec.start / sr + (clockNow() - rec.at), playing: false, recording: true };
} });
initTuner({ inputOn: () => !!node, openInput: () => void openInput() });

// ---------- settings dialog ----------

const dlg = $<HTMLDialogElement>("settings");
interface Field {
  id: string;
  get: () => string | boolean;
  set: (v: string | boolean) => void;
  fmt?: (v: string) => string;
}
const FIELDS: Field[] = [
  { id: "st-autoin", get: () => settings.autoInGain, set: (v) => (settings.autoInGain = v as boolean) },
  { id: "st-target", get: () => String(settings.targetDb), set: (v) => (settings.targetDb = Number(v)), fmt: (v) => `${v} дБ` },
  { id: "st-ingain", get: () => String(Math.round(settings.inGainDb)), set: (v) => setInGain(Number(v)), fmt: (v) => `+${v} дБ` },
  { id: "st-gate", get: () => settings.gateOn, set: (v) => (settings.gateOn = v as boolean) },
  { id: "st-gatemargin", get: () => String(settings.gateMarginDb), set: (v) => (settings.gateMarginDb = Number(v)), fmt: (v) => `+${v} дБ` },
  { id: "st-autoheight", get: () => settings.autoGain, set: (v) => ((settings.autoGain = v as boolean), v || (gain = 1)) },
  { id: "st-mon", get: () => settings.monOn, set: (v) => (settings.monOn = v as boolean) },
  { id: "st-bpm", get: () => String(settings.bpm), set: (v) => (settings.bpm = Math.min(300, Math.max(30, Number(v) || 120))) },
  { id: "st-grid", get: () => settings.grid, set: (v) => (settings.grid = v as GridDiv) },
  {
    id: "st-latauto",
    get: () => settings.latAuto,
    set: (v) => {
      // By hand from what it was.
      if (!v) settings.latMs ??= Math.round(browserLatency() * 1000);
      settings.latAuto = v as boolean;
    },
  },
  { id: "st-lat", get: () => String(Math.round(latencyMs())), set: (v) => (settings.latMs = Number(v)), fmt: (v) => `${v} мс` },
  { id: "st-onset", get: () => settings.onsetAt, set: (v) => (settings.onsetAt = v as Settings["onsetAt"]) },
  { id: "st-loudtol", get: () => String(settings.loudTolDb), set: (v) => (settings.loudTolDb = Number(v)), fmt: (v) => fmtTol(Number(v)) },
  { id: "st-attlim", get: () => String(settings.attLimMs), set: (v) => (settings.attLimMs = Number(v)), fmt: (v) => `${v} мс` },
];

// ---------- delay calibration by playing along to clicks ----------

const CAL_CLICKS = 16, CAL_SKIP = 4, CAL_BPM = 90;
/** A calibration under way: its clicks (audio-clock times) and the guitar heard meanwhile. */
let cal: { clicks: number[]; blocks: { t: number; x: Float32Array }[]; timer: number; tick: number; metro: boolean } | null = null;

/**
 * Plays clicks the player plays muted notes along to. Each note's start in the input, on the same clock the
 * recordings are kept by, against its click is the whole delay: headphones, sound card, input and the way the
 * player meets a click with the pick. That is what a recording made to the metronome is shifted by.
 */
async function startCalibration() {
  stopCalibration();
  const res = $("st-cal-res");
  $("st-cal-box").hidden = false;
  if (!inputOn() || !ctx) {
    res.textContent = "Сначала включите аудиовход: калибровка слушает гитару.";
    return;
  }
  const c = ctx;
  if (!native) await c.resume();
  // The metronome would click off the calibration's beat.
  const metro = metronomeOn();
  stopMetronome();
  const step = 60 / CAL_BPM, t0 = clockNow() + 0.5;
  const clicks = Array.from({ length: CAL_CLICKS }, (_, i) => t0 + i * step);
  if (native) native.tones(clicks.map((at, i) => ({ at, freq: i % 4 ? 1175 : 1760, peak: 0.7 })));
  else for (const [i, at] of clicks.entries()) {
    const o = c.createOscillator(), g = c.createGain();
    o.frequency.value = i % 4 ? 1175 : 1760;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(0.7, at + 0.001);
    g.gain.exponentialRampToValueAtTime(0.001, at + 0.05);
    o.connect(g).connect(c.destination);
    o.start(at);
    o.stop(at + 0.06);
  }
  cal = {
    clicks,
    blocks: [],
    metro,
    timer: window.setTimeout(finishCalibration, (clicks.at(-1)! - clockNow() + step) * 1000),
    tick: window.setInterval(() => {
      const k = cal ? cal.clicks.filter((t) => t <= clockNow()).length : 0;
      res.textContent = k <= CAL_SKIP ? `Разгон: щелчок ${k} из ${CAL_SKIP}, играйте вместе с ними…` : `Щелчок ${k} из ${CAL_CLICKS}…`;
    }, 100),
  };
  $("st-cal").textContent = "Заново";
}

function stopCalibration() {
  if (!cal) return;
  clearTimeout(cal.timer);
  clearInterval(cal.tick);
  if (cal.metro) void startMetronome();
  cal = null;
}

/** Where each note starts: the level first reaching half its peak, or before it the pick touching the string. */
function calOffsets(clicks: number[], blocks: { t: number; x: Float32Array }[]) {
  if (!blocks.length) return [];
  const C = Math.max(1, Math.round(sr / 1000));
  // A 1 ms envelope with its time on the audio clock; blocks are assumed back to back.
  const env: number[] = [], envT: number[] = [];
  for (const { t, x } of blocks)
    for (let i = 0; i < x.length; i += C) {
      let m = 0;
      for (let j = i; j < Math.min(x.length, i + C); j++) m = Math.max(m, Math.abs(x[j]));
      env.push(m);
      envT.push(t + i / sr);
    }
  const noise = [...env].sort((a, b) => a - b)[Math.floor(env.length * 0.2)] ?? 0;
  const step = 60 / CAL_BPM;
  const out: number[] = [];
  for (const click of clicks.slice(CAL_SKIP)) {
    let peak = -1, pk = -1;
    for (let k = 0; k < env.length; k++) {
      if (envT[k] < click - 0.3 * step || envT[k] > click + 0.6 * step) continue;
      if (env[k] > peak) (peak = env[k]), (pk = k);
    }
    // A note at least 20 dB over the background.
    if (pk < 0 || peak < 0.003 || peak < noise * 10) continue;
    let k = pk;
    while (k > 0 && env[k - 1] >= peak * 0.5 && envT[k - 1] >= click - 0.3 * step) k--;
    // Back to the pick touching the string: the first rise out of the background before the note sounds.
    const floor = Math.max(noise * 4, peak * 0.03);
    if (settings.onsetAt === "touch") while (k > 0 && env[k - 1] > floor && envT[k - 1] >= click - 0.3 * step) k--;
    out.push(envT[k] - click);
  }
  return out;
}

function finishCalibration() {
  if (!cal) return;
  const offs = calOffsets(cal.clicks, cal.blocks);
  stopCalibration();
  const res = $("st-cal-res");
  if (offs.length < 6) {
    res.textContent = `Услышано нот под щелчки: ${offs.length} из ${CAL_CLICKS - CAL_SKIP}, нужно хотя бы 6. Проверьте, что вход включён и гитара слышна, и нажмите «Заново».`;
    return;
  }
  const d = median(offs)!;
  const spread = median(offs.map((v) => Math.abs(v - d)))!;
  // Below zero: the player meets a click ahead of it, which is counted as their "on the beat".
  const ms = Math.min(400, Math.max(-150, Math.round(d * 1000)));
  settings.latAuto = false;
  settings.latMs = ms;
  saveSettings();
  fillSettings();
  res.textContent =
    (d < 0
      ? `Ноты в среднем на ${Math.round(-d * 1000)} мс раньше щелчка: так вы попадаете в щелчок, это и будет «ровно». Компенсация −${-ms} мс.`
      : `Ноты приходят через ${Math.round(d * 1000)} мс после щелчка — компенсация ${ms} мс.`) +
    ` Нот: ${offs.length}, разброс ±${Math.round(spread * 1000)} мс.` +
    (spread > 0.03 ? " Игра неровная — повторите для точности." : "") +
    " Действует на новые записи.";
}

$("st-cal").addEventListener("click", () => void startCalibration());
dlg.addEventListener("close", () => {
  stopCalibration();
  $("st-cal-box").hidden = true;
  $("st-cal").textContent = "Калибровать игрой на гитаре…";
});

function fillSettings() {
  for (const f of FIELDS) {
    const el = $<HTMLInputElement>(f.id);
    const v = f.get();
    if (el.type === "checkbox") el.checked = v as boolean;
    else el.value = v as string;
    if (f.fmt) $(`${f.id}-v`).textContent = f.fmt(el.value);
  }
  $<HTMLInputElement>("st-lat").disabled = settings.latAuto;
  $("st-latinfo").textContent = !ctx || !stream
    ? "Браузер сообщит задержку после включения входа."
    : `Браузер сообщает ${Math.round(browserLatency() * 1000)} мс.`;
  $<HTMLInputElement>("st-target").disabled = !settings.autoInGain;
  $<HTMLInputElement>("st-gatemargin").disabled = !settings.gateOn;
  inputMsg({ gate: settings.gateOn, gateMarginDb: settings.gateMarginDb });
  showNoise();
}

for (const f of FIELDS) {
  const el = $<HTMLInputElement>(f.id);
  el.addEventListener(el.type === "range" ? "input" : "change", () => {
    f.set(el.type === "checkbox" ? el.checked : el.value);
    saveSettings();
    // Keep the other copies of these controls in step.
    fillSettings();
    showInGain();
    renderViewMenu();
    gridSel.value = settings.grid;
    setBpm(settings.bpm);
    applyExercise();
  });
}
$("st-open").addEventListener("click", () => {
  fillSettings();
  dlg.showModal();
});
$("st-close").addEventListener("click", () => dlg.close());
$("ed-desel").addEventListener("click", KEYS.Escape);
$("wv-live").addEventListener("click", () => {
  follow = true;
  clampView();
});
const chanSel = $<HTMLSelectElement>("wv-chan");
chanSel.value = String(settings.channel);
chanSel.addEventListener("change", () => {
  if (native) {
    settings.audio.channel = chanSel.value === "auto" ? -1 : Number(chanSel.value);
    saveSettings();
    if (inputOn()) void openInput();
    return;
  }
  settings.channel = chanSel.value === "auto" ? "auto" : (Number(chanSel.value) as 0 | 1);
  settings.audio.channel = settings.channel === "auto" ? -1 : settings.channel;
  saveSettings();
  // The native engine opens just the chosen input.
  if (native) {
    if (inputOn()) void openInput();
  } else inputMsg({ mode: settings.channel });
});
$("wv-device").addEventListener("change", (e) => {
  if (native) settings.audio.input = (e.target as HTMLSelectElement).value;
  else settings.deviceId = (e.target as HTMLSelectElement).value;
  saveSettings();
  if (inputOn()) void openInput();
});
renderEditState();

// ---------- monitoring (amp + distortion) ----------

let monitor: Monitor | NativeMonitor | null = null;
let monitorInit: Promise<Monitor | NativeMonitor | null> | null = null;
const moStatus = (text: string, busy = false) => {
  const el = $("mo-status");
  el.textContent = text;
  el.classList.toggle("busy", busy);
};

function ensureMonitor(): Promise<Monitor | NativeMonitor | null> {
  monitorInit ??= (async () => {
    if (!inputOn()) await openInput();
    if (!ctx || !inputOn()) return null;
    try {
      if (native) return (monitor = await NativeMonitor.create(ctx, settings.mon, moStatus));
      const m = await Monitor.create(ctx, settings.mon, moStatus);
      monitor = m;
      node?.connect(m.input);
      routeTap(m.wet);
      return m;
    } catch (e) {
      console.error(e);
      moStatus(`Не удалось запустить усилитель: ${(e as Error).message}`);
      return null;
    }
  })();
  return monitorInit.then((m) => {
    if (!m) monitorInit = null;
    return m;
  });
}

const moAmp = $<HTMLSelectElement>("mo-amp");
moAmp.replaceChildren(
  ...[...AMPS.map((a) => [a.id, a.name]), ["none", "Без усилителя"], ["file", "Свой файл .nam…"]].map(([v, t]) => {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = t;
    return o;
  }),
);
let customFile: File | null = null;

const SLIDERS: { id: string; key: "inDb" | "volDb" | "drive" | "tone" | "levelDb"; fmt: (v: number) => string }[] = [
  { id: "mo-in", key: "inDb", fmt: (v) => `${v > 0 ? "+" : ""}${v} дБ` },
  { id: "mo-vol", key: "volDb", fmt: (v) => `${v} дБ` },
  { id: "mo-drive", key: "drive", fmt: (v) => `${Math.round(v * 100)}%` },
  { id: "mo-tone", key: "tone", fmt: (v) => `${Math.round(v * 100)}%` },
  { id: "mo-level", key: "levelDb", fmt: (v) => `${v > 0 ? "+" : ""}${v} дБ` },
];

function renderMonitorControls() {
  const m = settings.mon;
  moAmp.value = m.amp === "file" && !customFile ? MONITOR_DEFAULTS.amp : m.amp;
  $<HTMLInputElement>("mo-cab").checked = m.cab;
  $<HTMLInputElement>("mo-dist").checked = m.dist;
  $<HTMLSelectElement>("mo-type").value = m.distType;
  for (const sl of SLIDERS) {
    $<HTMLInputElement>(sl.id).value = String(m[sl.key]);
    $(`${sl.id}-v`).textContent = sl.fmt(m[sl.key]);
  }
  for (const id of ["mo-type", "mo-drive", "mo-tone", "mo-level"]) $<HTMLInputElement>(id).disabled = !m.dist;
}

function monitorChanged() {
  saveSettings();
  renderMonitorControls();
  monitor?.apply();
}

/** Brings up the amp chain and turns it on, if the switch is still on by then. */
async function startMonitor() {
  const box = $<HTMLInputElement>("mo-on");
  box.disabled = true;
  const m = await ensureMonitor();
  box.disabled = false;
  // Recording waits for the effect chain; if it failed, it records the plain input.
  if (inputOn()) $<HTMLButtonElement>("wv-rec").disabled = false;
  if (!m) {
    box.checked = false;
    return;
  }
  // Through the computer's speakers the guitar's sound would reach its microphone and howl: not by itself.
  if (box.checked && nativeSpeakers && !speakersOk) {
    box.checked = false;
    m.setEnabled(false);
    moStatus("Звук гитары в динамики компьютера не включён: микрофон услышит их, и начнётся завывание. Подключите наушники или включите «Звук в наушники» вручную.");
    return;
  }
  m.setEnabled(box.checked);
  $("mo-lat").textContent = box.checked ? `задержка ≈ ${m.latencyMs()} мс` : "";
}

$<HTMLInputElement>("mo-on").addEventListener("change", (e) => {
  const box = e.target as HTMLInputElement;
  settings.monOn = box.checked;
  // Switched on by hand: the person knows what is playing where.
  if (box.checked) speakersOk = true;
  saveSettings();
  if (!box.checked) {
    monitor?.setEnabled(false);
    $("mo-lat").textContent = "";
    return;
  }
  void startMonitor();
});

moAmp.addEventListener("change", async () => {
  const v = moAmp.value;
  if (v === "file") {
    $<HTMLInputElement>("mo-file").click();
    return;
  }
  settings.mon.amp = v;
  const preset = AMPS.find((a) => a.id === v);
  if (preset) settings.mon.cab = !preset.hasCab;
  monitorChanged();
  await monitor?.loadAmp(v);
});

const moFile = $<HTMLInputElement>("mo-file");
moFile.addEventListener("change", async () => {
  const f = moFile.files?.[0];
  moFile.value = "";
  if (!f) return renderMonitorControls();
  customFile = f;
  settings.mon.amp = "file";
  settings.mon.cab = true;
  monitorChanged();
  const m = monitor ?? (await ensureMonitor());
  await m?.loadAmp("file", f);
});
moFile.addEventListener("cancel", () => renderMonitorControls());

$<HTMLSelectElement>("mo-out").addEventListener("change", (e) => {
  if (native) settings.audio.output = (e.target as HTMLSelectElement).value;
  else settings.outId = (e.target as HTMLSelectElement).value;
  saveSettings();
  // The native engine opens input and output together.
  if (native) {
    if (inputOn()) void openInput();
    return;
  }
  void applySink();
});
$<HTMLInputElement>("mo-cab").addEventListener("change", (e) => {
  settings.mon.cab = (e.target as HTMLInputElement).checked;
  monitorChanged();
});
$<HTMLInputElement>("mo-dist").addEventListener("change", (e) => {
  settings.mon.dist = (e.target as HTMLInputElement).checked;
  monitorChanged();
});
$<HTMLSelectElement>("mo-type").addEventListener("change", (e) => {
  settings.mon.distType = (e.target as HTMLSelectElement).value as DistType;
  monitorChanged();
});
for (const sl of SLIDERS)
  $<HTMLInputElement>(sl.id).addEventListener("input", (e) => {
    settings.mon[sl.key] = Number((e.target as HTMLInputElement).value);
    monitorChanged();
  });

// Browsers restore checkbox state on reload; the saved setting wins. Sound starts once the input is on.
$<HTMLInputElement>("mo-on").checked = settings.monOn;
renderMonitorControls();

// ---------- palm mute exercise ----------

let pmKey = "";
/** The take the exercise panel reports on: the one being recorded, the selected one, or the latest. */
const focusTake = (): Take | null => rec?.take ?? selClip?.take ?? tl?.takes.at(-1) ?? null;
const pmLimits = () => settings.pmLimsMs.map((v) => v / 1000);
const attLimit = () => settings.attLimMs / 1000;
/** A palm-muted note may sit this far from the open string and still count as the same note. */
const PITCH_TOL = 10;
/** Farther than this from the nearest note of A4 = 440 Hz tuning, the note is out of tune. */
const TUNE_TOL = 10;

const fmtSec = (t: number) => (t < 1 ? `${Math.round(t * 1000)} мс` : `${t.toFixed(2).replace(".", ",")} с`);
const fmtT20 = (n: PmNote) => (n.t20 === null ? "…" : `${n.t20Measured ? "" : "≈"}${fmtSec(n.t20)}`);
const fmtAtt = (a: number | null) => (a === null ? "—" : `${(a * 1000).toFixed(a < 0.01 ? 1 : 0).replace(".", ",")} мс`);
const fmtCents = (c: number) => {
  const r = Math.round(c);
  return `${r >= 0 ? "+" : "−"}${Math.abs(r)} ц`;
};
/** Nearest note and its deviation from equal temperament (A4 = 440 Hz), or "?" without a clear pitch. */
const fmtNote = (n: PmNote) => {
  if (n.f0 === null) return n.pitchClarity === null ? "…" : "?";
  const { name, cents } = noteOf(n.f0);
  return `${name} ${fmtCents(cents)}`;
};
const median = (a: number[]) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Both palm-mute exercises; "pmopen" also checks the muted note keeps the open string's pitch. */
const pmEx = () => settings.exercise === "pm" || settings.exercise === "pmopen" || settings.exercise === "pmrhythm";
const pitchEx = () => settings.exercise === "pmopen";
/** Palm mute to the metronome, in one of PATTERNS. */
const rhythmEx = () => settings.exercise === "pmrhythm";
const pattern = () => PATTERNS[settings.rhPattern] ?? PATTERNS[0];
/** An eighth at the current tempo, s. */
const eighth = () => 30 / settings.bpm;
/** Notes the rhythm exercise expects: open strings of standard tuning. */
const RH_NOTES = [["E2", "6-я"], ["A2", "5-я"], ["D3", "4-я"], ["G3", "3-я"], ["B3", "2-я"], ["E4", "1-я"]] as const;
const pitchChecks = (notes: PmNote[]) => (pitchEx() ? checkPitches(notes, pmLimits()) : new Map<PmNote, PitchCheck>());

type PmState = "wait" | "pm" | "open" | "nopitch" | "offpitch";
interface PmVerdict {
  state: PmState;
  pitch: PitchCheck | null;
  /** Problems with the pick attack, independent of the mute. */
  slowAttack: boolean;
  double: boolean;
  /** Cents off the nearest note of standard tuning, when beyond TUNE_TOL. */
  detune: number | null;
  /** dB off the neighbours on the same string, when beyond the tolerance. */
  uneven: number | null;
  /** A sound the same notes elsewhere do not have. */
  extra: Extra | null;
  /** Off the rhythm: early, late, or a note where the pattern has none. */
  rhythm: RhythmHit | null;
  /** The note played instead of the one asked for. */
  wrongNote: string | null;
}

const rhythmOf = new WeakMap<PmNote, RhythmHit>();
/** Eighths of the pattern no note was played on, timeline s. */
let rhMissed: number[] = [];
let rhKey = "";
/** Judges the rhythm of all notes on the timeline, one performance across the clips, when something changed. */
function findRhythm() {
  if (!tl) return;
  const step = eighth();
  const clips = tl.clips.map((c) => {
    const ns = c.take.pm.notes;
    return `${c.take.id}:${c.pos}:${c.from}:${c.to}:${ns.length}:${ns.at(-1)?.soundAt}:${ns.at(-1)?.strikeAt}`;
  });
  const key = `${clips}|${settings.onsetAt}|${step}|${pattern()}|${settings.rhTolMs}|${recording ? Math.floor(head() / step) : ""}`;
  if (key === rhKey) return;
  rhKey = key;
  const starts: { t: number; n: PmNote }[] = [];
  for (const c of tl.clips)
    for (const n of c.take.pm.notes)
      // The pick touching the string, if that is the start chosen and it is measured yet; else the sound.
      if (n.start >= c.from && n.start < c.to)
        starts.push({ t: (c.pos + ((settings.onsetAt === "touch" ? n.strikeAt : null) ?? n.soundAt ?? n.start) - c.from) / sr, n });
  starts.sort((a, b) => a.t - b.t);
  // While recording, an eighth is missed once it has passed; afterwards, none after the last note.
  const until = recording ? head() : (starts.at(-1)?.t ?? 0) + step / 2;
  const { hits, missed } = judgeRhythm(starts.map((s) => s.t), step, pattern(), settings.rhTolMs / 1000, until);
  starts.forEach((s, i) => rhythmOf.set(s.n, hits[i]));
  rhMissed = missed.map((k) => k * step);
  for (const t of tl.takes) t.pm.version++;
}
/** The note against its eighth, for the list: on time in plain text, off it in red. */
const rhythmSpan = (r: RhythmHit) =>
  r.kind === "extra"
    ? `<span class="pm-bad">лишняя нота, «${slotName(r.slot)}»</span>`
    : `<span${r.kind === "ok" ? "" : ` class="pm-bad"`}>«${slotName(r.slot)}» ${fmtMs(r.offset)}${r.kind === "ok" ? " — в ритм" : r.kind === "early" ? " — рано" : " — поздно"}</span>`;
const fmtMs = (v: number) => {
  const ms = Math.round(Math.abs(v) * 1000);
  return `${ms === 0 ? "±" : v < 0 ? "−" : "+"}${ms} мс`;
};
const rhythmShort = (r: RhythmHit) => (r.kind === "extra" ? "лишняя" : r.kind === "early" ? `рано ${fmtMs(r.offset)}` : `поздно ${fmtMs(r.offset)}`);

const extraOf = new WeakMap<PmNote, Extra>();
const extraKeys = new WeakMap<Take, string>();
/** Looks for extra sounds in the take's muted notes when it has new ones. */
function findExtras(take: Take) {
  const notes = take.pm.notes;
  const key = `${notes.length}:${notes.at(-1)?.done}:${Math.floor(take.pm.frames / 100)}:${take === rec?.take}:${settings.pmLimsMs}`;
  if (extraKeys.get(take) === key) return;
  extraKeys.set(take, key);
  const found = findExtra(take.pm, (n) => isPalmMuted(n, pmLimits()) === true);
  for (const n of notes) {
    const e = found.get(n);
    if (e) extraOf.set(n, e);
    else extraOf.delete(n);
  }
  take.pm.version++;
}

const checked = (c: Check) => !settings.checksOff.includes(c);
/** Legato issues not judged; replaced, never changed, so the analyzers notice. */
let lgOff: ReadonlySet<IssueKind> = new Set(LG_CHECKS.filter((c) => !checked(c)).flatMap((c) => LG_ISSUES[c] ?? []));

/** Loudness of the notes by their start, s. */
type LoudAt = Map<number, LoudNote>;
const loudAtOf = (notes: LoudNote[]): LoudAt => new Map(notes.map((l) => [l.start, l]));
/**
 * dB a note is off, when it is uneven: off its neighbours by more than the tolerance, or off the whole take by
 * more than twice it (a slow fade or swell, where each note is close to the next, is uneven too).
 */
const unevenBy = (l: LoudNote | undefined) => (checked("loud") ? unevenOf(l) : null);
function unevenOf(l: LoudNote | undefined) {
  if (!l || !l.comparable) return null;
  if (l.diff !== null && Math.abs(l.diff) > settings.loudTolDb) return l.diff;
  if (l.offTake !== null && Math.abs(l.offTake) > 2 * settings.loudTolDb) return l.offTake;
  return null;
}
function fmtTol(v: number) {
  return `±${String(v).replace(".", ",")} дБ`;
}

function judgePm(n: PmNote, checks: Map<PmNote, PitchCheck>, loudAt: LoudAt): PmVerdict {
  const muted = isPalmMuted(n, pmLimits());
  const pitch = checks.get(n) ?? null;
  const slowAttack = checked("attack") && n.attack !== null && n.attack > attLimit();
  const double = checked("double") && n.doubleGap !== null;
  const cents = n.f0 === null ? null : noteOf(n.f0).cents;
  const detune = checked("tune") && cents !== null && Math.abs(cents) > TUNE_TOL ? cents : null;
  const uneven = unevenBy(loudAt.get(n.start / sr));
  const extra = (checked("extra") && extraOf.get(n)) || null;
  const rh = rhythmEx() && checked("rhythm") ? rhythmOf.get(n) : undefined;
  const rhythm = rh && rh.kind !== "ok" ? rh : null;
  const played = n.f0 === null ? null : noteOf(n.f0).name;
  const wrongNote = rhythmEx() && checked("note") && settings.rhNote && played && played !== settings.rhNote ? played : null;
  const v = (state: PmState): PmVerdict => ({ state, pitch, slowAttack, double, detune, uneven, extra, rhythm, wrongNote });
  if (muted === null) return v("wait");
  if (!muted && checked("mute")) return v("open");
  // The pitch is measured 15–60 ms after the attack; until then the note is still pending.
  if (!pitchEx() || !checked("pitch")) return v("pm");
  if (n.bright === null && n.pitchClarity === null) return v("wait");
  if (!pitch) return v("nopitch");
  return v(Math.abs(pitch.cents) <= PITCH_TOL ? "pm" : "offpitch");
}

const attackIssues = (n: PmNote, v: PmVerdict) => {
  const out: string[] = [];
  if (v.rhythm)
    out.push(
      v.rhythm.kind === "extra"
        ? `Лишняя нота на «${slotName(v.rhythm.slot)}»: по рисунку здесь пауза или звучит предыдущая нота.`
        : `Нота на «${slotName(v.rhythm.slot)}» ${v.rhythm.kind === "early" ? "раньше" : "позже"} метронома на ${Math.round(Math.abs(v.rhythm.offset) * 1000)} мс (допуск ${settings.rhTolMs} мс): ${v.rhythm.kind === "early" ? "не спешите, ждите щелчка" : "не опаздывайте, бейте вместе со щелчком"}.`,
    );
  if (v.wrongNote) out.push(`Сыграна ${v.wrongNote}, а нужна ${settings.rhNote}: бейте по ${RH_NOTES.find(([k]) => k === settings.rhNote)?.[1]} струне.`);
  if (v.double) out.push(`Двойная атака: медиатор ударил по струне дважды с разницей ${Math.round(n.doubleGap! * 1000)} мс. Бейте одним уверенным движением, не цепляйте струну.`);
  if (v.slowAttack) out.push(`Атака ${fmtAtt(n.attack)} — дольше ${settings.attLimMs} мс: медиатор задерживается на струне. Меньше погружайте медиатор и не дожимайте струну перед ударом.`);
  if (v.uneven !== null)
    out.push(`Нота ${v.uneven > 0 ? "громче" : "тише"} соседних или средней громкости дубля на ${fmtLevel(Math.abs(v.uneven))} дБ: держите одну силу удара и одинаковый нажим ладони.`);
  if (v.extra)
    out.push(`Лишний звук через ${Math.round(v.extra.at * 1000)} мс после удара, ${Math.round(v.extra.length * 1000)} мс, на ${Math.round(v.extra.db)} дБ громче, чем у таких же нот: глушите соседние струны, не задевайте их и не отрывайте ладонь.`);
  if (v.detune !== null)
    out.push(`Нота ${fmtNote(n)} — дальше ${TUNE_TOL} центов от строя: подстройте струну, а если открытая струна строит — не давите на неё ладонью.`);
  return out;
};
const cleanAttack = (v: PmVerdict) => !v.double && !v.slowAttack;
/** No problem of any kind besides the mute itself. */
const clean = (v: PmVerdict) => cleanAttack(v) && v.detune === null && v.uneven === null && v.extra === null && !v.rhythm && !v.wrongNote;

const STATE_TITLE: Record<PmState, string> = {
  wait: "Измеряю…",
  pm: "Palm mute, нота та же",
  open: "Открытая нота — нет приглушения",
  nopitch: "Palm mute без высоты",
  offpitch: "Palm mute, но нота другая",
};
/** Names that say nothing of the mute, for when it is not judged. */
const NEUTRAL: Record<PmState, string> = { wait: "Измеряю…", pm: "Нота", open: "Нота", nopitch: "Нота без высоты", offpitch: "Другая нота" };
const STATE_SHORT: Record<PmState, string> = { wait: "…", pm: "PM", open: "откр.", nopitch: "PM без высоты", offpitch: "PM, другая нота" };
const STATE_HINT: Partial<Record<PmState, string>> = {
  nopitch: "Слышен только стук: ладонь слишком далеко от подставки или давит слишком сильно. Сдвиньте её к подставке.",
  offpitch: "Высота сбилась: ладонь давит на струну и меняет её натяжение или касается не там. Ослабьте нажим, держите ребро ладони у самой подставки.",
  open: "Нота звенит: ладонь не касается струн. Положите ребро ладони на струны у подставки.",
};
const stateClass = (s: PmState) => (s === "pm" ? "pm" : s === "open" ? "open" : s === "wait" ? "" : "warn");

function drawPmMarks(
  g: CanvasRenderingContext2D,
  W: number,
  y0: number,
  h: number,
  dpr: number,
  xOf: (t: number) => number,
  clip: Clip,
  checks: Map<PmNote, PitchCheck>,
  loudAt: LoudAt,
) {
  const top = y0 + (h > 46 * dpr ? 16 * dpr : 2 * dpr);
  const bottom = y0 + h - 2 * dpr;
  g.font = `600 ${11 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
  g.textBaseline = "top";
  g.save();
  g.beginPath();
  g.rect(Math.max(0, xOf(clip.pos / sr)), y0, Math.min(W, xOf(clipEnd(clip) / sr)) - Math.max(0, xOf(clip.pos / sr)), h);
  g.clip();
  for (const n of clip.take.pm.notes) {
    if (n.start < clip.from || n.start >= clip.to) continue;
    const t = (clip.pos + n.start - clip.from) / sr;
    if (t > viewStart + viewSpan) break;
    const x = xOf(t);
    const v = judgePm(n, checks, loudAt);
    const c =
      v.state === "wait" ? col.text : v.state === "open" ? col.clip : v.state === "pm" && clean(v) ? col.play : col.warn;
    const x20 = n.t20 === null ? null : xOf(t + n.t20);
    if (x20 !== null && x20 < 0) continue;
    if (n.touchAt !== null && n.soundAt !== null && n.soundAt > n.touchAt) {
      // Attack: from the pick touching the string (dashed line) to the note sounding.
      const xa = xOf((clip.pos + n.touchAt - clip.from) / sr), xs = xOf((clip.pos + n.soundAt - clip.from) / sr);
      const ac = v.slowAttack ? col.warn : c;
      g.fillStyle = ac;
      g.globalAlpha = 0.16;
      g.fillRect(xa, top, Math.max(dpr, xs - xa), bottom - top);
      g.globalAlpha = 0.9;
      g.strokeStyle = ac;
      g.lineWidth = dpr;
      g.setLineDash([3 * dpr, 3 * dpr]);
      g.beginPath();
      g.moveTo(Math.round(xa) + 0.5 * dpr, top);
      g.lineTo(Math.round(xa) + 0.5 * dpr, bottom);
      g.stroke();
      g.setLineDash([]);
      g.fillRect(Math.round(xs), bottom - 12 * dpr, dpr, 12 * dpr);
      g.globalAlpha = 1;
      const al = `${Math.round(n.attack! * 1000)} мс`;
      const aw = g.measureText(al).width;
      if (xs - xa > aw + 8 * dpr) {
        g.fillStyle = ac;
        g.fillText(al, (xa + xs - aw) / 2, bottom - 14 * dpr);
      }
    }
    g.fillStyle = c;
    g.fillRect(Math.round(x), top, 2 * dpr, bottom - top);
    if (x20 !== null) {
      // Bracket from the attack to the −20 dB point.
      const y = top + 20 * dpr;
      g.globalAlpha = 0.35;
      g.fillRect(x, y, Math.max(dpr, x20 - x), 3 * dpr);
      g.globalAlpha = 1;
      g.fillRect(Math.round(x20), y - 4 * dpr, dpr, 11 * dpr);
    }
    let label = `${checked("mute") ? STATE_SHORT[v.state] : (v.state === "pm" ? "" : NEUTRAL[v.state].toLowerCase())} ${fmtNote(n)}${v.detune !== null && v.state !== "wait" ? "!" : ""} ${fmtT20(n)}`;
    if (v.pitch && v.state !== "wait") label += ` стр.${fmtCents(v.pitch.cents)}`;
    if (v.extra) {
      // Where the extra sound is.
      const xe = xOf(t + v.extra.at);
      g.fillStyle = col.clip;
      g.globalAlpha = 0.28;
      g.fillRect(xe, top, Math.max(2 * dpr, xOf(t + v.extra.at + v.extra.length) - xe), bottom - top);
      g.globalAlpha = 1;
      label += " лишний звук";
    }
    const rh = rhythmEx() && checked("rhythm") ? rhythmOf.get(n) : undefined;
    // In the rhythm exercise the timing comes first: the rest of a label is cut off between close notes.
    if (rh) label = `${rh.kind === "extra" ? "лишняя" : fmtMs(rh.offset)} ${label}`;
    if (v.wrongNote) label += ` ≠${settings.rhNote}`;
    if (v.double) label += " ×2";
    if (v.uneven !== null) label += ` ${fmtDiff(v.uneven)} дБ`;
    if (n.attack !== null) label += ` ат.${Math.round(n.attack * 1000)}${v.slowAttack ? "!" : ""}`;
    const tw = g.measureText(label).width;
    if (x + 4 * dpr + tw > 0 && x < W) {
      g.fillStyle = col.stage;
      g.fillRect(x + 3 * dpr, top + 2 * dpr, tw + 6 * dpr, 15 * dpr);
      g.fillStyle = c;
      g.fillText(label, x + 6 * dpr, top + 4 * dpr);
    }
  }
  g.restore();
  g.textBaseline = "middle";
}

/** Where the pattern wants notes (ticks under the ruler, with the count) and the ones missed. */
function drawRhythm(g: CanvasRenderingContext2D, W: number, top: number, H: number, dpr: number, xOf: (t: number) => number) {
  const step = eighth();
  const px = (step / viewSpan) * W;
  if (px < 4 * dpr) return;
  const p = pattern();
  g.font = `600 ${10 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
  g.textBaseline = "top";
  for (let k = Math.ceil(viewStart / step); k * step <= viewStart + viewSpan; k++) {
    const x = Math.round(xOf(k * step));
    const c = p[((k % 4) + 4) % 4];
    g.fillStyle = c === "x" ? col.play : col.axis;
    if (c === "x") {
      g.beginPath();
      g.moveTo(x - 4 * dpr, top);
      g.lineTo(x + 4 * dpr, top);
      g.lineTo(x, top + 7 * dpr);
      g.fill();
    } else if (c === "-") g.fillRect(x - 4 * dpr, top + 1 * dpr, 8 * dpr, 2 * dpr);
    if (px > 26 * dpr) g.fillText(slotName(k).replace(" ", ""), x + 6 * dpr, top + 1 * dpr);
  }
  if (!checked("rhythm")) return;
  g.strokeStyle = col.clip;
  g.fillStyle = col.clip;
  g.lineWidth = 2 * dpr;
  g.setLineDash([4 * dpr, 4 * dpr]);
  for (const t of rhMissed) {
    const x = Math.round(xOf(t));
    if (x < -40 * dpr || x > W) continue;
    g.beginPath();
    g.moveTo(x, top + 8 * dpr);
    g.lineTo(x, H);
    g.stroke();
    g.fillText("пропуск", x + 4 * dpr, top + 12 * dpr);
  }
  g.setLineDash([]);
  g.textBaseline = "middle";
}

function renderPm() {
  const take = focusTake();
  pmKey = take ? `${take.id}:${take.pm.version}` : "";
  const notes = take?.pm.notes ?? [];
  const checks = pitchChecks(notes);
  const louds = take ? loudNotes(take) : [];
  const loudAt = loudAtOf(louds);
  renderLoudTile("pm", louds);
  const compared = louds.filter((l) => l.comparable);
  $("pm-even").textContent = compared.length
    ? `${Math.round((compared.filter((l) => unevenBy(l) === null).length / compared.length) * 100)}%`
    : "—";
  $("pm-even-tol").textContent = `${fmtTol(settings.loudTolDb)} от соседних, ${fmtTol(2 * settings.loudTolDb)} от медианы`;
  const last = notes.at(-1);
  const box = $("pm-verdict");
  const v = last ? judgePm(last, checks, loudAt) : null;
  const allGood = !!v && v.state === "pm" && clean(v);
  box.dataset.state = !v || v.state === "wait" ? "none" : allGood ? "pm" : v.state === "open" ? "open" : "warn";
  $("pm-badge").textContent = !v ? "—" : v.state === "wait" ? "…" : allGood ? (checked("mute") ? "PM" : "✓") : v.state === "open" ? "✕" : "!";
  let title = !v
    ? rhythmEx()
      ? recording ? "Играйте рисунок под щелчки" : "Нажмите ● и играйте рисунок под метроном"
      : recording ? "Сыграйте ноту" : `Нажмите ● и сыграйте ${pitchEx() ? "открытую струну" : "ноту"}`
    : checked("mute")
      ? v.state === "pm" && (!pitchEx() || !checked("pitch")) ? "Palm mute" : STATE_TITLE[v.state]
      : NEUTRAL[v.state];
  if (v && v.state !== "wait") {
    const extra = [v.rhythm ? rhythmShort(v.rhythm) : "", v.wrongNote ? `не та нота` : "", v.double ? "двойная атака" : "", v.slowAttack ? "долгая атака" : "", v.detune !== null ? "нота не строит" : "", v.uneven !== null ? (v.uneven > 0 ? "громче соседних" : "тише соседних") : "", v.extra ? "лишний звук" : ""].filter(Boolean);
    if (extra.length) title += ` · ${extra.join(", ")}`;
  }
  $("pm-v-title").textContent = title;
  const parts: string[] = [];
  if (last && v) {
    parts.push(`нота ${fmtNote(last)}`);
    if (v.pitch) parts.push(`от струны ${v.pitch.name} ${fmtCents(v.pitch.cents)}${v.pitch.measuredRef ? "" : " (от строя)"}`);
    parts.push(`затухание ${fmtT20(last)}${checked("mute") ? ` (граница ${fmtSec(pmLimitFor(last, pmLimits()))})` : ""}`);
    const l = louds.at(-1);
    if (l && l.start === last.start / sr) parts.push(`громкость ${fmtLoud(l)}`);
    if (last.rate !== null) parts.push(`${Math.round(last.rate)} дБ/с`);
    const rh = rhythmEx() && checked("rhythm") ? rhythmOf.get(last) : undefined;
    if (rh) parts.push(rh.kind === "extra" ? "лишняя нота" : `от щелчка ${fmtMs(rh.offset)}`);
    parts.push(`атака ${fmtAtt(last.attack)}`);
    if (last.bright !== null) parts.push(`глухость ${Math.round((1 - last.bright) * 100)}%`);
  }
  $("pm-v-sub").textContent = parts.join(" · ");
  $("pm-v-hint").textContent = v && last ? [STATE_HINT[v.state] ?? "", ...attackIssues(last, v)].filter(Boolean).join(" ") : "";

  const judged = notes.map((n) => [n, judgePm(n, checks, loudAt)] as const);
  const rated = judged.filter(([, j]) => j.state !== "wait");
  const muted = rated.filter(([, j]) => j.state !== "open");
  const good = rated.filter(([, j]) => j.state === "pm");
  $("pm-count").textContent = String(notes.length);
  $("pm-share").textContent = rated.length ? `${Math.round((muted.length / rated.length) * 100)}%` : "—";
  $("pm-pitch").textContent = muted.length ? `${Math.round((good.length / muted.length) * 100)}%` : "—";
  const mp = median(muted.map(([n]) => n.t20!));
  const mo = median(rated.filter(([, j]) => j.state === "open").map(([n]) => n.t20!));
  $("pm-t-pm").textContent = mp === null ? "—" : fmtSec(mp);
  $("pm-t-open").textContent = mo === null ? "—" : fmtSec(mo);
  $("pm-att").textContent = fmtAtt(median(notes.flatMap((n) => (n.attack === null ? [] : [n.attack]))));
  const attRated = rated.filter(([n]) => n.attack !== null || n.doubleChecked);
  $("pm-att-ok").textContent = attRated.length
    ? `${Math.round((attRated.filter(([, j]) => cleanAttack(j)).length / attRated.length) * 100)}%`
    : "—";
  $("pm-extras").textContent = String(rated.filter(([, j]) => j.extra).length);
  if (rhythmEx()) {
    const rh = notes.flatMap((n) => rhythmOf.get(n) ?? []);
    const onSlot = rh.filter((r) => r.kind !== "extra");
    $("rh-ok").textContent = rh.length ? `${Math.round((rh.filter((r) => r.kind === "ok").length / rh.length) * 100)}%` : "—";
    $("rh-ok-tol").textContent = `±${settings.rhTolMs} мс от щелчка`;
    const sh = median(onSlot.map((r) => r.offset));
    $("rh-shift").textContent = sh === null ? "—" : fmtMs(sh);
    $("rh-missed").textContent = String(rhMissed.length);
    $("rh-extra").textContent = String(rh.length - onSlot.length);
    const pitched = notes.filter((n) => n.f0 !== null);
    $("rh-note-ok").textContent = pitched.length && settings.rhNote
      ? `${Math.round((pitched.filter((n) => noteOf(n.f0!).name === settings.rhNote).length / pitched.length) * 100)}%`
      : "—";
  }
  $("pm-doubles").textContent = String(rated.filter(([, j]) => j.double).length);

  const list = $("pm-list");
  list.replaceChildren(
    ...judged
      .slice(-60)
      .reverse()
      .map(([n, j]) => {
        const b = document.createElement("button");
        b.className = `pm-note ${j.state === "pm" && !clean(j) ? "warn" : stateClass(j.state)}`;
        // Where this note sits on the timeline: the first clip of the take that contains it.
        const clip = tl?.clips.find((c) => c.take === take && n.start >= c.from && n.start < c.to);
        const t = clip ? (clip.pos + n.start - clip.from) / sr : n.start / sr;
        const m = Math.floor(t / 60);
        const pitch =
          fmtNote(n) + (pitchEx() && j.pitch ? ` (от ${j.pitch.name.split(" ")[0]}${j.pitch.fret ? ` + ${j.pitch.fret} лад` : ""} ${fmtCents(j.pitch.cents)})` : "") + " · ";
        b.innerHTML =
          `<b>${!checked("mute") && j.state !== "wait" ? NEUTRAL[j.state] : j.state === "wait" ? "…" : STATE_SHORT[j.state] === "PM" ? "Palm mute" : STATE_SHORT[j.state] === "откр." ? "Открытая" : STATE_SHORT[j.state]}</b>` +
          `<span>${m}:${(t - m * 60).toFixed(2).padStart(5, "0")} · ${fmtT20(n)}</span>` +
          `<span>${pitch}атака ${fmtAtt(n.attack)}${j.slowAttack ? " !" : ""}</span>` +
          (j.uneven !== null ? `<span class="pm-bad">${j.uneven > 0 ? "громче" : "тише"} соседних</span>` : "") +
          (loudAt.has(n.start / sr) ? `<span>громкость ${fmtLoud(loudAt.get(n.start / sr)!)}</span>` : "") +
          (j.extra ? `<span class="pm-bad">лишний звук, +${Math.round(j.extra.at * 1000)} мс</span>` : "") +
          (rhythmEx() && checked("rhythm") && rhythmOf.has(n) ? rhythmSpan(rhythmOf.get(n)!) : "") +
          (j.wrongNote ? `<span class="pm-bad">${j.wrongNote} вместо ${settings.rhNote}</span>` : "") +
          (j.double ? `<span class="pm-bad">двойная атака, ${Math.round(n.doubleGap! * 1000)} мс</span>` : "") +
          (j.detune !== null && j.state !== "wait" ? `<span class="pm-bad">не строит, ${fmtCents(j.detune)}</span>` : "");
        b.disabled = !clip;
        b.addEventListener("click", () => {
          follow = false;
          viewSpan = Math.max(Math.min(viewSpan, 2), (n.t20 ?? 0.5) * 3);
          viewStart = t - viewSpan * 0.2;
          clampView();
          setMarker(t);
        });
        return b;
      }),
  );
}

function applyExercise() {
  const isPm = pmEx();
  // What is not judged is not counted either; the plain measurements stay.
  const tile = (id: string, on: boolean) => ($(id).parentElement!.hidden = !on);
  tile("pm-pitch", pitchEx() && checked("pitch"));
  tile("pm-share", checked("mute"));
  tile("pm-t-open", checked("mute"));
  tile("pm-att-ok", checked("attack") || checked("double"));
  tile("pm-doubles", checked("double"));
  tile("pm-even", checked("loud"));
  tile("pm-extras", checked("extra"));
  tile("rh-ok", rhythmEx() && checked("rhythm"));
  tile("rh-shift", rhythmEx() && checked("rhythm"));
  tile("rh-missed", rhythmEx() && checked("rhythm"));
  tile("rh-extra", rhythmEx() && checked("rhythm"));
  tile("rh-note-ok", rhythmEx() && checked("note") && !!settings.rhNote);
  $("rh-controls").hidden = !rhythmEx();
  renderRhythmControls();
  rhKey = "";
  for (const el of document.querySelectorAll<HTMLElement>("[data-check]")) {
    const c = el.dataset.check as Check;
    el.querySelector("input")!.checked = checked(c);
    el.hidden = (c === "pitch" && !pitchEx()) || ((c === "rhythm" || c === "note") && !rhythmEx());
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-for-check]")) el.hidden = !checked(el.dataset.forCheck as Check);
  $("pm-t-name").textContent = checked("mute") ? "Затухание PM" : "Затухание";
  $("pm-title").textContent = rhythmEx() ? "Упражнение: ритм palm mute" : pitchEx() ? "Упражнение: palm mute открытых струн" : "Упражнение: palm mute";
  $("pm-sub").textContent = rhythmEx()
    ? "ритмический рисунок под метроном, каждая нота — palm mute"
    : pitchEx()
      ? "открытые струны с ребром ладони у подставки: нота глухая, но той же высоты, что и без приглушения"
      : "ребро ладони на струнах у подставки, нота короткая и глухая";
  for (const el of document.querySelectorAll<HTMLElement>("[data-ex]"))
    el.setAttribute("aria-checked", String(el.dataset.ex === settings.exercise));
  $("pm-card").hidden = !isPm;
  $("wl-card").hidden = !lgEx();
  $<HTMLSelectElement>("wl-strict").value = settings.lgStrict;
  wlKey = "";
  fillPmLims();
  $<HTMLInputElement>("pm-loud-tol").value = String(settings.loudTolDb);
  $<HTMLInputElement>("wl-loud-tol").value = String(settings.loudTolDb);
  $("wl-loud-tol-v").textContent = fmtTol(settings.loudTolDb);
  $("pm-loud-tol-v").textContent = fmtTol(settings.loudTolDb);
  $<HTMLInputElement>("pm-att-lim").value = String(settings.attLimMs);
  $("pm-att-lim-v").textContent = `${settings.attLimMs} мс`;
  pmKey = "";
  if (isPm) renderPm();
}

// ---------- note pitch view and legato exercise ----------

const pitchView = () => settings.showPitch;
/** With both views on, the wave takes this share of a lane, above the pitch. */
const WAVE_SHARE = 0.42;
const waveH = (laneH: number) => (!settings.showWave ? 0 : pitchView() || settings.showSpec ? Math.round(laneH * WAVE_SHARE) : laneH);
/** The spectrogram goes between the wave and the pitch, and shares the rest evenly with the pitch. */
const specH = (laneH: number) =>
  !settings.showSpec ? 0 : pitchView() ? Math.round((laneH - waveH(laneH)) / 2) : laneH - waveH(laneH);
const lgEx = () => settings.exercise === "legato";
let wlKey = "";
/** MIDI range of the pitch view; follows the notes on screen. */
let pLo = 45, pHi = 59;
const P_MIN_SPAN = 8;
/** Zoomed by hand: the range stays put. Zooming all the way out returns it to following the notes. */
let pManual = false;
let pAutoLo = 45, pAutoHi = 59;
/** Closest zoom, semitones from bottom to top. */
const P_ZOOM_MIN = 0.4;

/** Where the pitch view under canvas height `y` (CSS px) is, 0 bottom … 1 top; null outside it. */
function pitchAt(y: number, height: number): number | null {
  if (!pitchView() || y < RULER) return null;
  const laneH = (height - RULER) / laneCount();
  const inLane = (y - RULER) % laneH;
  const main = laneH - loudH(laneH);
  const top = Math.max(waveH(main) + specH(main), main > 46 ? 16 : 2), bottom = main - 2;
  return inLane < top || inLane > bottom ? null : (bottom - inLane) / (bottom - top);
}

/** Amplitude at the middle of the wave when it is magnified beyond its height; 0 is silence. */
let wPan = 0;
const wPanMax = () => Math.max(0, loudestPeak() - 0.85 / gain);
const wCenter = () => {
  if (settings.autoGain) return (wPan = 0);
  const max = wPanMax();
  return (wPan = Math.max(-max, Math.min(max, wPan)));
};
/** Moves the magnified wave; false when there is nothing further to show. */
function panWave(v: number) {
  const before = wCenter();
  wPan += v;
  return Math.abs(wCenter() - before) > 1e-6;
}
/** Whether canvas height `y` (CSS px) is over a wave. */
function waveAt(y: number, height: number) {
  if (!settings.showWave || y < RULER) return false;
  const laneH = (height - RULER) / laneCount();
  return (y - RULER) % laneH < waveH(laneH - loudH(laneH));
}
/** CSS px a full-scale amplitude takes. */
function waveAmpPx(height: number) {
  const laneH = (height - RULER) / laneCount();
  const h = waveH(laneH - loudH(laneH));
  return Math.max(1, ((h - (laneH > 46 ? 14 : 0)) / 2 - 4) * gain);
}

/** Height of the pitch view in a lane, CSS px. */
function pitchPx(height: number) {
  const laneH = (height - RULER) / laneCount();
  const main = laneH - loudH(laneH);
  return Math.max(1, main - 2 - Math.max(waveH(main) + specH(main), main > 46 ? 16 : 2));
}

/** Moves the magnified range by `semitones` within the notes' range; false when it is already at the end. */
function panPitch(semitones: number) {
  const span = pHi - pLo;
  const lo = Math.min(Math.max(pLo + semitones, pAutoLo), Math.max(pAutoLo, pAutoHi - span));
  const moved = Math.abs(lo - pLo) > 1e-6;
  pLo = lo;
  pHi = lo + span;
  return moved;
}

const soundingPitch = (n: Note) => n.midi + (n.eval?.center ?? n.points.at(-1)?.cents ?? 0) / 100;

/** The note nearest to timeline time `t`, at most `within` seconds away, in the given lane (any if null). */
function noteNear(t: number, lane: number | null, within: number): Note | null {
  let best: Note | null = null, bestD = within;
  for (const c of tl?.clips ?? []) {
    if (lane !== null && c.lane !== lane) continue;
    const shift = (c.pos - c.from) / sr;
    const lg = c.take.lg;
    for (const n of clipNotes(c, lg.current ? [...lg.notes, lg.current] : lg.notes)) {
      const a = n.start + shift, b = n.end + shift;
      const d = t < a ? a - t : t > b ? t - b : 0;
      if (d <= bestD) (best = n), (bestD = d);
    }
  }
  return best;
}

/** Magnifies the pitch view around the note nearest in time to the cursor, so it never leaves the screen. */
function zoomPitch(factor: number, at: number, t: number, lane: number) {
  const span = pHi - pLo;
  const want = Math.max(P_ZOOM_MIN, span / factor);
  pManual = want < pAutoHi - pAutoLo;
  if (!pManual) return;
  const n = noteNear(t, lane, viewSpan);
  const m = n ? soundingPitch(n) : pLo + at * span;
  const place = Math.min(0.75, Math.max(0.25, (m - pLo) / span));
  pLo = m - place * want;
  pHi = pLo + want;
  panPitch(0);
}

/** While recording or playing, the magnified range glides after the note that sounds. */
function followPitch() {
  const t = recording ? head() : playPos();
  if (t === null || drag) return;
  const n = noteNear(t, null, recording ? 1 : 0.05);
  if (!n) return;
  const m = soundingPitch(n), span = pHi - pLo;
  if (m >= pLo + span * 0.15 && m <= pHi - span * 0.15) return;
  const d = (m - (pLo + pHi) / 2) * 0.2;
  pLo += d;
  pHi += d;
}

/** First index in sorted `a` at or after `v`. */
function lowerBound(a: number[], v: number) {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

const clipNotes = (c: Clip, all: Note[]) => all.filter((n) => n.end * sr > c.from && n.start * sr < c.to);

/** Fits the pitch range to the notes on screen, gliding so it does not jump. */
function fitPitch() {
  let lo = Infinity, hi = -Infinity;
  for (const c of tl!.clips) {
    const t0 = viewStart - (c.pos - c.from) / sr, t1 = t0 + viewSpan;
    const lg = c.take.lg;
    for (const n of clipNotes(c, lg.current ? [...lg.notes, lg.current] : lg.notes))
      if (n.end >= t0 && n.start <= t1) {
        lo = Math.min(lo, n.midi);
        hi = Math.max(hi, n.midi);
      }
  }
  if (hi < lo) return;
  const extra = Math.max(0, P_MIN_SPAN - (hi - lo + 2)) / 2;
  pAutoLo = lo - 1 - extra;
  pAutoHi = hi + 1 + extra;
  if (pManual) {
    followPitch();
    return;
  }
  pLo += (lo - 1 - extra - pLo) * 0.2;
  pHi += (hi + 1 + extra - pHi) * 0.2;
}

/** As in the legato tab: green for a clean note, red for a faulty one, amber while it sounds. */
const lgColor = (n: Note, take: Take) => (n.eval ? (lgClean(n, take) ? col.good : col.clip) : col.wave);

function drawPitch(g: CanvasRenderingContext2D, W: number, y0: number, h: number, dpr: number, xOf: (t: number) => number, c: Clip) {
  const top = y0 + Math.max(waveH(h) + specH(h), h > 46 * dpr ? 16 * dpr : 2 * dpr);
  const bottom = y0 + h - 2 * dpr;
  const shift = (c.pos - c.from) / sr;
  const x0 = Math.max(0, xOf(c.pos / sr)), x1 = Math.min(W, xOf(clipEnd(c) / sr));
  if (x1 <= x0) return;
  const Y = (m: number) => bottom - ((m - pLo) / (pHi - pLo)) * (bottom - top);
  const rowH = (bottom - top) / (pHi - pLo);
  g.save();
  g.beginPath();
  g.rect(x0, top, x1 - x0, bottom - top);
  g.clip();
  if (settings.showWave || settings.showSpec) {
    g.fillStyle = col.axis;
    g.fillRect(x0, top, x1 - x0, dpr);
  }
  g.font = `${10 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
  g.textBaseline = "middle";
  for (let m = Math.ceil(pLo); m <= pHi; m++) {
    const natural = ![1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
    g.fillStyle = natural ? col.axis : col.grid;
    g.globalAlpha = 0.5;
    g.fillRect(x0, Math.round(Y(m)), x1 - x0, dpr);
    g.globalAlpha = 1;
    if (rowH >= 11 * dpr || m % 12 === 0) {
      g.fillStyle = col.text;
      g.fillText(noteName(m), x0 + 4 * dpr, Y(m));
    }
  }

  // Magnified: lines between the notes, in cents.
  const centStep = [5, 10, 25].find((v) => (v / 100) * rowH >= 16 * dpr);
  if (centStep)
    for (let i = Math.ceil((pLo * 100) / centStep); i * centStep <= pHi * 100; i++) {
      const m = Math.round((i * centStep) / 100), cents = i * centStep - m * 100;
      if (!cents) continue;
      const y = Y(m + cents / 100);
      g.fillStyle = col.grid;
      g.fillRect(x0, Math.round(y), x1 - x0, dpr);
      g.fillStyle = col.text;
      g.globalAlpha = 0.7;
      g.fillText(`${noteName(m)} ${cents > 0 ? "+" : "−"}${Math.abs(cents)}`, x0 + 4 * dpr, y);
      g.globalAlpha = 1;
    }

  // Every voiced frame, faintly: what was heard but made no note.
  const lg = c.take.lg;
  const a = lowerBound(lg.frameT, Math.max(c.from / sr, viewStart - shift));
  const tEnd = Math.min(c.to / sr, viewStart + viewSpan - shift);
  g.fillStyle = col.text;
  g.globalAlpha = 0.35;
  for (let i = a; i < lg.frameT.length && lg.frameT[i] < tEnd; i++)
    g.fillRect(xOf(lg.frameT[i] + shift) - dpr, Y(lg.frameM[i]) - dpr, 2 * dpr, 2 * dpr);
  g.globalAlpha = 1;

  const L = LIMITS[settings.lgStrict];
  for (const n of clipNotes(c, lg.current ? [...lg.notes, lg.current] : lg.notes)) {
    const nx0 = xOf(n.start + shift), nx1 = xOf(n.end + shift);
    if (nx1 < 0 || nx0 > W) continue;
    const color = lgColor(n, c.take);
    const ev = n.eval;
    // The note's own row, tinted, so right and wrong are told apart at a glance.
    g.fillStyle = color;
    g.globalAlpha = 0.16;
    g.fillRect(nx0, Y(n.midi + 0.45), Math.max(dpr, nx1 - nx0), Y(n.midi - 0.45) - Y(n.midi + 0.45));
    g.globalAlpha = 1;
    if (ev) {
      // The judged part, as wide as the pitch may wander.
      const mid = n.midi + ev.center / 100, half = L.spread / 200;
      g.fillStyle = color;
      g.globalAlpha = 0.28;
      g.fillRect(xOf(ev.from + shift), Y(mid + half), xOf(ev.to + shift) - xOf(ev.from + shift), Y(mid - half) - Y(mid + half));
      g.globalAlpha = 1;
    }
    g.fillStyle = color;
    g.globalAlpha = 0.6;
    g.fillRect(Math.round(nx0), Y(n.midi + 0.4), dpr, Y(n.midi - 0.4) - Y(n.midi + 0.4));
    g.globalAlpha = 1;
    g.strokeStyle = color;
    g.lineWidth = 2 * dpr;
    g.beginPath();
    n.points.forEach((p, i) => {
      const x = xOf(p.t + shift), y = Y(n.midi + p.cents / 100);
      if (i) g.lineTo(x, y);
      else g.moveTo(x, y);
    });
    g.stroke();
    const name = noteName(n.midi);
    const full = ev ? `${name} ${fmtCents(ev.center)}${lgClean(n, c.take) ? "" : ` ${lgFaults(n, c.take).join(", ")}`}` : name;
    // Out of the magnified range: an arrow to where it is.
    const off = n.midi + 0.5 < pLo ? "↓" : n.midi - 0.5 > pHi ? "↑" : "";
    const label = off
      ? off + name
      : [full, name].find((s) => g.measureText(s).width + 6 * dpr < Math.max(nx1 - nx0, 24 * dpr));
    if (label) {
      const peak = Math.max(...n.points.map((p) => p.cents));
      const ly = Math.min(bottom - 8 * dpr, Math.max(top + 7 * dpr, Y(n.midi + Math.max(peak, 0) / 100) - 10 * dpr));
      g.fillStyle = col.stage;
      g.globalAlpha = 0.8;
      g.fillRect(nx0 + 2 * dpr, ly - 7 * dpr, g.measureText(label).width + 4 * dpr, 14 * dpr);
      g.globalAlpha = 1;
      g.fillStyle = color;
      g.fillText(label, nx0 + 4 * dpr, ly);
    }
  }
  g.restore();
}

// ---------- spectrogram ----------

/** Time a frame may spend computing the spectrogram, for all clips together. */
const SPEC_BUDGET_MS = 14;
let specDeadline = 0;

function drawSpec(g: CanvasRenderingContext2D, W: number, y0: number, h: number, dpr: number, xOf: (t: number) => number, c: Clip) {
  const top = y0 + Math.max(waveH(h), h > 46 * dpr ? 16 * dpr : 2 * dpr);
  const bottom = y0 + waveH(h) + specH(h) - (pitchView() ? 0 : 2 * dpr);
  const x0 = Math.max(0, xOf(c.pos / sr)), x1 = Math.min(W, xOf(clipEnd(c) / sr));
  if (x1 <= x0 || bottom <= top) return;
  g.save();
  g.beginPath();
  g.rect(x0, top, x1 - x0, bottom - top);
  g.clip();
  const spp = (viewSpan * sr) / W;
  const s0 = Math.max(c.from, c.from + (viewStart * sr - c.pos));
  c.take.spec.draw(g, c.take.store, c.take !== rec?.take, x0, top, bottom - top, s0, Math.min(c.to, s0 + (x1 - x0) * spp), spp, specDeadline);
  g.font = `${10 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
  g.textBaseline = "middle";
  let last = Infinity;
  for (const hz of [100, 200, 500, 1000, 2000, 5000]) {
    if (hz < SPEC_LO || hz > SPEC_HI) continue;
    const y = bottom - specPos(hz) * (bottom - top);
    g.fillStyle = col.axis;
    g.globalAlpha = 0.5;
    g.fillRect(x0, Math.round(y), x1 - x0, dpr);
    g.globalAlpha = 1;
    if (last - y < 13 * dpr || y < top + 7 * dpr || y > bottom - 7 * dpr) continue;
    last = y;
    const t = hz < 1000 ? `${hz} Гц` : `${hz / 1000} кГц`;
    g.fillStyle = col.stage;
    g.globalAlpha = 0.7;
    g.fillRect(x0 + 2 * dpr, y - 6 * dpr, g.measureText(t).width + 4 * dpr, 12 * dpr);
    g.globalAlpha = 1;
    g.fillStyle = col.text;
    g.fillText(t, x0 + 4 * dpr, y);
  }
  g.restore();
}

// ---------- note loudness ----------

/** Share of a lane the loudness takes under the other views; all of it when alone. */
const LOUD_SHARE = 0.28;
const loudH = (laneH: number) =>
  !settings.showLoud ? 0 : settings.showWave || settings.showPitch || settings.showSpec ? Math.round(laneH * LOUD_SHARE) : laneH;

/** Picked notes are compared with picked ones, legato with legato: a hammer-on is rightly softer than a pick. */
const loudOfLegato = (notes: Note[]) =>
  loudness(notes.map((n) => ({ start: n.start, end: n.end, db: n.peakDb, string: n.attack === "pick" ? 0 : 1 })));
const lgLoudCache = new WeakMap<Take, { key: string; at: Map<Note, LoudNote> }>();
function lgLoudAt(take: Take) {
  const ns = take.lg.notes;
  const key = `${ns.length}:${ns.at(-1)?.end}:${settings.loudTolDb}`;
  let c = lgLoudCache.get(take);
  if (c?.key !== key) {
    const louds = loudOfLegato(ns);
    lgLoudCache.set(take, (c = { key, at: new Map(ns.map((q, i) => [q, louds[i]])) }));
  }
  return c.at;
}
/** dB a legato-exercise note is off in loudness, when that is judged and it is uneven. */
const lgUneven = (n: Note, take: Take | null) => (take && checked("lgLoud") ? unevenOf(lgLoudAt(take).get(n)) : null);
/** Clean in every check, loudness included. */
const lgClean = (n: Note, take: Take | null) => !!n.eval?.clean && lgUneven(n, take) === null;
/** The note's faults, by name. */
function lgFaults(n: Note, take: Take | null) {
  const u = lgUneven(n, take);
  return [...(n.eval?.issues.map((i) => ISSUE_LABEL[i.kind]) ?? []), ...(u === null ? [] : [u > 0 ? "громче соседних" : "тише соседних"])];
}

/** The take's notes as the exercise sees them: by pitch for legato, by pick attacks otherwise. */
function loudNotes(take: Take): LoudNote[] {
  if (lgEx()) return loudOfLegato(take.lg.notes);
  const all = take.pm.notes;
  const len = (take.dry ?? take.store).length;
  // The latest note's level is still rising until its decay shows.
  const ready = all.filter((n, i) => i < all.length - 1 || n.done || n.t20 !== null);
  return loudness(
    ready.map((n, i) => ({
      start: n.start / sr,
      end: Math.min(ready[i + 1]?.start ?? len, n.start + (n.t20 ?? 0.2) * sr) / sr,
      db: n.peakDb,
      string: n.f0 === null ? null : stringOf(n.f0),
    })),
  );
}

const fmtLevel = (v: number) => v.toFixed(1).replace("-", "−").replace(".", ",");
const fmtDiff = (v: number) => (Math.abs(v) < 0.05 ? "±0" : (v > 0 ? "+" : "") + fmtLevel(v));
const fmtLoud = (l: LoudNote) => `${fmtLevel(l.db)} дБ${l.diff === null ? "" : ` (${fmtDiff(l.diff)})`}`;

function renderLoudTile(id: "pm" | "wl", notes: LoudNote[]) {
  const s = loudSummary(notes);
  $(`${id}-loud`).textContent = s ? `${fmtLevel(s.median)} дБ` : "—";
  $(`${id}-loud-range`).textContent = s && notes.length > 1 ? `медиана, размах ${fmtLevel(s.range)} дБ` : "медиана";
}

/** dB range of the loudness view; follows the notes on screen. */
let dLo = -36, dHi = -6;
const D_MIN_SPAN = 18;
function fitLoud(of: (t: Take) => LoudNote[]) {
  let lo = Infinity, hi = -Infinity;
  for (const c of tl!.clips) {
    const t0 = viewStart - (c.pos - c.from) / sr;
    for (const n of of(c.take))
      if (n.start * sr < c.to && n.end * sr > c.from && n.end >= t0 && n.start <= t0 + viewSpan) {
        lo = Math.min(lo, n.db);
        hi = Math.max(hi, n.db);
      }
  }
  if (hi < lo) return;
  dHi += (hi + 4 - dHi) * 0.2;
  dLo += (Math.min(lo - 6, hi + 4 - D_MIN_SPAN) - dLo) * 0.2;
}

/** A bar per note as tall as it is loud; the dashed tick is the level of the notes around it. */
function drawLoud(g: CanvasRenderingContext2D, W: number, y0: number, h: number, dpr: number, xOf: (t: number) => number, c: Clip, notes: LoudNote[]) {
  const own = loudH(h);
  const alone = own === h;
  const top = y0 + h - own + (alone && h > 46 * dpr ? 16 * dpr : 0);
  const bottom = y0 + h - 2 * dpr;
  const shift = (c.pos - c.from) / sr;
  const x0 = Math.max(0, xOf(c.pos / sr)), x1 = Math.min(W, xOf(clipEnd(c) / sr));
  if (x1 <= x0 || bottom <= top) return;
  const Y = (db: number) => bottom - ((db - dLo) / (dHi - dLo)) * (bottom - top);
  g.save();
  g.beginPath();
  g.rect(x0, top, x1 - x0, bottom - top);
  g.clip();
  if (!alone) {
    g.fillStyle = col.axis;
    g.fillRect(x0, top, x1 - x0, dpr);
  }
  g.font = `${10 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
  g.textBaseline = "middle";
  const step = [3, 6, 12, 24].find((s) => (s / (dHi - dLo)) * (bottom - top) >= 16 * dpr) ?? 24;
  for (let d = Math.ceil(dLo / step) * step; d <= dHi; d += step) {
    g.fillStyle = col.grid;
    g.fillRect(x0, Math.round(Y(d)), x1 - x0, dpr);
  }
  for (const n of notes) {
    if (n.start * sr >= c.to || n.end * sr <= c.from) continue;
    const nx0 = xOf(n.start + shift), nx1 = xOf(n.end + shift);
    if (nx1 < 0) continue;
    if (nx0 > W) break;
    const w = Math.max(2 * dpr, nx1 - nx0 - dpr), y = Y(n.db);
    g.fillStyle = !n.comparable || !checked("loud") ? col.wave : unevenBy(n) === null ? col.good : col.clip;
    g.globalAlpha = 0.3;
    g.fillRect(nx0, y, w, bottom - y);
    g.globalAlpha = 1;
    g.fillRect(nx0, Math.round(y), w, 2 * dpr);
    if (n.around !== null) {
      g.strokeStyle = col.play;
      g.lineWidth = dpr;
      g.setLineDash([3 * dpr, 3 * dpr]);
      g.beginPath();
      g.moveTo(nx0, Math.round(Y(n.around)) + 0.5 * dpr);
      g.lineTo(nx0 + w, Math.round(Y(n.around)) + 0.5 * dpr);
      g.stroke();
      g.setLineDash([]);
    }
    const label = [fmtLoud(n), fmtLevel(n.db)].find((s) => g.measureText(s).width + 6 * dpr < Math.max(w, 24 * dpr));
    if (label) {
      const ly = Math.max(top + 7 * dpr, y - 8 * dpr);
      g.fillStyle = col.stage;
      g.globalAlpha = 0.8;
      g.fillRect(nx0, ly - 6 * dpr, g.measureText(label).width + 4 * dpr, 12 * dpr);
      g.globalAlpha = 1;
      g.fillStyle = col.text;
      g.fillText(label, nx0 + 2 * dpr, ly);
    }
  }
  for (let d = Math.ceil(dLo / step) * step; d <= dHi; d += step) {
    g.fillStyle = col.text;
    g.globalAlpha = 0.7;
    const t = `${fmtLevel(d).replace(",0", "")} дБ`;
    g.fillText(t, x1 - g.measureText(t).width - 4 * dpr, Y(d));
    g.globalAlpha = 1;
  }
  g.restore();
}

/** The note shown in detail: the one under the marker, or the latest. */
function wlNote(take: Take | null): Note | null {
  if (!take || !tl) return null;
  if (marker !== null && !recording) {
    const s = marker * sr;
    for (const c of tl.clips)
      if (c.take === take && s >= c.pos && s < clipEnd(c)) {
        const t = (s - c.pos + c.from) / sr;
        const n = take.lg.notes.find((n) => t >= n.start && t <= n.end);
        if (n) return n;
      }
  }
  return take.lg.notes.at(-1) ?? null;
}

const wlKeyOf = (take: Take | null) =>
  take ? `${take.id}:${take.lg.version}:${wlNote(take)?.id ?? ""}:${settings.lgStrict}:${tl!.clips.map((c) => `${c.id}.${c.pos}.${c.from}.${c.to}`).join()}` : "-";

function renderWl() {
  const take = focusTake();
  wlKey = wlKeyOf(take);
  const notes = take?.lg.notes ?? [];
  const n = wlNote(take);
  const ev = n?.eval ?? null;
  const louds = loudOfLegato(notes);
  const loudAt = new Map(notes.map((q, i) => [q, louds[i]]));
  renderLoudTile("wl", louds);
  const good = !!n && lgClean(n, take);
  $("wl-verdict").dataset.state = !ev ? "none" : good ? "pm" : "open";
  $("wl-badge").textContent = !n ? "—" : noteName(n.midi);
  $("wl-v-title").textContent = !n || !ev
    ? recording ? "Сыграйте ноту" : "Нажмите ● и сыграйте легато"
    : good ? "Чистая нота" : lgFaults(n, take).join(", ");
  const s = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v)}`;
  $("wl-v-sub").textContent = n && ev
    ? `${n.attack === "pick" ? "медиатор" : "легато"} · ${Math.round((n.end - n.start) * 1000)} мс · центр ${s(ev.center)} ц · отклонение ±${Math.round(ev.spread / 2)} ц · начало ${s(ev.overshoot)} ц · уплыв ${s(ev.drift)} ц · громкость ${fmtLoud(loudAt.get(n)!)}`
    : "";
  const u = n ? lgUneven(n, take) : null;
  $("wl-v-hint").textContent = ev
    ? [...ev.issues.map((i) => i.text), ...(u === null ? [] : [`Нота ${u > 0 ? "громче" : "тише"} соседних ${n!.attack === "pick" ? "нот медиатором" : "легато-нот"} или средней громкости на ${fmtLevel(Math.abs(u))} дБ: ${n!.attack === "pick" ? "держите одну силу удара" : "бейте пальцем по струне с одинаковой силой"}.`])].join(" ")
    : "";

  const sum = summarize(notes);
  const pct = (a: Note[]) => (a.length ? `${Math.round((a.filter((n) => lgClean(n, take)).length / a.length) * 100)}%` : "—");
  const leg = notes.filter((n) => n.attack === "legato");
  $("wl-count").textContent = String(sum.count);
  $("wl-clean").textContent = pct(notes);
  $("wl-leg").textContent = String(leg.length);
  $("wl-leg-clean").textContent = pct(leg);
  $("wl-gap").textContent = sum.legatoGapDb === null ? "—" : `${s(sum.legatoGapDb)} дБ`;
  const worst = (Object.entries(sum.issues) as [IssueKind, number][]).sort((a, b) => b[1] - a[1])[0];
  $("wl-top").textContent = worst ? `${ISSUE_LABEL[worst[0]]} ×${worst[1]}` : "—";

  $("wl-list").replaceChildren(
    ...notes
      .slice(-60)
      .reverse()
      .map((q) => {
        const b = document.createElement("button");
        b.className = `pm-note ${lgClean(q, take) ? "pm" : "open"}`;
        const clip = tl?.clips.find((c) => c.take === take && q.start * sr < c.to && q.end * sr > c.from);
        const at = Math.max(q.start, clip ? clip.from / sr : 0);
        const t = clip ? (clip.pos - clip.from) / sr + at : q.start;
        const m = Math.floor(t / 60);
        const line = (tag: string, text: string) => {
          const el = document.createElement(tag);
          el.textContent = text;
          b.append(el);
          return el;
        };
        line("b", `${noteName(q.midi)} ${fmtCents(q.eval!.center)}`);
        line("span", `${m}:${(t - m * 60).toFixed(2).padStart(5, "0")} · ${q.attack === "pick" ? "медиатор" : "легато"}`);
        line("span", `отклонение ±${Math.round(q.eval!.spread / 2)} ц`);
        line("span", `громкость ${fmtLoud(loudAt.get(q)!)}`);
        if (!lgClean(q, take)) line("span", lgFaults(q, take).join(", ")).className = "pm-bad";
        b.disabled = !clip;
        b.addEventListener("click", () => {
          follow = false;
          viewSpan = Math.max(Math.min(viewSpan, 2), (q.end - q.start) * 3);
          viewStart = t - viewSpan * 0.2;
          clampView();
          // Just inside the note, so it is the one shown in detail.
          setMarker(t + Math.min(0.01, (q.end - at) / 2));
        });
        return b;
      }),
  );
}

/** The note's pitch in cents, magnified. */
function drawWlDetail() {
  const { g, W, H, dpr } = fit($<HTMLCanvasElement>("wl-detail"));
  g.fillStyle = col.stage;
  g.fillRect(0, 0, W, H);
  const range = 50, left = 34 * dpr;
  const Y = (c: number) => H / 2 - (Math.max(-range, Math.min(range, c)) / range) * (H / 2 - 10 * dpr);
  g.font = `${11 * dpr}px "IBM Plex Mono", ui-monospace, monospace`;
  g.textBaseline = "middle";
  for (const c of [-50, -25, 0, 25, 50]) {
    g.fillStyle = col.grid;
    g.fillRect(left, Math.round(Y(c)), W - left, dpr);
    g.fillStyle = col.text;
    g.fillText(`${c > 0 ? "+" : ""}${c}`, 2 * dpr, Y(c));
  }
  const n = wlNote(focusTake());
  if (!n?.eval) return;
  const ev = n.eval, half = LIMITS[settings.lgStrict].spread / 2;
  const X = (t: number) => left + ((t - n.start) / Math.max(0.05, n.end - n.start)) * (W - left - 4 * dpr);
  g.fillStyle = col.good;
  g.globalAlpha = 0.14;
  g.fillRect(X(ev.from), Y(ev.center + half), X(ev.to) - X(ev.from), Y(ev.center - half) - Y(ev.center + half));
  // Attack and release: not judged.
  g.fillStyle = col.text;
  g.globalAlpha = 0.12;
  g.fillRect(left, 0, X(ev.from) - left, H);
  g.fillRect(X(ev.to), 0, W - X(ev.to), H);
  g.globalAlpha = 1;
  g.strokeStyle = lgColor(n, focusTake()!);
  g.lineWidth = 2 * dpr;
  g.beginPath();
  n.points.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(p.cents)) : g.moveTo(X(p.t), Y(p.cents))));
  g.stroke();
}

$<HTMLSelectElement>("wl-strict").addEventListener("change", (e) => {
  settings.lgStrict = (e.target as HTMLSelectElement).value as Strictness;
  saveSettings();
});

/** Palm mute is practised on a driven tone: the distortion pedal goes on at full drive. */
function pmTone() {
  settings.mon.dist = true;
  settings.mon.distType = "dist";
  settings.mon.drive = 1;
  monitorChanged();
}

function setExercise(ex: Settings["exercise"]) {
  settings.exercise = ex;
  // Each exercise marks its notes in a view of its own: make sure it is on.
  if (lgEx()) settings.showPitch = true;
  if (pmEx()) settings.showWave = true;
  if (pmEx()) pmTone();
  if (rhythmEx() && !metronomeOn()) void startMetronome();
  renderViewMenu();
  saveSettings();
  applyExercise();
}
for (const el of document.querySelectorAll<HTMLElement>("[data-ex]"))
  el.addEventListener("click", () => setExercise(el.dataset.ex as Settings["exercise"]));
$<HTMLInputElement>("wl-loud-tol").addEventListener("input", (e) => {
  settings.loudTolDb = Number((e.target as HTMLInputElement).value);
  saveSettings();
  applyExercise();
});
$<HTMLInputElement>("pm-loud-tol").addEventListener("input", (e) => {
  settings.loudTolDb = Number((e.target as HTMLInputElement).value);
  saveSettings();
  applyExercise();
});
$<HTMLInputElement>("pm-att-lim").addEventListener("input", (e) => {
  settings.attLimMs = Number((e.target as HTMLInputElement).value);
  saveSettings();
  applyExercise();
});
/** The per-string limits, in the exercise panel and in the settings. */
for (const box of document.querySelectorAll<HTMLElement>(".pm-strings"))
  box.append(
    ...settings.pmLimsMs.map((_, i) => {
      const label = document.createElement("label");
      const name = document.createElement("span");
      name.textContent = `${6 - i}-я`;
      const el = document.createElement("input");
      Object.assign(el, { type: "number", min: String(PM_LIM_MIN), max: String(PM_LIM_MAX), step: "10", className: "num" });
      el.addEventListener("change", () => {
        const v = Number(el.value);
        if (v >= PM_LIM_MIN && v <= PM_LIM_MAX) settings.pmLimsMs[i] = v;
        saveSettings();
        applyExercise();
      });
      label.append(name, el);
      return label;
    }),
  );
function fillPmLims() {
  for (const box of document.querySelectorAll<HTMLElement>(".pm-strings"))
    box.querySelectorAll("input").forEach((el, i) => (el.value = String(settings.pmLimsMs[i])));
}
for (const [id, list] of [["pm-checks", PM_CHECKS], ["wl-checks", LG_CHECKS]] as const)
  $(id).append(
    ...list.map((c) => {
      const label = document.createElement("label");
      label.className = "check";
      label.dataset.check = c;
      const el = document.createElement("input");
      el.type = "checkbox";
      el.addEventListener("change", () => {
        settings.checksOff = el.checked ? settings.checksOff.filter((o) => o !== c) : [...settings.checksOff, c];
        lgOff = new Set(LG_CHECKS.filter((k) => !checked(k)).flatMap((k) => LG_ISSUES[k] ?? []));
        saveSettings();
        applyExercise();
      });
      label.append(el, CHECKS[c]);
      return label;
    }),
  );
/** Rhythm patterns, by name; the chosen one is drawn beside the list as on paper: a dot for a note, a line
 * for one held on, a slash for a rest. */
const RH_NAMES = ["четыре восьмые", "четверть, две восьмые", "две восьмые, четверть", "четверть с точкой, восьмая", "восьмая, четверть с точкой", "пауза, три восьмые", "пауза, восьмая, пауза, восьмая", "пауза, две восьмые, пауза"];
$<HTMLSelectElement>("rh-pattern").append(...PATTERNS.map((_, i) => new Option(`${i + 1}. ${RH_NAMES[i]}`, String(i))));
$<HTMLSelectElement>("rh-pattern").addEventListener("change", (e) => {
  settings.rhPattern = Number((e.target as HTMLSelectElement).value);
  saveSettings();
  applyExercise();
});
$<HTMLSelectElement>("rh-note").append(
  new Option("любая", ""),
  ...RH_NOTES.map(([n, s]) => new Option(`${n} — ${s} открытая`, n)),
);
$<HTMLSelectElement>("rh-note").addEventListener("change", (e) => {
  settings.rhNote = (e.target as HTMLSelectElement).value;
  saveSettings();
  applyExercise();
});
$<HTMLInputElement>("rh-tol").addEventListener("input", (e) => {
  settings.rhTolMs = Number((e.target as HTMLInputElement).value);
  saveSettings();
  applyExercise();
});
function renderRhythmControls() {
  $<HTMLSelectElement>("rh-pattern").value = String(settings.rhPattern);
  $("rh-preview").replaceChildren(
    ...[...pattern()].map((c, k) => {
      const el = document.createElement("i");
      el.className = c === "x" ? "x" : c === "-" ? "h" : "r";
      el.dataset.count = ["1", "и", "2", "и"][k];
      return el;
    }),
  );
  $<HTMLSelectElement>("rh-note").value = settings.rhNote;
  $<HTMLInputElement>("rh-tol").value = String(settings.rhTolMs);
  $("rh-tol-v").textContent = `±${settings.rhTolMs} мс`;
  $("rh-bpm").textContent = `${settings.bpm} BPM`;
}

// ---------- audio settings (desktop app) ----------

const auDlg = $<HTMLDialogElement>("audio-setup");
$("au-open").hidden = !native;

/** Fills the audio settings from the engine: drivers, devices, and the open device's inputs, rates and buffers. */
async function fillAudioSetup() {
  const s = await native!.setup();
  const sel = (id: string, items: [string, string][], value: string) => {
    const el = $<HTMLSelectElement>(id);
    el.replaceChildren(...items.map(([v, t]) => new Option(t, v)));
    el.value = value;
    el.disabled = items.length < 2;
  };
  sel("au-type", s.types.map((t) => [t, t]), s.type);
  sel("au-in", s.inputs.map((n) => [n, n]), s.input);
  sel("au-out", s.outputs.map((n) => [n, n]), s.output);
  sel("au-ch", [["-1", "Авто: громкий из входов 1 и 2"], ...s.inputChannels.map((n, i): [string, string] => [String(i), `${i + 1}: ${n}`])], String(s.channel));
  // Outputs by pairs, with their names; an aggregate device can put the headphones past BlackHole's 64.
  const outs = s.outputChannels;
  const pair = (k: number) => `${k + 1}${outs[k + 1] ? `–${k + 2}` : ""}: ${outs[k]}${outs[k + 1] ? ` / ${outs[k + 1]}` : ""}`;
  sel(
    "au-outch",
    [
      ["-1", outs.length ? pair(0) : "1–2"],
      ...outs.flatMap((_, k): [string, string][] => (k > 0 && k % 2 === 0 ? [[String(k), pair(k)]] : [])),
      ...(outs.length > 2 ? [["-2", `Все выходы (${outs.length})`] as [string, string]] : []),
    ],
    String(s.outChannel),
  );
  sel("au-rate", s.sampleRates.map((r) => [String(r), `${r / 1000} кГц`]), String(s.sampleRate));
  // Each buffer: its length, and the input + output delay it would give. The driver's figures include the
  // current buffer once each way; the rest of them stays as it is.
  const rate = s.sampleRate || 48000;
  const ms = (v: number) => (v * 1000).toFixed(1).replace(".", ",");
  const fixed = s.inLatency + s.outLatency - (2 * s.bufferSize) / rate;
  // Below 64 samples (1.3 ms at 48 kHz) any hiccup of the system misses a buffer: the sound crackles now and then.
  sel("au-buf", s.bufferSizes.map((b) => [String(b), `${b} сэмплов — ${ms(b / rate)} мс · вход + выход ${b === s.bufferSize ? "" : "≈ "}${Math.round((fixed + (2 * b) / rate) * 1000)} мс${b * 48000 < 64 * rate ? " · может трещать" : ""}`]), String(s.bufferSize));
  $("au-panel").hidden = !s.hasControlPanel;
  // ASIO: one device is both the input and the output.
  $("au-out-row").hidden = !s.separate;
  $("au-in-label").textContent = s.separate ? "Устройство входа" : "Устройство";
  // Two devices run on two clocks that drift apart: after a while the sound breaks up.
  const twoDevices = s.open && s.separate && !!s.input && !!s.output && s.input !== s.output;
  $("au-warn").hidden = !twoDevices;
  $("au-warn").textContent = twoDevices
    ? `Вход и выход — разные устройства («${s.input}» и «${s.output}»). У каждого свои часы, они понемногу расходятся, и через какое-то время звук может начать хрипеть и дребезжать. Лучше взять одно устройство и для входа, и для выхода (звуковую карту с выходом на наушники)` +
      (navigator.platform.startsWith("Mac") ? " или собрать из двух агрегатное устройство с коррекцией дрейфа в «Настройке Audio-MIDI»." : ".")
    : "";
  void showAudioLoad();
  $("au-info").textContent = s.open
    ? `Буфер ${s.bufferSize} сэмплов = ${ms(s.bufferSize / rate)} мс. Задержка по данным драйвера: вход ${ms(s.inLatency)} мс + выход ${ms(s.outLatency)} мс = ${ms(s.inLatency + s.outLatency)} мс.` +
      (s.sampleRate !== 48000 ? " Частота не 48 кГц: усилители будут звучать неверно." : "")
    : "Звуковая карта не открыта.";
}

/** The sound thread's load and the driver's dropout count, refreshed while the dialog is open. */
async function showAudioLoad() {
  const s = await native!.setup();
  const pct = Math.round(s.cpu * 100);
  $("au-load").textContent = s.open
    ? `Нагрузка звукового потока: ${pct}%` + (s.xruns >= 0 ? ` · сбоев с открытия карты: ${s.xruns}` : "") +
      (pct > 70 || s.xruns > 0 ? " — если звук трещит, увеличьте буфер" : "")
    : "";
}
let auTimer = 0;

/** Reopens the card as the dialog now says, and shows what the driver actually gave. */
async function applyAudioSetup(change: Partial<NativeConfig>) {
  Object.assign(settings.audio, change);
  if (change.channel !== undefined) settings.channel = change.channel < 0 ? "auto" : change.channel <= 1 ? (change.channel as 0 | 1) : settings.channel;
  saveSettings();
  await openNativeInput();
  await fillAudioSetup();
}

$("au-open").addEventListener("click", async () => {
  if (!inputOn()) await openInput();
  await fillAudioSetup();
  auDlg.showModal();
  clearInterval(auTimer);
  auTimer = window.setInterval(() => void showAudioLoad(), 1000);
});
$("au-close").addEventListener("click", () => auDlg.close());
auDlg.addEventListener("close", () => clearInterval(auTimer));
// A new driver lists other devices: start from its defaults.
$("au-type").addEventListener("change", (e) => void applyAudioSetup({ type: (e.target as HTMLSelectElement).value, input: "", output: "", channel: -1 }));
$("au-in").addEventListener("change", (e) => void applyAudioSetup({ input: (e.target as HTMLSelectElement).value, channel: -1 }));
$("au-out").addEventListener("change", (e) => void applyAudioSetup({ output: (e.target as HTMLSelectElement).value }));
$("au-ch").addEventListener("change", (e) => void applyAudioSetup({ channel: Number((e.target as HTMLSelectElement).value) }));
$("au-outch").addEventListener("change", (e) => void applyAudioSetup({ outChannel: Number((e.target as HTMLSelectElement).value) }));
$("au-rate").addEventListener("change", (e) => void applyAudioSetup({ rate: Number((e.target as HTMLSelectElement).value) }));
$("au-buf").addEventListener("change", (e) => void applyAudioSetup({ buffer: Number((e.target as HTMLSelectElement).value) }));
$("au-panel").addEventListener("click", async () => {
  if (!(await native!.panel())) return;
  // Keep what the driver was set to there.
  const now = await native!.setup();
  await applyAudioSetup({ rate: now.sampleRate, buffer: now.bufferSize });
});

if (pmEx()) pmTone();
applyExercise();
