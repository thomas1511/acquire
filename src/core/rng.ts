/**
 * Small seeded PRNG (mulberry32). The server shuffles the tiles with it, and the market's shares in two-player games
 * come from it, so php/rules.php (lqRng*) must give exactly the same numbers: the state is kept as an unsigned 32-bit
 * integer, and int() uses only integer-exact arithmetic.
 */
export class Rng {
  /** The state: an unsigned 32-bit integer, stored in the game state where it has to survive (State.rng). */
  a: number;

  constructor(seed: number) {
    this.a = seed >>> 0;
  }

  /** The next unsigned 32-bit number. */
  next32(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.a ^ (this.a >>> 15), 1 | this.a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }

  /** An integer from 0 to n - 1 (n up to 2^21, so the product stays exact). */
  int(n: number): number {
    return Math.floor((this.next32() * n) / 4294967296);
  }

  /** A number from 0 to 1, for things that don't have to match the server (the bot). */
  next(): number {
    return this.next32() / 4294967296;
  }
}

export const randomSeed = (): number => 1 + Math.floor(Math.random() * 0x7ffffffe);
