/**
 * Close-approach check: how many of the pairs passing within 3 km in 24 hours
 * the app's sweep finds, measured against an independent reference sweep.
 * research/conjunction-check/README.md explains the method.
 *
 * Usage: npm run research:conjunction-check [-- --archive <folder>] [--workers 14]
 *
 * The catalog is the archive file tle-2026-11-03.3le.gz; its categories and
 * fetch time come from data/catalog-2026-11-03.json. The objects are built
 * with the app's own createTrackedObjects, and the app's sweep
 * (UpcomingConjunctionSweep, the class findUpcomingConjunctions runs) is
 * imported unchanged. The reference sweep (reference-worker.mjs, lib.mjs)
 * uses satellite.js directly.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { twoline2satrec } from 'satellite.js';
import { createTrackedObjects, prepareCatalog } from '../../src/data/tleLoader.ts';
import { propagateState } from '../../src/orbital/propagator.ts';
import { deduplicatePhysicalConjunctions } from '../../src/orbital/conjunction/alerts.ts';
import { isScreenable, sharesOrbitData } from '../../src/orbital/conjunction/screening.ts';
import { MAX_STORED_ALERTS, THRESHOLD_KM } from '../../src/orbital/conjunction/settings.ts';
import {
  UPCOMING_HORIZON_MS,
  UPCOMING_SCREEN_KM,
  UpcomingConjunctionSweep,
  linearClosestApproach,
  solveClosestApproach,
  upcomingDetectionRadiusKm,
} from '../../src/orbital/conjunction/upcomingSweep.ts';
import { CROSSING_MIN_REL_VELOCITY_KM_S, isCoOrbitingPair } from '../../src/orbital/conjunction/verification.ts';
import {
  MAX_REL_SPEED_KM_S,
  closestApproach,
  csvLine,
  matchEvents,
  median,
  pairKey,
  safeRadiusKm,
  satrecEpochMs,
  stateAt,
} from './lib.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..', '..');
const REPO = 'muhammet842/orbital-congestion-simulator-premium';
export const NOTE =
  "The reference uses the same TLEs and SGP4, so this measures what the app's shortcuts miss, not the true accuracy of the predictions.";

export const PARAMS = {
  archiveFile: 'tle-2026-11-03.3le.gz',
  catalogMeta: 'data/catalog-2026-11-03.json',
  start: '2026-11-03T12:00:00Z',
  horizonMs: UPCOMING_HORIZON_MS,
  appStepsSec: [60, 30, 10],
  thresholdKm: THRESHOLD_KM,
  reference: {
    stepSec: 5,
    maxRelSpeedKmS: MAX_REL_SPEED_KM_S,
    marginKm: 5,
    /** Golden-section search stops when the time interval is narrower than this (1 µs). */
    toleranceMs: 0.001,
    /** Events up to this distance are kept, so passes just over 3 km can be told apart. */
    recordKm: 3.05,
  },
  matchToleranceMs: 60_000,
  nearThresholdKm: [2.95, 3.05],
};

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const iso = (ms) => new Date(Math.round(ms)).toISOString();
const fixed = (x, digits) => (Number.isFinite(x) ? x.toFixed(digits) : '');

