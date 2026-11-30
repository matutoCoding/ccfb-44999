/** 可播种的确定性随机数（mulberry32 + 一维值噪声），保证测试洞穴可复现 */
export class Rng {
  private state: number;

  constructor(seed = 1337) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state |= 0;
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }

  int(lo: number, hi: number): number {
    return Math.floor(this.range(lo, hi + 1));
  }

  pick<T>(arr: T[]): T {
    return arr[Math.floor(this.next() * arr.length)];
  }
}

/** 平滑一维值噪声（周期可重复） */
export class ValueNoise1D {
  private table: number[];

  constructor(readonly rng: Rng, count = 256) {
    this.table = Array.from({ length: count }, () => rng.next());
  }

  private smooth(t: number): number {
    return t * t * (3 - 2 * t);
  }

  /** x 任意实数，输出 0-1 */
  sample(x: number): number {
    const n = this.table.length;
    const i = Math.floor(x);
    const f = x - i;
    const a = this.table[((i % n) + n) % n];
    const b = this.table[(((i + 1) % n) + n) % n];
    return a + (b - a) * this.smooth(f);
  }

  /** 多倍频叠加 */
  fbm(x: number, octaves = 4): number {
    let amp = 0.5,
      freq = 1,
      sum = 0,
      norm = 0;
    for (let o = 0; o < octaves; o++) {
      sum += this.sample(x * freq) * amp;
      norm += amp;
      amp *= 0.5;
      freq *= 2;
    }
    return sum / norm;
  }
}
