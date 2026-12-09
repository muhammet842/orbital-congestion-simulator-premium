/**
 * One slice of the reference sweep, run in a worker thread by run.mjs.
 *
 * workerData: { tles: [{ noradId, line1, line2 }], startMs, endMs, stepMs,
 *   kFrom, kTo, radiusKm, recordKm, tolMs }
 *
 * For every sample k in [kFrom, kTo] (t_k = startMs + k·stepMs) it finds the
 * pairs within radiusKm at t_k. A pair whose distance at t_k is a discrete
 * minimum (compared with t_{k-1} and t_{k+1}) is refined: its SGP4 distance
 * is minimised on [t_{k-1}, t_{k+1}]. Closest approaches under recordKm that
 * fall in [startMs, endMs] are posted back. Uses satellite.js directly and
 * none of the app's code.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { twoline2satrec } from 'satellite.js';
import { closestApproach, forEachPairWithin, isDiscreteMinimum, satrecEpochMs, stateAt } from './lib.mjs';

const { tles, startMs, endMs, stepMs, kFrom, kTo, radiusKm, recordKm, tolMs } = workerData;
const n = tles.length;
const satrecs = tles.map((t) => twoline2satrec(t.line1, t.line2));
const epochs = satrecs.map(satrecEpochMs);

const stats = {
  samples: 0,
  propagations: 0,
  propagationFailures: 0,
  maxSpeedKmS: 0,
  pairsWithinRadius: 0,
  discreteMinima: 0,
  refineEvaluations: 0,
  minimaAtEdge: 0,
  minimaWithMissingNeighbour: 0,
};

/** Positions of every object at sample k (NaN when SGP4 has none). */
function positionsAt(k) {
  const xyz = new Float64Array(n * 3);
  const t = startMs + k * stepMs;
  for (let i = 0; i < n; i += 1) {
    const s = stateAt(satrecs[i], epochs[i], t);
    stats.propagations += 1;
    if (!s) {
      xyz[i * 3] = NaN;
      stats.propagationFailures += 1;
      continue;
    }
    xyz[i * 3] = s.x;
    xyz[i * 3 + 1] = s.y;
    xyz[i * 3 + 2] = s.z;
    const speed = Math.hypot(s.vx, s.vy, s.vz);
    if (speed > stats.maxSpeedKmS) stats.maxSpeedKmS = speed;
  }
  return xyz;
}

/** Distance between objects i and j in one position buffer (Infinity when either is missing). */
function dist(xyz, i, j) {
  const dx = xyz[j * 3] - xyz[i * 3];
  if (Number.isNaN(dx)) return Infinity;
  return Math.hypot(dx, xyz[j * 3 + 1] - xyz[i * 3 + 1], xyz[j * 3 + 2] - xyz[i * 3 + 2]);
}

function distanceAt(i, j) {
  return (t) => {
    const a = stateAt(satrecs[i], epochs[i], t);
    const b = stateAt(satrecs[j], epochs[j], t);
    stats.refineEvaluations += 2;
    if (!a || !b) return NaN;
    return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  };
}

const events = [];
let prev = positionsAt(kFrom - 1);
let cur = positionsAt(kFrom);
for (let k = kFrom; k <= kTo; k += 1) {
  const next = positionsAt(k + 1);
  const tk = startMs + k * stepMs;
  stats.samples += 1;
  forEachPairWithin(cur, n, radiusKm, (i, j, d2) => {
    stats.pairsWithinRadius += 1;
    const d = Math.sqrt(d2);
    const dPrev = dist(prev, i, j);
    const dNext = dist(next, i, j);
    if (!isDiscreteMinimum(dPrev, d, dNext)) return;
    stats.discreteMinima += 1;
    if (!Number.isFinite(dPrev) || !Number.isFinite(dNext)) stats.minimaWithMissingNeighbour += 1;
    const cpa = closestApproach(distanceAt(i, j), tk - stepMs, tk + stepMs, tolMs);
    if (cpa.atEdge) stats.minimaAtEdge += 1;
    if (!(cpa.distanceKm < recordKm) || cpa.timeMs < startMs || cpa.timeMs > endMs) return;
    const a = stateAt(satrecs[i], epochs[i], cpa.timeMs);
    const b = stateAt(satrecs[j], epochs[j], cpa.timeMs);
    events.push({
      i,
      j,
      timeMs: cpa.timeMs,
      distanceKm: cpa.distanceKm,
      relSpeedKmS: Math.hypot(b.vx - a.vx, b.vy - a.vy, b.vz - a.vz),
      atEdge: cpa.atEdge,
      sampleDistanceKm: d,
    });
  });
  prev = cur;
  cur = next;
  if (k % 500 === 0) parentPort.postMessage({ type: 'progress', k });
}

parentPort.postMessage({ type: 'done', events, stats });