async function loadArchive(dir) {
  const path = join(dir, PARAMS.archiveFile);
  if (!existsSync(path)) {
    console.log(`${path} missing; downloading it from the tle-archive release.`);
    const res = await fetch(`https://github.com/${REPO}/releases/download/tle-archive/${PARAMS.archiveFile}`);
    if (!res.ok) throw new Error(`${PARAMS.archiveFile}: HTTP ${res.status}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path, Buffer.from(await res.arrayBuffer()));
  }
  return readFile(path);
}

/** Objects of a 3LE text: [{ name, noradId, line1, line2 }] (as research/tle-age/lib.mjs reads them). */
function parseThreeLine(text) {
  const lines = text.split(/\r?\n/);
  const objects = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    const [name, line1, line2] = [lines[i], lines[i + 1], lines[i + 2]];
    if (!line1?.startsWith('1 ') || !line2?.startsWith('2 ')) continue;
    objects.push({ name: name.trim(), noradId: Number(line1.slice(2, 7)), line1, line2 });
  }
  return objects;
}

/** The app's sweep at one sample step, with the full list it holds before the 30-alert cut. */
function runAppSweep(objects, startMs, stepSec) {
  const t0 = performance.now();
  // Same calls as findUpcomingConjunctions(objects, start, 24 h, step), kept
  // apart so the uncut list (bestByPair) can be read afterwards.
  const sweep = new UpcomingConjunctionSweep(objects, startMs, PARAMS.horizonMs, stepSec * 1000);
  let samples = 0;
  for (let r = sweep.step(); r !== 'done'; r = sweep.step()) {
    if (r === 'sample-done' && ++samples % 240 === 0) {
      console.log(`  app ${stepSec} s: ${samples} samples, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
    }
  }
  const snapshot = sweep.snapshot();
  const runtimeSec = (performance.now() - t0) / 1000;
  // `private` in TypeScript is not enforced at run time; the field is read, not changed.
  const raw = Array.from(sweep.bestByPair.values());
  const deduplicated = deduplicatePhysicalConjunctions(raw, objects);
  return { stepSec, runtimeSec, raw, deduplicated, snapshot };
}

