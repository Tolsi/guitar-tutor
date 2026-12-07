// How loud each played note is, and how that compares with the notes played around it.

export interface LoudNote {
  /** Seconds in the take. */
  start: number;
  end: number;
  /** Level at the note's loudest moment, dBFS. */
  db: number;
  /** Median level of the neighbours, or null when the note has none. */
  around: number | null;
  /** How much louder than that (dB). */
  diff: number | null;
  /** Enough neighbours on the same string to tell which note is the uneven one. */
  comparable: boolean;
  /** dB off the median of all the take's notes it is compared with, when there are enough of them. */
  offTake: number | null;
}

export interface LoudInput {
  start: number;
  end: number;
  db: number;
  /** Only notes of the same string are compared; null: unknown (no pitch), compared with notes of any string. Leave out to compare all. */
  string?: number | null;
}

/** Neighbours: this many nearest notes (of the string), before or after… */
const NEAR = 4;
/** …starting within this many seconds: over a longer pause the level is not comparable. */
const MAX_GAP_S = 5;

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** With fewer neighbours one uneven note sways the median of the others, and there is no telling which of the notes is off. */
const MIN_NEAR = 3;
/** The take's median level counts from this many notes. */
const MIN_TAKE = 6;

/** `notes` in order of start. */
export function loudness(notes: LoudInput[]): LoudNote[] {
  const groups = new Map<number | undefined, LoudInput[]>();
  for (const n of notes) {
    if (n.string === null) continue;
    const g = groups.get(n.string);
    if (g) g.push(n);
    else groups.set(n.string, [n]);
  }
  const near = new Map<LoudInput, number[]>();
  const whole = new Map<LoudInput, number>();
  const neighbours = (g: LoudInput[], n: LoudInput, i: number) => {
    const a: number[] = [];
    // Outwards from the note, the nearer side first.
    for (let l = i - 1, r = i + 1; a.length < NEAR; ) {
      const dl = l >= 0 ? n.start - g[l].start : Infinity;
      const dr = r < g.length ? g[r].start - n.start : Infinity;
      if (Math.min(dl, dr) > MAX_GAP_S) break;
      a.push(g[dl <= dr ? l-- : r++].db);
    }
    return a;
  };
  for (const g of groups.values()) {
    const m = g.length >= MIN_TAKE ? median(g.map((x) => x.db)) : NaN;
    g.forEach((n, i) => {
      near.set(n, neighbours(g, n, i));
      if (m === m) whole.set(n, m);
    });
  }
  // A note without a pitch (a thud, a weak hit), or alone on its string, is compared with the notes around
  // it on any string.
  const all = notes.filter((n) => n.string !== null);
  const mAll = all.length >= MIN_TAKE ? median(all.map((x) => x.db)) : NaN;
  notes.forEach((n) => {
    if (n.string !== null && (near.get(n)?.length ?? 0) >= MIN_NEAR) return;
    const others = all.filter((x) => x !== n);
    const i = others.findIndex((x) => x.start > n.start);
    const at = i < 0 ? others.length : i;
    near.set(n, neighbours([...others.slice(0, at), n, ...others.slice(at)], n, at));
    if (mAll === mAll) whole.set(n, mAll);
  });
  return notes.map((n) => {
    const a = near.get(n) ?? [];
    const around = a.length ? median(a) : null;
    const w = whole.get(n);
    return {
      start: n.start,
      end: n.end,
      db: n.db,
      around,
      diff: around === null ? null : n.db - around,
      comparable: n.string !== undefined && a.length >= MIN_NEAR,
      offTake: w === undefined ? null : n.db - w,
    };
  });
}

export interface LoudSummary {
  median: number;
  /** From the quietest to the loudest note, dB. */
  range: number;
}

export const loudSummary = (notes: LoudNote[]): LoudSummary | null => {
  if (!notes.length) return null;
  const db = notes.map((n) => n.db);
  return { median: median(db), range: db.reduce((a, b) => Math.max(a, b)) - db.reduce((a, b) => Math.min(a, b)) };
};
