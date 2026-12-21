// Bridge to the native audio engine of the desktop app (JUCE): absent in a browser, where Web Audio does
// the work. Inside the app the sound card, the amp chain, the metronome's clicks and the recording clock
// are native; the page gets blocks of the clean and processed guitar stamped with that clock.

interface JuceBackend {
  addEventListener(id: string, fn: (payload: never) => void): unknown;
  emitEvent(id: string, payload: unknown): void;
}
const J = (window as unknown as { __JUCE__?: { backend: JuceBackend } }).__JUCE__;

let nextId = 0;
const waiting = new Map<number, (r: unknown) => void>();
J?.backend.addEventListener("__juce__complete", ({ promiseId, result }: { promiseId: number; result: unknown }) => {
  waiting.get(promiseId)?.(result);
  waiting.delete(promiseId);
});

function call<T = unknown>(name: string, ...params: unknown[]): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve) => {
    waiting.set(id, resolve as (r: unknown) => void);
    J!.backend.emitEvent("__juce__invoke", { name, params, resultId: id });
  });
}

// The page's console and errors go to the app's log (stderr), where there are no developer tools.
if (J) {
  for (const level of ["log", "info", "warn", "error"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(...args);
      void call("log", level, args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
  }
  window.addEventListener("error", (e) => console.error(`${e.message} @ ${e.filename}:${e.lineno}`));
  window.addEventListener("unhandledrejection", (e) => console.error("unhandled", e.reason));
}

// The desktop app is for the sound: it opens on the wave tab.
if (J && !location.hash) history.replaceState(null, "", "#wave");

// A development hook: the app runs a script given in GT_DEV_SCRIPT once the page is up.
if (J)
  window.addEventListener("load", () =>
    void call<string>("devScript").then((src) => {
      if (src) new Function(src)();
    }),
  );

// The engine's clock, as last reported, carried on by the page's own clock in between.
let clockNow = 0;
let clockAt = 0;
const setClock = (now: number) => {
  clockNow = now;
  clockAt = performance.now();
};

const f32 = (b64: string) => {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return new Float32Array(u.buffer);
};

export interface NativeOpen {
  ok: boolean;
  error: string;
  sampleRate: number;
  name: string;
  inLatency: number;
  outLatency: number;
  now: number;
}

/** The sound card the app opens: driver, devices by name (empty: the system's), rate, buffer, guitar input (-1: the louder of 1 and 2). */
export interface NativeConfig {
  type: string;
  input: string;
  output: string;
  rate: number;
  buffer: number;
  channel: number;
  /** Outputs the sound goes to: -1 outputs 1 and 2, -2 all of them, else this one and the next. */
  outChannel: number;
}
export const NATIVE_DEFAULTS: NativeConfig = { type: "", input: "", output: "", rate: 48000, buffer: 128, channel: -1, outChannel: -1 };

export interface NativeSetup {
  types: string[];
  type: string;
  inputs: string[];
  outputs: string[];
  input: string;
  output: string;
  inputChannels: string[];
  channel: number;
  outputChannels: string[];
  outChannel: number;
  sampleRates: number[];
  bufferSizes: number[];
  sampleRate: number;
  bufferSize: number;
  hasControlPanel: boolean;
  /** Inputs and outputs are chosen apart; not so with ASIO, where one device is both. */
  separate: boolean;
  /** Share of each buffer's time the processing takes, 0..1; dropouts the driver counted (-1: unknown). */
  cpu: number;
  xruns: number;
  inLatency: number;
  outLatency: number;
  open: boolean;
}

export interface NativeChannels {
  sel: number;
  channels: number;
  db: number[];
  floorDb: number | null;
  gateOpen: boolean;
}

export interface NativeTone {
  at: number;
  freq: number;
  freqEnd?: number;
  sweep?: number;
  attack?: number;
  decay?: number;
  stop?: number;
  peak: number;
  wave?: "sine" | "triangle";
}

export interface NativeMonitorSettings {
  enabled: boolean;
  inDb: number;
  volDb: number;
  dist: boolean;
  distType: string;
  drive: number;
  tone: number;
  levelDb: number;
  cab: boolean;
}

/**
 * Converts a stream at the card's rate to the timeline's, block after block without seams (cubic
 * interpolation between the samples around each output instant). Shared-mode drivers (WASAPI) often run
 * at 44.1 kHz while the timeline is 48 kHz.
 */
class Resampler {
  /** The last input samples, newest last: the interpolation looks back one and ahead two. */
  private hist = new Float32Array(4);
  /** Input samples seen, and outputs made. */
  private inCount = 0;
  private outCount = 0;
  constructor(
    private readonly from: number,
    private readonly to: number,
  ) {}

  push(x: Float32Array) {
    const step = this.from / this.to;
    const out: number[] = [];
    for (let i = 0; i < x.length; i++) {
      this.hist.copyWithin(0, 1);
      this.hist[3] = x[i];
      this.inCount++;
      // Outputs whose instant lies between hist[1] and hist[2] (input index inCount - 3 and inCount - 2).
      for (;;) {
        const p = this.outCount * step;
        const base = this.inCount - 3;
        if (p >= base + 1) break;
        if (p < base) {
          this.outCount++;
          continue;
        }
        const f = p - base;
        const [y0, y1, y2, y3] = this.hist;
        const c1 = 0.5 * (y2 - y0), c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3, c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
        out.push(((c3 * f + c2) * f + c1) * f + y1);
        this.outCount++;
      }
    }
    return Float32Array.from(out);
  }
}

class NativeAudio {
  /** Driver-reported delays of the open device, s. */
  inLatency = 0;
  outLatency = 0;
  sampleRate = 48000;
  onBlock: ((dry: Float32Array, wet: Float32Array, t: number) => void) | null = null;
  /** The rate the page works at (the timeline's); blocks at another rate are converted to it. */
  targetRate = 48000;
  private conv: { dry: Resampler; wet: Resampler; t0: number; seen: number; out: number; rate: number } | null = null;
  onChannels: ((r: NativeChannels) => void) | null = null;

  constructor() {
    J!.backend.addEventListener("audio", (e: { now: number; blocks: { t: number; dry: string; wet: string }[] }) => {
      setClock(e.now);
      for (const b of e.blocks) this.deliver(f32(b.dry), f32(b.wet), b.t);
    });
    J!.backend.addEventListener("channels", (e: NativeChannels & { now: number }) => {
      setClock(e.now);
      this.onChannels?.(e);
    });
  }

  private deliver(dry: Float32Array, wet: Float32Array, t: number) {
    if (this.sampleRate === this.targetRate) {
      this.conv = null;
      return this.onBlock?.(dry, wet, t);
    }
    // A gap or a new device: start over from this block.
    const c = this.conv;
    if (!c || c.rate !== this.sampleRate || Math.abs(c.t0 + c.seen / this.sampleRate - t) > 0.05)
      this.conv = { dry: new Resampler(this.sampleRate, this.targetRate), wet: new Resampler(this.sampleRate, this.targetRate), t0: t, seen: 0, out: 0, rate: this.sampleRate };
    const cv = this.conv!;
    cv.seen += dry.length;
    const d = cv.dry.push(dry), w = cv.wet.push(wet);
    // The interpolation runs two input samples behind; the time of the first output of this batch:
    const at = cv.t0 + cv.out / this.targetRate;
    cv.out += d.length;
    if (d.length) this.onBlock?.(d, w, at);
  }

  /** The audio clock now, s: what the tones are scheduled on and the blocks are stamped with. */
  now() {
    return clockNow + (performance.now() - clockAt) / 1000;
  }

  devices() {
    return call<{ inputs: string[]; outputs: string[]; input: string; output: string }>("audioDevices");
  }

  async open(c: NativeConfig) {
    const r = await call<NativeOpen>("audioOpen", { type: c.type, input: c.input, output: c.output, sampleRate: c.rate, bufferSize: c.buffer, channel: c.channel, outChannel: c.outChannel ?? -1 });
    if (r.ok) {
      setClock(r.now);
      this.inLatency = r.inLatency;
      this.outLatency = r.outLatency;
      this.sampleRate = r.sampleRate;
    }
    return r;
  }

  close() {
    return call("audioClose");
  }

  setup() {
    return call<NativeSetup>("audioSetup");
  }

  /** Opens a link in the person's browser. */
  openUrl(url: string) {
    return call<boolean>("openUrl", url);
  }

  /** The desktop app's own version and what it runs on. */
  info() {
    return call<{ version: string; commit: string; juce: string; os: string }>("appInfo");
  }

  /** The driver's own settings window (ASIO); true if it changed something. */
  panel() {
    return call<boolean>("audioPanel");
  }

  input(o: { mode?: "auto" | number; gain?: number; gate?: boolean; gateMarginDb?: number }) {
    return call("audioInput", o);
  }

  monitor(s: NativeMonitorSettings) {
    return call("monitorSet", s);
  }

  amp(json: string) {
    return call<{ ok: boolean; loudness: number; trimDb: number; expectedRate: number; error: string }>("ampLoad", json);
  }

  tones(list: NativeTone[]) {
    if (list.length) void call("tones", list);
  }

  cancelTones() {
    void call("tonesCancel");
  }
}

/** The native engine, inside the desktop app; null in a browser. */
export const native = J ? new NativeAudio() : null;

/** The app cannot download what the page made: a "Save as" dialog, then the file in parts. "" if cancelled. */
export async function nativeSave(name: string, blob: Blob): Promise<string> {
  const { path } = await call<{ path: string }>("saveAs", name);
  if (!path) return "";
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const CHUNK = 3 << 20; // a multiple of 3: each part is whole base64
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const part = bytes.subarray(i, i + CHUNK);
    let s = "";
    for (let j = 0; j < part.length; j += 0x8000) s += String.fromCharCode(...part.subarray(j, j + 0x8000));
    if (!(await call<boolean>("saveChunk", btoa(s)))) throw new Error("не удалось записать файл");
  }
  return path;
}

// For the development hook's scripts.
if (native) (window as unknown as { __gtNative: NativeAudio }).__gtNative = native;
