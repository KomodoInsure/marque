// A seeded generator (mulberry32), so that a failing case can be repeated from its seed.
export function createRandom(seed) {
  let state = seed | 0;
  /** An integer from 0 to n - 1. */
  const below = n => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
  return { below, pick: list => list[below(list.length)] };
}
