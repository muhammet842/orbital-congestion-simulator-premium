/**
 * Close-approach check: the reference sweep's calculations, with no file
 * access. research/conjunction-check/README.md explains the method; run.mjs
 * reads the catalog, runs the app's sweep and this reference, and writes the
 * results.
 *
 * Nothing here uses the app's sweep or closest-approach code: positions come
 * straight from satellite.js's sgp4(), pairs are found with this file's own
 * grid, and the closest approach is found by minimising the SGP4 distance
 * itself (golden-section search), not by a straight-line model.
 */
import { sgp4 } from 'satellite.js';

/** Escape speed at Earth's surface (km/s). No object in a closed orbit moves faster. */
export const EARTH_SURFACE_ESCAPE_KM_S = 11.19;
/** Upper bound on the speed of one object against another: two escape speeds head-on. */
export const MAX_REL_SPEED_KM_S = 2 * EARTH_SURFACE_ESCAPE_KM_S;
/** A position inside the Earth means the elements no longer describe an orbit. */
export const EARTH_RADIUS_KM = 6378.137;
const UNIX_EPOCH_JD = 2440587.5;
const DAY_MS = 86_400_000;

/**
 * Radius that no close approach can escape. If a pair passes within
 * `thresholdKm` at time t*, the sample nearest to t* is at most stepSec/2
 * away, and in that time the pair's separation grows by at most
 * maxRelSpeed × stepSec/2. So at that sample the pair is within
 * thresholdKm + maxRelSpeed × stepSec/2; `marginKm` is added on top.
 */
export function safeRadiusKm({ stepSec, maxRelSpeedKmS = MAX_REL_SPEED_KM_S, thresholdKm, marginKm }) {
  return maxRelSpeedKmS * (stepSec / 2) + thresholdKm + marginKm;
}

const CELL_OFFSET = 32768;
const CELL_BASE = 65536;

/**
 * Packs integer cell coordinates (|c| < 32,768) into one number key. The key
 * stays under 2^48, so it is exact in a double (a larger packing would round
 * and merge cells).
 */
function cellKey(ix, iy, iz) {
  return ((ix + CELL_OFFSET) * CELL_BASE + (iy + CELL_OFFSET)) * CELL_BASE + (iz + CELL_OFFSET);
}

/**
 * Calls onPair(i, j, distanceSq) once for every pair i < j of the `count`
 * points in `xyz` (x, y, z per point; NaN x = no position) that are at most
 * `radiusKm` apart. Uniform grid with cells of `radiusKm`: two points within
 * the radius are always in the same or in touching cells, and all 27 cells
 * around each point are searched, so no pair inside the radius can be missed.
 */
export function forEachPairWithin(xyz, count, radiusKm, onPair) {
  const r2 = radiusKm * radiusKm;
  const grid = new Map();
  const cx = new Int32Array(count);
  const cy = new Int32Array(count);
  const cz = new Int32Array(count);
  for (let i = 0; i < count; i += 1) {
    const x = xyz[i * 3];
    if (Number.isNaN(x)) continue;
    cx[i] = Math.floor(x / radiusKm);
    cy[i] = Math.floor(xyz[i * 3 + 1] / radiusKm);
    cz[i] = Math.floor(xyz[i * 3 + 2] / radiusKm);
    if (Math.max(Math.abs(cx[i]), Math.abs(cy[i]), Math.abs(cz[i])) >= CELL_OFFSET - 1) {
      throw new Error(`point ${i} is too far out for the grid (${x} km)`);
    }
    const key = cellKey(cx[i], cy[i], cz[i]);
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }
  for (let i = 0; i < count; i += 1) {
    const x = xyz[i * 3];
    if (Number.isNaN(x)) continue;
    const y = xyz[i * 3 + 1];
    const z = xyz[i * 3 + 2];
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bucket = grid.get(cellKey(cx[i] + dx, cy[i] + dy, cz[i] + dz));
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const ex = xyz[j * 3] - x;
            const ey = xyz[j * 3 + 1] - y;
            const ez = xyz[j * 3 + 2] - z;
            const d2 = ex * ex + ey * ey + ez * ez;
            if (d2 <= r2) onPair(i, j, d2);
          }
        }
      }
    }
  }
}

const INV_PHI = (Math.sqrt(5) - 1) / 2;

/**
 * Golden-section search for the minimum of f on [a, b], to an interval
 * narrower than `tol`. Returns the lowest point evaluated: { x, fx, evaluations }.
 */