async function runReference(tles, startMs, workers) {
  const p = PARAMS.reference;
  const stepMs = p.stepSec * 1000;
  const radiusKm = safeRadiusKm({
    stepSec: p.stepSec,
    maxRelSpeedKmS: p.maxRelSpeedKmS,
    thresholdKm: PARAMS.thresholdKm,
    marginKm: p.marginKm,
  });
  const lastK = PARAMS.horizonMs / stepMs;
  const t0 = performance.now();
  const chunk = Math.ceil((lastK + 1) / workers);
  const jobs = [];
  for (let w = 0; w < workers; w += 1) {
    const kFrom = w * chunk;
    const kTo = Math.min(lastK, kFrom + chunk - 1);
    if (kFrom > kTo) break;
    jobs.push(
      new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./reference-worker.mjs', import.meta.url), {
          workerData: {
            tles,
            startMs,
            endMs: startMs + PARAMS.horizonMs,
            stepMs,
            kFrom,
            kTo,
            radiusKm,
            recordKm: p.recordKm,
            tolMs: p.toleranceMs,
          },
        });
        worker.on('message', (m) => {
          if (m.type === 'progress' && w === 0) {
            console.log(`  reference: worker 0 at sample ${m.k - kFrom}/${kTo - kFrom + 1}, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
          }
          if (m.type === 'done') resolve(m);
        });
        worker.on('error', reject);
        worker.on('exit', (code) => code !== 0 && reject(new Error(`worker ${w} exited with ${code}`)));
      }),
    );
  }
  const parts = await Promise.all(jobs);
  const runtimeSec = (performance.now() - t0) / 1000;
  const stats = {};
  for (const part of parts) {
    for (const [k, v] of Object.entries(part.stats)) {
      stats[k] = k === 'maxSpeedKmS' ? Math.max(stats[k] ?? 0, v) : (stats[k] ?? 0) + v;
    }
  }
  // A closest approach is attributed to the one sample that is its discrete
  // minimum, so slices cannot overlap; this only guards against it.
  const byPair = new Map();
  let duplicatesMerged = 0;
  const events = [];
  for (const ev of parts.flatMap((part) => part.events).sort((a, b) => a.timeMs - b.timeMs)) {
    const key = `${ev.i}|${ev.j}`;
    const list = byPair.get(key) ?? [];
    if (list.some((o) => Math.abs(o.timeMs - ev.timeMs) < 1)) {
      duplicatesMerged += 1;
      continue;
    }
    list.push(ev);
    byPair.set(key, list);
    events.push(ev);
  }
  return { events, stats: { ...stats, duplicatesMerged }, runtimeSec, radiusKm, workers: parts.length };
}

/**
 * Marks reference events the app leaves out by design, in the order the app
 * applies its rules: shared orbit data and co-orbiting pairs (dropped when a
 * candidate is recorded), then one event per pair (bestByPair keeps the
 * closest), then the physical de-duplication of the snapshot. Uses the app's
 * own rules (sharesOrbitData, isCoOrbitingPair, deduplicatePhysicalConjunctions).
 */
function flagDesignExclusions(refEvents, objects) {
  for (const ev of refEvents) {
    ev.flags = [];
    if (ev.distanceKm >= PARAMS.thresholdKm) continue;
    if (sharesOrbitData(objects[ev.indexA], objects[ev.indexB])) ev.flags.push('shares-orbit-data');
    if (isCoOrbitingPair(ev.relSpeedKmS)) ev.flags.push('co-orbiting');
  }
  const below = refEvents.filter((ev) => ev.distanceKm < PARAMS.thresholdKm && ev.flags.length === 0);
  const closestByPair = new Map();
  for (const ev of below) {
    const key = pairKey(ev.noradA, ev.noradB);
    const best = closestByPair.get(key);
    if (!best || ev.distanceKm < best.distanceKm) closestByPair.set(key, ev);
  }
  for (const ev of below) if (closestByPair.get(pairKey(ev.noradA, ev.noradB)) !== ev) ev.flags.push('pair-keeps-closest-only');
  const survivors = [...closestByPair.values()];
  const asAppEvents = survivors.map((ev) => ({
    objectA: objects[ev.indexA].name,
    objectB: objects[ev.indexB].name,
    noradIdA: ev.noradA,
    noradIdB: ev.noradB,
    indexA: ev.indexA,
    indexB: ev.indexB,
    distanceKm: ev.distanceKm,
    relativeVelocityKmS: ev.relSpeedKmS,
    time: new Date(Math.round(ev.timeMs)),
    midpointScene: { x: 0, y: 0, z: 0 },
    ref: ev,
  }));
  const kept = new Set(deduplicatePhysicalConjunctions(asAppEvents, objects).map((e) => e.ref));
  for (const ev of survivors) if (!kept.has(ev)) ev.flags.push('removed-by-deduplication');
}

/**
 * Why the app's sweep at `stepSec` did not list a reference event: the
 * app's own steps replayed for that pair at the samples around its CPA.
 */
function diagnoseMiss(ev, objects, startMs, stepSec, appEventsOfPair) {
  const notes = [];
  if (ev.flags.length) notes.push(`excluded by design: ${ev.flags.join('+')}`);
  const other = appEventsOfPair.filter((a) => Math.abs(a.time.getTime() - ev.timeMs) > PARAMS.matchToleranceMs);
  if (other.length) {
    notes.push(
      `app lists this pair at ${other.map((a) => `${a.time.toISOString()} (${a.distanceKm.toFixed(3)} km)`).join(', ')} instead`,
    );
  }
  const stepMs = stepSec * 1000;
  const radius = upcomingDetectionRadiusKm(stepMs);
  const satA = objects[ev.indexA].satrec;
  const satB = objects[ev.indexB].satrec;
  const m0 = Math.round((ev.timeMs - startMs) / stepMs);
  for (const m of [m0 - 1, m0, m0 + 1]) {
    const tm = startMs + m * stepMs;
    const a = propagateState(satA, new Date(tm));
    const b = propagateState(satB, new Date(tm));
    if (!a || !b) {
      notes.push(`sample ${iso(tm)}: app propagation failed`);
      continue;
    }
    const r = {
      x: b.positionEci.x - a.positionEci.x,
      y: b.positionEci.y - a.positionEci.y,
      z: b.positionEci.z - a.positionEci.z,
    };
    const v = {
      x: b.velocityEci.x - a.velocityEci.x,
      y: b.velocityEci.y - a.velocityEci.y,
      z: b.velocityEci.z - a.velocityEci.z,
    };
    const range = Math.hypot(r.x, r.y, r.z);
    const w = Math.hypot(v.x, v.y, v.z);
    const { tauSec, missKm } = linearClosestApproach(r, v);
    const parts = [`sample ${iso(tm)}: range ${range.toFixed(2)} km`];
    if (range > radius) parts.push(`outside ${radius} km net`);
    else if (w < CROSSING_MIN_REL_VELOCITY_KM_S) parts.push('co-orbiting at sample');
    else if (Math.abs(tauSec) > stepSec / 2) parts.push(`linear CPA ${tauSec.toFixed(4)} s away (outside ±${stepSec / 2} s)`);
    else if (missKm > UPCOMING_SCREEN_KM) parts.push(`linear miss ${missKm.toFixed(2)} km > ${UPCOMING_SCREEN_KM} km screen`);
    else {
      const cpa = solveClosestApproach(satA, satB, tm + tauSec * 1000);
      parts.push(`linear miss ${missKm.toFixed(2)} km passes screen`);
      if (!cpa) parts.push('refine failed');
      else {
        parts.push(`refine -> ${iso(cpa.timeMs)} at ${cpa.distanceKm.toFixed(3)} km`);
        if (cpa.distanceKm > PARAMS.thresholdKm) parts.push('over threshold after refine');
      }
    }
    notes.push(parts.join(', '));
  }
  return notes.join('; ');
}

/** Reference distance near an app event the reference did not list. */
function referenceDistanceNear(app, satrecs) {
  const a = satrecs.get(app.noradIdA);
  const b = satrecs.get(app.noradIdB);
  const t = app.time.getTime();
  const cpa = closestApproach(
    (tm) => {
      const sa = stateAt(a.satrec, a.epochMs, tm);
      const sb = stateAt(b.satrec, b.epochMs, tm);
      return sa && sb ? Math.hypot(sb.x - sa.x, sb.y - sa.y, sb.z - sa.z) : NaN;
    },
    t - 5000,
    t + 5000,
    PARAMS.reference.toleranceMs,
  );
  return cpa;
}

function compare(app, refEvents, objects, startMs, satrecs) {
  const appEvents = app.deduplicated.map((e) => ({
    noradA: e.noradIdA,
    noradB: e.noradIdB,
    timeMs: e.time.getTime(),
    distanceKm: e.distanceKm,
    event: e,
  }));
  const { matches, unmatchedRef, unmatchedApp } = matchEvents(refEvents, appEvents, PARAMS.matchToleranceMs);
  const captured = matches.filter((m) => m.ref.distanceKm < PARAMS.thresholdKm);
  const matchedOverThreshold = matches.filter((m) => m.ref.distanceKm >= PARAMS.thresholdKm);
  const missed = unmatchedRef.filter((ev) => ev.distanceKm < PARAMS.thresholdKm);
  const appByPair = new Map();
  for (const e of app.deduplicated) {
    const key = pairKey(e.noradIdA, e.noradIdB);
    appByPair.set(key, [...(appByPair.get(key) ?? []), e]);
  }
  const missedRows = missed.map((ev) => ({
    ev,
    kind: ev.flags.length ? 'by-design' : 'other',
    diagnosis: diagnoseMiss(ev, objects, startMs, app.stepSec, appByPair.get(pairKey(ev.noradA, ev.noradB)) ?? []),
  }));
  const extra = [
    ...matchedOverThreshold.map((m) => ({ app: m.app, note: `reference CPA ${m.ref.distanceKm.toFixed(4)} km (not under 3 km)` })),
    ...unmatchedApp.map((a) => {
      const cpa = referenceDistanceNear(a.event, satrecs);
      return {
        app: a,
        note: `no reference event within ±${PARAMS.matchToleranceMs / 1000} s; reference minimum within ±5 s of app time: ${cpa.distanceKm.toFixed(4)} km at ${iso(cpa.timeMs)}`,
      };
    }),
  ];
  const dDist = captured.map((m) => Math.abs(m.app.distanceKm - m.ref.distanceKm) * 1000);
  const dTime = captured.map((m) => Math.abs(m.app.timeMs - m.ref.timeMs));
  const [lo, hi] = PARAMS.nearThresholdKm;
  const near = (d) => d >= lo && d < hi;
  const matchedApp = new Map(matches.map((m) => [m.app, m.ref]));
  const refBelow = refEvents.filter((ev) => ev.distanceKm < PARAMS.thresholdKm);
  return {
    captured,
    missedRows,
    extra,
    summary: {
      scan: `app-${app.stepSec}s`,
      sample_step_s: app.stepSec,
      runtime_s: app.runtimeSec.toFixed(1),
      app_events_before_dedup: app.raw.length,
      app_events_after_dedup: app.deduplicated.length,
      app_alerts_stored: app.snapshot.alerts.length,
      app_hidden_count: app.snapshot.hiddenCount,
      reference_events_below_3km: refBelow.length,
      captured: captured.length,
      missed: missed.length,
      missed_by_design: missedRows.filter((r) => r.kind === 'by-design').length,
      missed_other: missedRows.filter((r) => r.kind === 'other').length,
      extra: extra.length,
      distance_diff_median_m: fixed(median(dDist), 3),
      distance_diff_max_m: fixed(Math.max(...dDist), 3),
      time_diff_median_ms: fixed(median(dTime), 3),
      time_diff_max_ms: fixed(Math.max(...dTime), 3),
      near_threshold_reference: refEvents.filter((ev) => near(ev.distanceKm)).length,
      near_threshold_reference_matched: refEvents.filter((ev) => near(ev.distanceKm) && matches.some((m) => m.ref === ev)).length,
      near_threshold_app: appEvents.filter((a) => near(a.distanceKm)).length,
      near_threshold_app_matched_below_3km: appEvents.filter(
        (a) => near(a.distanceKm) && (matchedApp.get(a)?.distanceKm ?? Infinity) < PARAMS.thresholdKm,
      ).length,
    },
  };
}

function gitInfo() {
  const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
  return {
    commit: git('rev-parse', 'HEAD'),
    commitSubject: git('log', '-1', '--format=%s'),
    workingTreeCleanUnderSrc: git('status', '--porcelain', '--', 'src') === '',
  };
}

async function main() {
  const startedAt = new Date();
  const t0 = performance.now();
  const archiveDir = arg('archive', join(ROOT, 'research', 'data', 'tle-archive'));
  const workers = Number(arg('workers', String(Math.max(1, availableParallelism() - 2))));
  const hours = arg('hours', null);
  if (hours) PARAMS.horizonMs = Number(hours) * 3_600_000; // shorter trial runs only
  const startMs = Date.parse(PARAMS.start);
  const startDate = new Date(startMs);

  const meta = JSON.parse(await readFile(join(HERE, PARAMS.catalogMeta), 'utf8'));
  const gz = await loadArchive(archiveDir);
  const sha256 = createHash('sha256').update(gz).digest('hex');
  if (sha256 !== meta.archiveSha256) throw new Error(`${PARAMS.archiveFile}: SHA-256 ${sha256} is not the one in ${PARAMS.catalogMeta}`);
  const records = parseThreeLine(gunzipSync(gz).toString('utf8'));
  const stations = new Set(meta.stations);
  const debris = new Set(meta.debris);
  const dataset = {
    fetchedAt: meta.fetchedAt,
    source: meta.source,
    count: records.length,
    objects: records.map((r) => ({
      ...r,
      category: stations.has(r.noradId) ? 'stations' : debris.has(r.noradId) ? 'debris' : 'active',
    })),
  };
  let skipped = 0;
  const objects = createTrackedObjects(prepareCatalog(dataset, startDate), startDate, () => {
    skipped += 1;
  });
  const screenIdx = [];
  objects.forEach((o, i) => isScreenable(o) && screenIdx.push(i));
  console.log(`${records.length} TLEs -> ${objects.length} objects (${skipped} skipped), ${screenIdx.length} screenable`);

  // ── The app's sweeps, one after another so their run times are comparable.
  const appRuns = [];
  for (const stepSec of PARAMS.appStepsSec) {
    console.log(`app sweep, ${stepSec} s samples…`);
    const run = runAppSweep(objects, startMs, stepSec);
    console.log(
      `  ${run.raw.length} events, ${run.deduplicated.length} after de-duplication, hiddenCount ${run.snapshot.hiddenCount}, ${run.runtimeSec.toFixed(1)} s`,
    );
    appRuns.push(run);
  }

  // ── The reference sweep.
  console.log(`reference sweep, ${PARAMS.reference.stepSec} s samples, ${workers} workers…`);
  const tles = screenIdx.map((i) => ({ noradId: objects[i].noradId, line1: objects[i].line1, line2: objects[i].line2 }));
  const ref = await runReference(tles, startMs, workers);
  if (ref.stats.maxSpeedKmS > PARAMS.reference.maxRelSpeedKmS / 2) {
    throw new Error(`an object moved at ${ref.stats.maxSpeedKmS} km/s, above the assumed bound`);
  }
  const refEvents = ref.events.map((ev) => {
    const indexA = screenIdx[ev.i];
    const indexB = screenIdx[ev.j];
    const [a, b] = objects[indexA].noradId < objects[indexB].noradId ? [indexA, indexB] : [indexB, indexA];
    return { ...ev, indexA: a, indexB: b, noradA: objects[a].noradId, noradB: objects[b].noradId };
  });
  flagDesignExclusions(refEvents, objects);
  console.log(
    `  ${refEvents.filter((e) => e.distanceKm < PARAMS.thresholdKm).length} events under 3 km (${refEvents.length} under ${PARAMS.reference.recordKm} km), ${ref.runtimeSec.toFixed(1)} s`,
  );

  // ── Comparison.
  const satrecs = new Map(
    objects.map((o) => {
      const satrec = twoline2satrec(o.line1, o.line2);
      return [o.noradId, { satrec, epochMs: satrecEpochMs(satrec) }];
    }),
  );
  const results = appRuns.map((run) => ({ run, ...compare(run, refEvents, objects, startMs, satrecs) }));

  // ── Files.
  const out = arg('out', join(HERE, 'results'));
  await mkdir(out, { recursive: true });
  const name = (i) => objects[i].name;
  await writeFile(
    join(out, 'reference-events.csv'),
    [
      csvLine([
        'norad_a', 'name_a', 'norad_b', 'name_b', 'time_utc', 'time_unix_ms', 'distance_km', 'relative_speed_km_s',
        'below_3km', 'design_exclusion', 'captured_60s', 'captured_30s', 'captured_10s',
      ]),
      ...refEvents
        .sort((a, b) => a.timeMs - b.timeMs)
        .map((ev) =>
          csvLine([
            ev.noradA, name(ev.indexA), ev.noradB, name(ev.indexB), iso(ev.timeMs), ev.timeMs.toFixed(3),
            ev.distanceKm.toFixed(6), ev.relSpeedKmS.toFixed(4), ev.distanceKm < PARAMS.thresholdKm, ev.flags.join('+'),
            ...results.map((r) => r.captured.some((m) => m.ref === ev)),
          ]),
        ),
    ].join('\n') + '\n',
  );
  for (const { run } of results) {
    const kept = new Set(run.deduplicated);
    const stored = new Set(run.snapshot.alerts);
    await writeFile(
      join(out, `app-events-${run.stepSec}s.csv`),
      [
        csvLine([
          'norad_a', 'name_a', 'norad_b', 'name_b', 'time_utc', 'distance_km', 'relative_speed_km_s',
          'kept_after_dedup', 'in_stored_30',
        ]),
        ...[...run.raw]
          .sort((a, b) => a.time - b.time)
          .map((e) =>
            csvLine([
              e.noradIdA, e.objectA, e.noradIdB, e.objectB, e.time.toISOString(), e.distanceKm.toFixed(6),
              e.relativeVelocityKmS.toFixed(4), kept.has(e), stored.has(e),
            ]),
          ),
      ].join('\n') + '\n',
    );
  }
  await writeFile(
    join(out, 'missed.csv'),
    [
      csvLine([
        'scan', 'kind', 'norad_a', 'name_a', 'norad_b', 'name_b', 'time_utc', 'distance_km', 'relative_speed_km_s', 'diagnosis',
      ]),
      ...results.flatMap((r) =>
        r.missedRows.map(({ ev, kind, diagnosis }) =>
          csvLine([
            `app-${r.run.stepSec}s`, kind, ev.noradA, name(ev.indexA), ev.noradB, name(ev.indexB), iso(ev.timeMs),
            ev.distanceKm.toFixed(6), ev.relSpeedKmS.toFixed(4), diagnosis,
          ]),
        ),
      ),
    ].join('\n') + '\n',
  );
  await writeFile(
    join(out, 'extra.csv'),
    [
      csvLine(['scan', 'norad_a', 'name_a', 'norad_b', 'name_b', 'time_utc', 'distance_km', 'note']),
      ...results.flatMap((r) =>
        r.extra.map(({ app, note }) =>
          csvLine([
            `app-${r.run.stepSec}s`, app.event.noradIdA, app.event.objectA, app.event.noradIdB, app.event.objectB,
            app.event.time.toISOString(), app.event.distanceKm.toFixed(6), note,
          ]),
        ),
      ),
    ].join('\n') + '\n',
  );
  const summaryRows = results.map((r) => r.summary);
  summaryRows.push({
    scan: `reference-${PARAMS.reference.stepSec}s`,
    sample_step_s: PARAMS.reference.stepSec,
    runtime_s: ref.runtimeSec.toFixed(1),
    reference_events_below_3km: refEvents.filter((e) => e.distanceKm < PARAMS.thresholdKm).length,
    near_threshold_reference: refEvents.filter(
      (e) => e.distanceKm >= PARAMS.nearThresholdKm[0] && e.distanceKm < PARAMS.nearThresholdKm[1],
    ).length,
  });
  const columns = Object.keys(summaryRows[0]);
  await writeFile(
    join(out, 'summary.csv'),
    [csvLine(columns), ...summaryRows.map((row) => csvLine(columns.map((c) => row[c] ?? '')))].join('\n') + '\n',
  );

  const satelliteJs = JSON.parse(await readFile(join(ROOT, 'node_modules', 'satellite.js', 'package.json'), 'utf8')).version;
  const designCounts = {};
  for (const ev of refEvents) for (const f of ev.flags) designCounts[f] = (designCounts[f] ?? 0) + 1;
  const runInfo = {
    note: NOTE,
    ...gitInfo(),
    command: 'npm run research:conjunction-check',
    started: startedAt.toISOString(),
    totalRuntimeSec: Number(((performance.now() - t0) / 1000).toFixed(1)),
    satelliteJs,
    node: process.version,
    machine: {
      cpu: cpus()[0]?.model?.trim(),
      logicalCores: cpus().length,
      memoryGb: Math.round(totalmem() / 1e9),
      os: `${platform()} ${release()}`,
    },
    catalog: {
      archiveFile: PARAMS.archiveFile,
      archiveSha256: sha256,
      categoriesAndFetchTime: `${PARAMS.catalogMeta} (from data-branch commit ${meta.sourceCommit})`,
      fetchedAt: meta.fetchedAt,
      tles: records.length,
      objectsAfterAppSetup: objects.length,
      skippedByAppSetup: skipped,
      screenable: screenIdx.length,
    },
    start: PARAMS.start,
    horizonHours: PARAMS.horizonMs / 3_600_000,
    parameters: {
      ...PARAMS,
      appMaxStoredAlerts: MAX_STORED_ALERTS,
      appDetectionRadiusKm: Object.fromEntries(PARAMS.appStepsSec.map((s) => [`${s}s`, upcomingDetectionRadiusKm(s * 1000)])),
      appScreenKm: UPCOMING_SCREEN_KM,
      referenceRadiusKm: ref.radiusKm,
    },
    reference: {
      runtimeSec: Number(ref.runtimeSec.toFixed(1)),
      workers: ref.workers,
      eventsUnderRecordKm: refEvents.length,
      eventsUnder3Km: refEvents.filter((e) => e.distanceKm < PARAMS.thresholdKm).length,
      designExclusionFlags: designCounts,
      ...ref.stats,
    },
    app: results.map(({ run, summary }) => ({
      sampleStepSec: run.stepSec,
      runtimeSec: Number(run.runtimeSec.toFixed(1)),
      eventsBeforeDedup: run.raw.length,
      eventsAfterDedup: run.deduplicated.length,
      storedAlerts: run.snapshot.alerts.length,
      hiddenCount: run.snapshot.hiddenCount,
      captured: summary.captured,
      missed: summary.missed,
      extra: summary.extra,
    })),
  };
  await writeFile(join(out, 'run-info.json'), `${JSON.stringify(runInfo, null, 2)}\n`);
  console.log(`done in ${runInfo.totalRuntimeSec} s`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`conjunction-check: FAILED — ${err.stack ?? err.message}`);
    process.exit(1);
  });
}
