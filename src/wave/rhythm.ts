// Rhythm of picked notes against the metronome grid: each pattern is two beats of eighths, "1 и 2 и".

/** Per eighth: "x" a note starts, "-" the previous note goes on, "." a rest. */
export const PATTERNS = ["xxxx", "x-xx", "xxx-", "x--x", "xx--", ".xxx", ".x.x", ".xx."] as const;

/** Eighths in a pattern. */
const LEN = 4;

export type RhythmKind = "ok" | "early" | "late" | "extra";
export interface RhythmHit {
  /** Eighth of the timeline the note is nearest to. */
  slot: number;
  /** From that eighth, s (negative: early). */
  offset: number;
  kind: RhythmKind;
}

export const slotHit = (pattern: string, slot: number) => pattern[((slot % LEN) + LEN) % LEN] === "x";

/** How the eighth is counted in a 4/4 bar: "1", "1 и", … "4 и". */
export function slotName(slot: number) {
  const beat = (Math.floor(slot / 2) % 4 + 4) % 4 + 1;
  return slot % 2 ? `${beat} и` : String(beat);
}

/**
 * Judges note starts (timeline seconds, ascending) against the pattern repeated from the start of the timeline.
 * A note goes to its nearest eighth: on a rest or a held eighth, or on one already taken, it is extra; else it is
 * on time within `tol` s, or early or late. The pattern's eighths from the first note to `until` that no note
 * took are missed; an eighth is missed once `until` is half an eighth past it.
 */
export function judgeRhythm(starts: number[], step: number, pattern: string, tol: number, until: number) {
  const hits: RhythmHit[] = [];
  const taken = new Set<number>();
  for (const t of starts) {
    const slot = Math.round(t / step);
    const offset = t - slot * step;
    let kind: RhythmKind;
    if (!slotHit(pattern, slot) || taken.has(slot)) kind = "extra";
    else {
      taken.add(slot);
      kind = Math.abs(offset) <= tol ? "ok" : offset < 0 ? "early" : "late";
    }
    hits.push({ slot, offset, kind });
  }
  const missed: number[] = [];
  if (starts.length) {
    const last = Math.floor(until / step - 0.5 + 1e-9);
    for (let s = Math.round(starts[0] / step); s <= last; s++) if (slotHit(pattern, s) && !taken.has(s)) missed.push(s);
  }
  return { hits, missed };
}
