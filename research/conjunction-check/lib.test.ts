import { describe, expect, it } from 'vitest';
import { propagate, twoline2satrec } from 'satellite.js';
import {
  MAX_REL_SPEED_KM_S,
  closestApproach,
  csvLine,
  forEachPairWithin,
  goldenMinimize,
  isDiscreteMinimum,
  matchEvents,
  median,
  pairKey,
  safeRadiusKm,
  satrecEpochMs,
  stateAt,
} from './lib.mjs';

/** Small seeded generator, so every run tests the same points. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('safeRadiusKm', () => {
  it('is the threshold plus the farthest a pair can move in half a step, plus the margin', () => {
    expect(safeRadiusKm({ stepSec: 5, maxRelSpeedKmS: 16, thresholdKm: 3, marginKm: 7 })).toBe(50);
    // The run's values: two surface escape speeds head-on (22.38 km/s), 5 s samples, 5 km margin.
    expect(safeRadiusKm({ stepSec: 5, thresholdKm: 3, marginKm: 5 })).toBeCloseTo(22.38 * 2.5 + 8, 9);
    expect(MAX_REL_SPEED_KM_S).toBeCloseTo(22.38, 9);
  });

  it('catches at its nearest sample every pass under the threshold, even at the top speed', () => {
    const stepSec = 5;
    const radius = safeRadiusKm({ stepSec, thresholdKm: 3, marginKm: 0 });
    const rand = prng(7);
    for (let n = 0; n < 2000; n += 1) {
      // Straight-line pass at the bound speed: miss distance just under 3 km,
      // CPA at a random moment between two samples.
      const miss = 3 * rand();
      const tCpa = stepSec * rand();
      const nearest = Math.round(tCpa / stepSec) * stepSec;
      const separation = Math.hypot(miss, MAX_REL_SPEED_KM_S * (nearest - tCpa));
      expect(separation).toBeLessThanOrEqual(radius);
    }
  });
});

describe('forEachPairWithin', () => {
  function bruteForce(xyz: Float64Array, count: number, radius: number) {
    const pairs = new Set<string>();
    for (let i = 0; i < count; i += 1) {
      if (Number.isNaN(xyz[i * 3])) continue;
      for (let j = i + 1; j < count; j += 1) {
        if (Number.isNaN(xyz[j * 3])) continue;
        const d = Math.hypot(xyz[j * 3] - xyz[i * 3], xyz[j * 3 + 1] - xyz[i * 3 + 1], xyz[j * 3 + 2] - xyz[i * 3 + 2]);
        if (d <= radius) pairs.add(`${i}|${j}`);
      }
    }
    return pairs;
  }
  function grid(xyz: Float64Array, count: number, radius: number) {
    const pairs = new Set<string>();
    let calls = 0;
    forEachPairWithin(xyz, count, radius, (i: number, j: number, d2: number) => {
      calls += 1;
      expect(i).toBeLessThan(j);
      expect(d2).toBeLessThanOrEqual(radius * radius);
      pairs.add(`${i}|${j}`);
    });
    expect(calls).toBe(pairs.size); // every pair reported once
    return pairs;
  }

  it('finds exactly the pairs a brute-force search finds (orbit-like shell with clusters)', () => {
    const rand = prng(42);
    const count = 3000;
    const xyz = new Float64Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      if (i % 3 === 0 && i > 0) {
        // Clusters: a close neighbour of the previous point, often across a cell boundary.
        for (let c = 0; c < 3; c += 1) xyz[i * 3 + c] = xyz[(i - 1) * 3 + c] + (rand() - 0.5) * 140;
        continue;
      }
      // Points on a 6,700–8,400 km shell, on both sides of every axis (negative cells).
      const u = rand() * 2 - 1;
      const phi = rand() * 2 * Math.PI;
      const r = 6700 + rand() * 1700;
      const s = Math.sqrt(1 - u * u);
      xyz[i * 3] = r * s * Math.cos(phi);
      xyz[i * 3 + 1] = r * s * Math.sin(phi);
      xyz[i * 3 + 2] = r * u;
    }
    const radius = 64;
    const expected = bruteForce(xyz, count, radius);
    expect(expected.size).toBeGreaterThan(300);
    expect(grid(xyz, count, radius)).toEqual(expected);
  });

  it('keeps pairs exactly at the radius and across cell edges, and skips missing positions', () => {
    const radius = 50;
    // 0–1: exactly 50 km apart along x, on both sides of the x = 0 cell edge.
    // 2–3: 49.999 km apart diagonally, two cells apart in index on no axis.
    // 4: missing (NaN). 5–6: 50.001 km apart (outside).
    const pts = [
      [-25, 10, 10],
      [25, 10, 10],
      [99.99, 99.99, 99.99],
      [99.99 + 49.999 / Math.sqrt(3), 99.99 + 49.999 / Math.sqrt(3), 99.99 + 49.999 / Math.sqrt(3)],
      [NaN, 0, 0],
      [1000, 0, 0],
      [1050.001, 0, 0],
    ];
    const xyz = new Float64Array(pts.flat());
    const found = grid(xyz, pts.length, radius);
    expect(found).toEqual(new Set(['0|1', '2|3']));
    expect(found).toEqual(bruteForce(xyz, pts.length, radius));
  });
});

describe('goldenMinimize and closestApproach', () => {
  it('finds the closest approach of two straight-line paths (analytic CPA) to 1 µs and 1 mm', () => {
    // A: p(t) = (7000, 0, 0) + (0, 7.5, 0)·t;  B: q(t) = (7000, 30, 0.8) + (0, -7.4, 1.1)·t (t in s).
    // Relative motion r = (0, 30, 0.8) + (0, -14.9, 1.1)·t; CPA where r·v = 0.
    const r0 = [0, 30, 0.8];
    const v = [0, -14.9, 1.1];
    const tStar = -(r0[1] * v[1] + r0[2] * v[2]) / (v[1] ** 2 + v[2] ** 2);
    const dStar = Math.hypot(r0[1] + v[1] * tStar, r0[2] + v[2] * tStar);
    const distanceAt = (tMs: number) => {
      const t = tMs / 1000;
      return Math.hypot(r0[0] + v[0] * t, r0[1] + v[1] * t, r0[2] + v[2] * t);
    };
    const cpa = closestApproach(distanceAt, -5000, 5000, 0.001);
    expect(Math.abs(cpa.timeMs - tStar * 1000)).toBeLessThan(0.001);
    expect(Math.abs(cpa.distanceKm - dStar)).toBeLessThan(1e-6);
    expect(cpa.atEdge).toBe(false);
  });

  it('finds the closest approach of two curved (circular) paths crossing head-on', () => {
    // A and B circle the z axis in opposite directions at radius R, B 1.2 km higher.
    // Their angle apart is 2ωt − φ0, so they are closest at t* = φ0 / 2ω, exactly 1.2 km apart.
    const R = 6900;
    const omega = 7.6 / R; // rad/s
    const phi0 = 0.004;
    const h = 1.2;
    const distanceAt = (tMs: number) => {
      const t = tMs / 1000;
      const a = omega * t;
      const b = -omega * t + phi0;
      return Math.hypot(R * Math.cos(a) - R * Math.cos(b), R * Math.sin(a) - R * Math.sin(b), h);
    };
    const tStar = phi0 / (2 * omega);
    const cpa = closestApproach(distanceAt, 0, 5000, 0.001);
    expect(Math.abs(cpa.timeMs - tStar * 1000)).toBeLessThan(0.001);
    expect(Math.abs(cpa.distanceKm - h)).toBeLessThan(1e-6);
  });

  it('reports a minimum at the end of the interval as atEdge', () => {
    const cpa = closestApproach((t: number) => 10 - t / 1000, 0, 5000, 0.001);
    expect(cpa.atEdge).toBe(true);
  });

  it('stops once the interval is narrower than the tolerance', () => {
    const { x, evaluations } = goldenMinimize((t: number) => (t - 1) ** 2, -10, 10, 1e-6);
    expect(Math.abs(x - 1)).toBeLessThan(1e-6);
    expect(evaluations).toBeLessThan(50);
  });
});

describe('isDiscreteMinimum', () => {
  it('needs the sample to be no larger than the one before and smaller than the one after', () => {
    expect(isDiscreteMinimum(5, 2, 4)).toBe(true);
    expect(isDiscreteMinimum(2, 2, 4)).toBe(true); // flat then rising: counted at the later sample
    expect(isDiscreteMinimum(5, 2, 2)).toBe(false); // flat after: counted at the next sample instead
    expect(isDiscreteMinimum(1, 2, 4)).toBe(false);
    expect(isDiscreteMinimum(Infinity, 2, 4)).toBe(true); // missing neighbour counts as far away
  });
});

describe('stateAt', () => {
  const ISS = {
    line1: '1 25544U 98067A   26285.85396186  .00006018  00000+0  11791-3 0  9995',
    line2: '2 25544  51.6314  77.7958 0006705 255.2292 104.7953 15.48843879589996',
  };

  it('gives the same position as satellite.js propagate() at a whole millisecond', () => {
    const satrec = twoline2satrec(ISS.line1, ISS.line2);
    const t = Date.parse('2026-10-13T00:00:00.123Z');
    const s = stateAt(satrec, satrecEpochMs(satrec), t);
    const p = propagate(satrec, new Date(t));
    const pos = p!.position as { x: number; y: number; z: number };
    expect(Math.hypot(s!.x - pos.x, s!.y - pos.y, s!.z - pos.z)).toBeLessThan(1e-3); // under 1 m
  });

  it('takes fractions of a millisecond', () => {
    const satrec = twoline2satrec(ISS.line1, ISS.line2);
    const epochMs = satrecEpochMs(satrec);
    const t = Date.parse('2026-10-13T00:00:00Z');
    const a = stateAt(satrec, epochMs, t)!;
    const b = stateAt(satrec, epochMs, t + 0.5)!;
    // ~7.7 km/s × 0.5 ms ≈ 3.8 m
    expect(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) * 1000).toBeCloseTo(3.8, 0);
  });
});

describe('matchEvents', () => {
  const ref = (a: number, b: number, t: number) => ({ noradA: a, noradB: b, timeMs: t });

  it('matches the same pair, in either order, within the tolerance (inclusive)', () => {
    const r = [ref(1, 2, 0), ref(3, 4, 0), ref(5, 6, 0)];
    const a = [ref(2, 1, 60_000), ref(3, 4, 60_001), ref(5, 7, 0)];
    const { matches, unmatchedRef, unmatchedApp } = matchEvents(r, a, 60_000);
    expect(matches).toEqual([{ ref: r[0], app: a[0] }]);
    expect(unmatchedRef).toEqual([r[1], r[2]]);
    expect(unmatchedApp).toEqual([a[1], a[2]]);
  });

  it('uses each event once and pairs the closest times first', () => {
    const r = [ref(1, 2, 0), ref(1, 2, 50_000)];
    const a = [ref(1, 2, 45_000)];
    const { matches, unmatchedRef } = matchEvents(r, a, 60_000);
    expect(matches).toEqual([{ ref: r[1], app: a[0] }]);
    expect(unmatchedRef).toEqual([r[0]]);
  });

  it('never matches two passes of the same pair to one event', () => {
    const r = [ref(1, 2, 0)];
    const a = [ref(1, 2, 10), ref(1, 2, -10)];
    const { matches, unmatchedApp } = matchEvents(r, a, 60_000);
    expect(matches).toHaveLength(1);
    expect(unmatchedApp).toHaveLength(1);
  });
});

describe('helpers', () => {
  it('pairKey ignores order', () => {
    expect(pairKey(9, 3)).toBe(pairKey(3, 9));
  });
  it('median', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(Number.isNaN(median([]))).toBe(true);
  });
  it('csvLine quotes fields with commas and quotes', () => {
    expect(csvLine(['a', 'b,c', 'd"e', 1])).toBe('a,"b,c","d""e",1');
  });
});
