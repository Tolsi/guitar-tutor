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
}
export const NATIVE_DEFAULTS: NativeConfig = { type: "", input: "", output: "", rate: 48000, buffer: 128, channel: -1 };

export interface NativeSetup {
  types: string[];
  type: string;
  inputs: string[];
  outputs: string[];
  input: string;
  output: string;
  inputChannels: string[];
  channel: number;
  sampleRates: number[];
  bufferSizes: number[];
  sampleRate: number;
  bufferSize: number;
  hasControlPanel: boolean;
  /** Inputs and outputs are chosen apart; not so with ASIO, where one device is both. */
  separate: boolean;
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

class NativeAudio {
  /** Driver-reported delays of the open device, s. */
  inLatency = 0;
  outLatency = 0;
  sampleRate = 48000;
  onBlock: ((dry: Float32Array, wet: Float32Array, t: number) => void) | null = null;
  onChannels: ((r: NativeChannels) => void) | null = null;

  constructor() {
    J!.backend.addEventListener("audio", (e: { now: number; blocks: { t: number; dry: string; wet: string }[] }) => {
      setClock(e.now);
      for (const b of e.blocks) this.onBlock?.(f32(b.dry), f32(b.wet), b.t);
    });
    J!.backend.addEventListener("channels", (e: NativeChannels & { now: number }) => {
      setClock(e.now);
      this.onChannels?.(e);
    });
  }

  /** The audio clock now, s: what the tones are scheduled on and the blocks are stamped with. */
  now() {
    return clockNow + (performance.now() - clockAt) / 1000;
  }

  devices() {
    return call<{ inputs: string[]; outputs: string[]; input: string; output: string }>("audioDevices");
  }

  async open(c: NativeConfig) {
    const r = await call<NativeOpen>("audioOpen", { type: c.type, input: c.input, output: c.output, sampleRate: c.rate, bufferSize: c.buffer, channel: c.channel });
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

// For the development hook's scripts.
if (native) (window as unknown as { __gtNative: NativeAudio }).__gtNative = native;