export function goldenMinimize(f, a, b, tol) {
  let lo = a;
  let hi = b;
  let x1 = hi - INV_PHI * (hi - lo);
  let x2 = lo + INV_PHI * (hi - lo);
  let f1 = f(x1);
  let f2 = f(x2);
  let evaluations = 2;
  while (hi - lo > tol) {
    if (f1 <= f2) {
      hi = x2;
      x2 = x1;
      f2 = f1;
      x1 = hi - INV_PHI * (hi - lo);
      f1 = f(x1);
    } else {
      lo = x1;
      x1 = x2;
      f1 = f2;
      x2 = lo + INV_PHI * (hi - lo);
      f2 = f(x2);
    }
    evaluations += 1;
  }
  return f1 <= f2 ? { x: x1, fx: f1, evaluations } : { x: x2, fx: f2, evaluations };
}

/**
 * Sample k is the discrete minimum of a pair's distance when it is no larger
 * than the sample before and smaller than the sample after (the tie rule
 * makes a flat stretch count once). The continuous minimum then lies between
 * the two neighbouring samples.
 */
export function isDiscreteMinimum(dPrev, d, dNext) {
  return d <= dPrev && d < dNext;
}

/** The TLE epoch as a Unix time in milliseconds (fractional). */
export function satrecEpochMs(satrec) {
  return (satrec.jdsatepoch - UNIX_EPOCH_JD) * DAY_MS;
}

/**
 * SGP4 state (TEME, km and km/s) at the Unix time tMs, which may carry
 * fractions of a millisecond (a Date cannot). null when SGP4 fails or the
 * position is inside the Earth.
 */
export function stateAt(satrec, epochMs, tMs) {
  const result = sgp4(satrec, (tMs - epochMs) / 60_000);
  const p = result?.position;
  const v = result?.velocity;
  if (!p || !v || !Number.isFinite(p.x) || !Number.isFinite(v.x)) return null;
  if (Math.hypot(p.x, p.y, p.z) < EARTH_RADIUS_KM) return null;
  return { x: p.x, y: p.y, z: p.z, vx: v.x, vy: v.y, vz: v.z };
}

/**
 * Closest approach of two objects between loMs and hiMs: the SGP4 distance
 * minimised with golden-section search to `tolMs`. distanceAt(tMs) returns
 * the distance in km or NaN. Returns { timeMs, distanceKm, evaluations, atEdge }:
 * atEdge says the minimum is within 2 × tolMs of either end, i.e. the pair
 * may still be closing at the end of the interval.
 */
export function closestApproach(distanceAt, loMs, hiMs, tolMs) {
  const f = (t) => {
    const d = distanceAt(t);
    return Number.isFinite(d) ? d : Infinity;
  };
  const best = goldenMinimize(f, loMs, hiMs, tolMs);
  return {
    timeMs: best.x,
    distanceKm: best.fx,
    evaluations: best.evaluations,
    atEdge: best.x - loMs < 2 * tolMs || hiMs - best.x < 2 * tolMs,
  };
}

/** One key for an unordered NORAD pair: "smaller|larger". */
export function pairKey(noradA, noradB) {
  return noradA < noradB ? `${noradA}|${noradB}` : `${noradB}|${noradA}`;
}

/**
 * One-to-one matching of app events to reference events: the same NORAD
 * pair and CPA times at most `toleranceMs` apart. Each event is used at most
 * once; the closest times are matched first. Events are
 * { noradA, noradB, timeMs, ... }. Returns { matches: [{ ref, app }],
 * unmatchedRef, unmatchedApp }.
 */
export function matchEvents(refEvents, appEvents, toleranceMs) {
  const candidates = [];
  const refByPair = new Map();
  refEvents.forEach((ev, i) => {
    const key = pairKey(ev.noradA, ev.noradB);
    const list = refByPair.get(key) ?? [];
    list.push(i);
    refByPair.set(key, list);
  });
  appEvents.forEach((ev, j) => {
    for (const i of refByPair.get(pairKey(ev.noradA, ev.noradB)) ?? []) {
      const dt = Math.abs(refEvents[i].timeMs - ev.timeMs);
      if (dt <= toleranceMs) candidates.push({ i, j, dt });
    }
  });
  candidates.sort((p, q) => p.dt - q.dt || p.i - q.i || p.j - q.j);
  const refUsed = new Set();
  const appUsed = new Set();
  const matches = [];
  for (const { i, j } of candidates) {
    if (refUsed.has(i) || appUsed.has(j)) continue;
    refUsed.add(i);
    appUsed.add(j);
    matches.push({ ref: refEvents[i], app: appEvents[j] });
  }
  return {
    matches,
    unmatchedRef: refEvents.filter((_, i) => !refUsed.has(i)),
    unmatchedApp: appEvents.filter((_, j) => !appUsed.has(j)),
  };
}

/** Median of a list of numbers (NaN for an empty list). */
export function median(values) {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** One CSV field: quoted when it holds a comma, quote or line break. */
export function csvField(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvLine(values) {
  return values.map(csvField).join(',');
}
