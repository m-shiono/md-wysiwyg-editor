/**
 * Minimal deterministic, zero-dependency property-based testing harness.
 * Uses Mulberry32 PRNG for reproducible runs and simple shrinking on failure.
 */
import * as assert from 'assert';

export interface Prng {
  next(): number; // [0, 1)
  int(min: number, max: number): number; // inclusive
  bool(trueProb?: number): boolean;
  pick<T>(items: readonly T[]): T;
}

export function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    bool(trueProb = 0.5): boolean {
      return next() < trueProb;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)];
    },
  };
}

export type Arbitrary<T> = (rng: Prng) => T;

export const arb = {
  int(min: number, max: number): Arbitrary<number> {
    return (rng) => rng.int(min, max);
  },
  bool(trueProb = 0.5): Arbitrary<boolean> {
    return (rng) => rng.bool(trueProb);
  },
  constant<T>(value: T): Arbitrary<T> {
    return () => value;
  },
  oneOf<T>(values: readonly T[]): Arbitrary<T> {
    return (rng) => rng.pick(values);
  },
  choose<T>(arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    return (rng) => rng.pick(arbs)(rng);
  },
  array<T>(item: Arbitrary<T>, minLen: number, maxLen: number): Arbitrary<T[]> {
    return (rng) => {
      const len = rng.int(minLen, maxLen);
      const out: T[] = [];
      for (let i = 0; i < len; i++) {
        out.push(item(rng));
      }
      return out;
    };
  },
  stringFrom(alphabet: string, minLen: number, maxLen: number): Arbitrary<string> {
    return (rng) => {
      const len = rng.int(minLen, maxLen);
      let out = '';
      for (let i = 0; i < len; i++) {
        out += alphabet[rng.int(0, alphabet.length - 1)];
      }
      return out;
    };
  },
  tuple<A, B>(a: Arbitrary<A>, b: Arbitrary<B>): Arbitrary<[A, B]> {
    return (rng) => [a(rng), b(rng)];
  },
};

function shrinkCandidates(value: unknown): unknown[] {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const out: number[] = [];
    if (value !== 0) {
      out.push(0);
      if (Number.isInteger(value)) {
        const seen = new Set<number>([0, value]);
        for (let diff = Math.trunc(Math.abs(value) / 2); diff >= 1; diff = Math.trunc(diff / 2)) {
          const cand = value > 0 ? value - diff : value + diff;
          if (!seen.has(cand)) {
            seen.add(cand);
            out.push(cand);
          }
        }
        const step = value > 0 ? value - 1 : value + 1;
        if (!seen.has(step)) {
          out.push(step);
        }
      } else {
        const half = value / 2;
        if (half !== value && half !== 0) {
          out.push(half);
        }
      }
    }
    return out;
  }
  if (typeof value === 'string') {
    const out: string[] = [];
    if (value.length > 0) {
      out.push('');
      if (value.length > 1) {
        const mid = Math.floor(value.length / 2);
        out.push(value.slice(0, mid), value.slice(mid));
        out.push(value.slice(0, value.length - 1), value.slice(1));
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    if (value.length > 0) {
      out.push([]);
      if (value.length > 1) {
        const mid = Math.floor(value.length / 2);
        out.push(value.slice(0, mid), value.slice(mid));
        out.push(value.slice(0, value.length - 1), value.slice(1));
      }
    }
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const record = value as Record<string, unknown>;
      const out: Record<string, unknown>[] = [];
      for (const key of Object.keys(record)) {
        for (const shrunkField of shrinkCandidates(record[key])) {
          out.push({ ...record, [key]: shrunkField });
        }
      }
      return out;
    }
  }
  return [];
}

function tryShrink<T>(
  initial: T,
  predicate: (value: T) => void,
): { value: T; error: unknown } {
  let best = initial;
  let bestError: unknown;
  try {
    predicate(initial);
  } catch (err) {
    bestError = err;
  }
  for (let round = 0; round < 32; round++) {
    let shrunk = false;
    for (const candidate of shrinkCandidates(best)) {
      try {
        predicate(candidate as T);
      } catch (err) {
        best = candidate as T;
        bestError = err;
        shrunk = true;
        break;
      }
    }
    if (!shrunk) {
      break;
    }
  }
  return { value: best, error: bestError };
}

async function tryShrinkAsync<T>(
  initial: T,
  predicate: (value: T) => Promise<void>,
): Promise<{ value: T; error: unknown }> {
  let best = initial;
  let bestError: unknown;
  try {
    await predicate(initial);
  } catch (err) {
    bestError = err;
  }
  for (let round = 0; round < 32; round++) {
    let shrunk = false;
    for (const candidate of shrinkCandidates(best)) {
      try {
        await predicate(candidate as T);
      } catch (err) {
        best = candidate as T;
        bestError = err;
        shrunk = true;
        break;
      }
    }
    if (!shrunk) {
      break;
    }
  }
  return { value: best, error: bestError };
}

export function assertProperty<T>(
  name: string,
  generator: Arbitrary<T>,
  predicate: (value: T) => void,
  options: { runs?: number; seed?: number } = {},
): void {
  const runs = options.runs ?? 120;
  const seed = options.seed ?? 0x51a7c0de;
  const rng = createPrng(seed);
  for (let i = 0; i < runs; i++) {
    const sample = generator(rng);
    try {
      predicate(sample);
    } catch {
      const shrunk = tryShrink(sample, predicate);
      const detail =
        shrunk.error instanceof Error ? shrunk.error.message : String(shrunk.error);
      assert.fail(
        `Property "${name}" failed (seed=0x${seed.toString(16)}, run=${i}): ${detail}\nCounterexample: ${JSON.stringify(shrunk.value)}`,
      );
    }
  }
}

export async function assertPropertyAsync<T>(
  name: string,
  generator: Arbitrary<T>,
  predicate: (value: T) => Promise<void>,
  options: { runs?: number; seed?: number } = {},
): Promise<void> {
  const runs = options.runs ?? 120;
  const seed = options.seed ?? 0x51a7c0de;
  const rng = createPrng(seed);
  for (let i = 0; i < runs; i++) {
    const sample = generator(rng);
    try {
      await predicate(sample);
    } catch {
      const shrunk = await tryShrinkAsync(sample, predicate);
      const detail =
        shrunk.error instanceof Error ? shrunk.error.message : String(shrunk.error);
      assert.fail(
        `Property "${name}" failed (seed=0x${seed.toString(16)}, run=${i}): ${detail}\nCounterexample: ${JSON.stringify(shrunk.value)}`,
      );
    }
  }
}
