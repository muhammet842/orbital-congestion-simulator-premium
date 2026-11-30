/**
 * Runs the TLE age measurement on the TLE archive and writes the results to
 * research/tle-age/results/. Method: research/tle-age/README.md.
 *
 * Usage: npm run research:tle-age [-- --archive <folder>] [--split 2026-10-19] [--until 2026-11-30]
 *
 * --archive  folder of tle-YYYY-MM-DD.3le.gz files (default research/data/tle-archive).
 *            When it is empty or missing, the files are downloaded from the
 *            repository's `tle-archive` release first.
 * --split    first day of the main period (default 2026-10-19, the first full
 *            ~28,000-object catalog). Earlier days are reported separately.
 * --until    last day used (default: the newest file), so a run can be repeated
 *            on exactly the same days after the archive has grown.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { lineChart } from './chart.mjs';
import {
  ageBin,
  compareTles,
  distinctTlesByObject,
  firstAgeOver,
  parseThreeLine,
  percentBelow,
  summarize,
} from './lib.mjs';
// The app's close-approach threshold: the sweep lists pairs that pass within this distance.
import { THRESHOLD_KM } from '../../src/orbital/conjunction/settings.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = 'muhammet842/orbital-congestion-simulator-premium';
const FILE_RE = /^tle-(\d{4}-\d{2}-\d{2})\.3le\.gz$/;
/** How many of the largest outliers outliers.csv lists (the summaries count all of them). */
const OUTLIERS_LISTED = 1000;
/** How many of the objects that left the catalog run-info.json names (most pairs first). */
const LEAVING_LISTED = 25;

const GROUPS = ['LEO', 'LEO_EXCL_STARLINK', 'STARLINK', 'STATIONS', 'MEO', 'GEO', 'HEO'];
/** The groups of the 3 km tables. */
const THRESHOLD_GROUPS = ['LEO', 'LEO_EXCL_STARLINK', 'STARLINK', 'MEO', 'GEO'];
const BINS = ['0', ...Array.from({ length: 14 }, (_, i) => String(i + 1)), '15-30', '31+'];
/** The whole-day ages scanned for the age at which the median passes the threshold. */
const DAY_BINS = BINS.slice(0, 15);
export const NOT_TRUE_ERROR =
  'Not the true error: the newer TLE is only a more recent estimate, so these are differences between two TLEs.';
const PERIOD_NAME = { main: 'Main period', early: 'Early period' };

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

/** Downloads every archive file from the `tle-archive` release (public, no login needed). */
async function downloadArchive(dir) {
  const api = async (path) => {
    const res = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw new Error(`GitHub API ${path}: HTTP ${res.status}`);
    return res.json();
  };
  const release = await api('releases/tags/tle-archive');
  await mkdir(dir, { recursive: true });
  for (let page = 1; ; page += 1) {
    const assets = await api(`releases/${release.id}/assets?per_page=100&page=${page}`);
    if (assets.length === 0) break;
    for (const a of assets) {
      if (!FILE_RE.test(a.name) || existsSync(join(dir, a.name))) continue;
      const res = await fetch(a.browser_download_url);
      if (!res.ok) throw new Error(`${a.name}: HTTP ${res.status}`);
      await writeFile(join(dir, a.name), Buffer.from(await res.arrayBuffer()));
      console.log(`downloaded ${a.name}`);
    }
  }
}

/** The archive's catalogs up to `until` (inclusive), oldest first: [{ day, objects }]. */
async function loadArchive(dir, until) {
  const archiveFiles = async () => (existsSync(dir) ? (await readdir(dir)).filter((f) => FILE_RE.test(f)) : []);
  if ((await archiveFiles()).length === 0) {
    console.log(`No archive files in ${dir}; downloading them from the tle-archive release.`);
    await downloadArchive(dir);
  }
  const catalogs = [];
  for (const name of (await archiveFiles()).sort()) {
    const day = FILE_RE.exec(name)[1];
    if (until && day > until) continue;
    const text = gunzipSync(await readFile(join(dir, name))).toString('utf8');
    catalogs.push({ day, objects: parseThreeLine(text) });
  }
  return catalogs;
}

/** Every pair of different TLEs of the same object, older first. */
function* pairsOf(byObject) {
  for (const [noradId, tles] of byObject) {
    for (let j = 1; j < tles.length; j += 1) {
      for (let i = 0; i < j; i += 1) yield { noradId, older: tles[i], newer: tles[j] };
    }
  }
}

/**
 * First pass over one period: compares every pair once and collects the
 * differences per (group, age). Returns them with the counts the README reports.
 *
 * Objects missing from the period's last catalog "left" it, mostly by
 * re-entering (e.g. Swift, 28485). Their pairs stay in the main results; the
 * distances of the other objects' pairs are also kept apart (`staying`) so the
 * re-entry check can show how much the leaving objects move each median.
 */
function measurePeriod(catalogs) {
  const byObject = distinctTlesByObject(catalogs.map((c) => c.objects));
  const inLastCatalog = new Set(catalogs.at(-1).objects.map((o) => o.noradId));
  const cells = new Map(); // "GROUP|age" -> { distance: [], along: [], radial: [], cross: [] }
  const staying = new Map(); // "GROUP|age" -> distances of objects still in the last catalog
  const leavingPairs = new Map(); // noradId -> { noradId, name, pairs }
  const info = {
    objectsSeen: byObject.size,
    objectsNeverUpdated: 0,
    pairs: 0,
    sgp4Errors: 0,
    implausible: 0,
    leftCatalog: { objects: 0, pairs: 0, sgp4Errors: 0, implausible: 0, listed: [] },
  };
  for (const [noradId, tles] of byObject) {
    if (tles.length < 2) info.objectsNeverUpdated += 1;
    if (!inLastCatalog.has(noradId)) info.leftCatalog.objects += 1;
  }
  for (const { noradId, older, newer } of pairsOf(byObject)) {
    const leaving = !inLastCatalog.has(noradId);
    const r = compareTles(older, newer);
    if (r.failed) {
      const counter = r.failed === 'sgp4' ? 'sgp4Errors' : 'implausible';
      info[counter] += 1;
      if (leaving) info.leftCatalog[counter] += 1;
      continue;
    }
    info.pairs += 1;
    if (leaving) {
      info.leftCatalog.pairs += 1;
      const entry = leavingPairs.get(noradId) ?? { noradId, name: newer.name, pairs: 0 };
      entry.pairs += 1;
      leavingPairs.set(noradId, entry);
    }
    const bin = ageBin(r.ageDays);
    for (const group of r.groups) {
      const key = `${group}|${bin}`;
      const cell = cells.get(key) ?? { distance: [], along: [], radial: [], cross: [] };
      cell.distance.push(r.distanceKm);
      cell.along.push(Math.abs(r.along));
      cell.radial.push(Math.abs(r.radial));
      cell.cross.push(Math.abs(r.cross));
      cells.set(key, cell);
      if (!leaving) {
        const kept = staying.get(key) ?? [];
        kept.push(r.distanceKm);
        staying.set(key, kept);
      }
    }
  }
  info.leftCatalog.listed = [...leavingPairs.values()].sort((a, b) => b.pairs - a.pairs).slice(0, LEAVING_LISTED);
  return { cells, staying, info, byObject };
}

/**
 * Second pass: the pairs above the Tukey limit of their orbit layer and age.
 * Recomputed instead of kept from the first pass, so millions of pairs never
 * sit in memory at once; the parsed TLEs are reused, so this pass is quick.
 */
function findOutliers(period, byObject, limits) {
  const found = [];
  for (const { noradId, older, newer } of pairsOf(byObject)) {
    const r = compareTles(older, newer);
    if (r.failed) continue;
    const limit = limits.get(`${r.groups[0]}|${ageBin(r.ageDays)}`);
    if (r.distanceKm > limit) found.push({ period, noradId, name: newer.name, older, newer, r, limit });
  }
  return found;
}

const f3 = (v) => (Number.isFinite(v) ? v.toFixed(3) : '');
const pct = (v) => (Number.isFinite(v) ? v.toFixed(1) : '');
const csvText = (s) => `"${String(s).replace(/"/g, '""')}"`;

/**
 * One summary per (group, age): the rows of summary-*.csv, the Tukey limits
 * for the outlier pass, and the statistics the 3 km tables reuse.
 */
function summarizeCells(period, cells) {
  const rows = [];
  const limits = new Map();
  const stats = new Map(); // "GROUP|age" -> summary row
  for (const group of GROUPS) {
    for (const bin of BINS) {
      const cell = cells.get(`${group}|${bin}`);
      if (!cell) continue;
      const s = summarize(cell.distance);
      limits.set(`${group}|${bin}`, s.outlierLimit);
      const row = {
        period,
        group,
        age_days: bin,
        n: s.n,
        median_km: f3(s.median),
        q1_km: f3(s.q1),
        q3_km: f3(s.q3),
        p95_km: f3(s.p95),
        mean_km: f3(s.mean),
        std_km: f3(s.std),
        median_abs_along_km: f3(summarize(cell.along).median),
        median_abs_radial_km: f3(summarize(cell.radial).median),
        median_abs_cross_km: f3(summarize(cell.cross).median),
        under_3km_pct: pct(percentBelow(cell.distance, THRESHOLD_KM)),
        outlier_limit_km: f3(s.outlierLimit),
        outliers_n: s.outliers,
        outliers_pct: ((100 * s.outliers) / s.n).toFixed(2),
      };
      rows.push(row);
      stats.set(`${group}|${bin}`, { ...row, medianValue: s.median });
    }
  }
  return { rows, limits, stats };
}

function toCsv(rows, notes = []) {
  const header = Object.keys(rows[0]);
  const body = rows.map((r) => header.map((h) => r[h]).join(','));
  return `${[`# ${NOT_TRUE_ERROR}`, ...notes.map((n) => `# ${n}`), header.join(','), ...body].join('\n')}\n`;
}

/** The 3 km table: per group and age, the share of pairs under 3 km and the median parts. */
function thresholdRows(period, stats) {
  const rows = [];
  for (const group of THRESHOLD_GROUPS) {
    for (const bin of BINS) {
      const s = stats.get(`${group}|${bin}`);
      if (!s) continue;
      rows.push({
        period,
        group,
        age_days: bin,
        n: s.n,
        median_km: s.median_km,
        under_3km_pct: s.under_3km_pct,
        median_abs_along_km: s.median_abs_along_km,
        median_abs_radial_km: s.median_abs_radial_km,
        median_abs_cross_km: s.median_abs_cross_km,
      });
    }
  }
  return rows;
}

/** Per group: the first whole-day age whose median difference is above 3 km. */
function crossingRows(period, stats) {
  return THRESHOLD_GROUPS.map((group) => {
    const medians = DAY_BINS.filter((bin) => stats.has(`${group}|${bin}`)).map((bin) => ({
      age: bin,
      median: stats.get(`${group}|${bin}`).medianValue,
    }));
    const { firstOver, lastUnder } = firstAgeOver(medians, THRESHOLD_KM);
    return {
      period,
      group,
      last_age_median_under_3km_days: lastUnder?.age ?? '',
      median_at_that_age_km: f3(lastUnder?.median),
      first_age_median_over_3km_days: firstOver?.age ?? 'not within 14 days',
      median_at_first_over_km: f3(firstOver?.median),
    };
  });
}

/** Re-entry check: each median with and without the objects that left the catalog. */
function reentryRows(period, cells, staying) {
  const rows = [];
  for (const group of GROUPS) {
    for (const bin of BINS) {
      const all = cells.get(`${group}|${bin}`)?.distance;
      if (!all) continue;
      const kept = staying.get(`${group}|${bin}`) ?? [];
      const sAll = summarize(all);
      const sKept = kept.length ? summarize(kept) : null;
      rows.push({
        period,
        group,
        age_days: bin,
        n_all: all.length,
        n_left_catalog: all.length - kept.length,
        left_catalog_pct: ((100 * (all.length - kept.length)) / all.length).toFixed(2),
        median_all_km: f3(sAll.median),
        median_without_left_km: f3(sKept?.median),
        median_change_pct: sKept ? (((sAll.median - sKept.median) / sKept.median) * 100).toFixed(2) : '',
        under_3km_pct_all: pct(percentBelow(all, THRESHOLD_KM)),
        under_3km_pct_without_left: pct(percentBelow(kept, THRESHOLD_KM)),
      });
    }
  }
  return rows;
}

const CHART_SERIES = [
  { group: 'LEO_EXCL_STARLINK', label: 'LEO (no Starlink)', color: '#0072B2' },
  { group: 'STARLINK', label: 'Starlink', color: '#56B4E9' },
  { group: 'MEO', label: 'MEO', color: '#E69F00' },
  { group: 'GEO', label: 'GEO', color: '#D55E00' },
  { group: 'HEO', label: 'HEO', color: '#CC79A7' },
];
/** A chart point needs at least this many pairs, so one odd object cannot draw the line. */
const MIN_PAIRS_PER_POINT = 20;

function chart(period, days, cells) {
  return lineChart({
    title: 'Position difference vs. TLE age',
    subtitle: `${PERIOD_NAME[period]}: ${days[0]} to ${days.at(-1)} (${days.length} daily catalogs). Line: median, band: Q1–Q3.`,
    note: NOT_TRUE_ERROR,
    xLabel: 'TLE age (days, from the line-1 epochs)',
    yLabel: 'Position difference (km, log scale)',
    xMax: 14,
    series: CHART_SERIES.map((s) => ({
      ...s,
      points: Array.from({ length: 14 }, (_, i) => i + 1).flatMap((d) => {
        const cell = cells.get(`${s.group}|${d}`);
        if (!cell || cell.distance.length < MIN_PAIRS_PER_POINT) return [];
        const st = summarize(cell.distance);
        return [{ x: d, median: st.median, q1: st.q1, q3: st.q3 }];
      }),
    })),
  });
}

function outliersCsv(outliers) {
  const rows = outliers.slice(0, OUTLIERS_LISTED).map(({ period, noradId, name, older, newer, r, limit }) =>
    [
      period,
      noradId,
      csvText(name),
      r.groups[0],
      r.ageDays.toFixed(3),
      new Date(older.epochMs).toISOString(),
      new Date(newer.epochMs).toISOString(),
      f3(r.distanceKm),
      f3(r.along),
      f3(r.radial),
      f3(r.cross),
      f3(limit),
    ].join(','),
  );
  return `${[
    `# ${NOT_TRUE_ERROR}`,
    `# The ${Math.min(OUTLIERS_LISTED, outliers.length)} largest of ${outliers.length} pairs above the Tukey limit Q3 + 3 x (Q3 - Q1) of their orbit layer and age: often a manoeuvre or a re-entering object.`,
    'period,norad_id,name,layer,age_days,older_epoch_utc,newer_epoch_utc,distance_km,along_km,radial_km,cross_km,limit_km',
    ...rows,
  ].join('\n')}\n`;
}

async function satelliteJsVersion() {
  const pkg = JSON.parse(await readFile(join(HERE, '..', '..', 'node_modules', 'satellite.js', 'package.json'), 'utf8'));
  return pkg.version;
}

async function main() {
  const archiveDir = arg('archive', join(HERE, '..', 'data', 'tle-archive'));
  const split = arg('split', '2026-10-19');
  const until = arg('until', null);
  const outDir = join(HERE, 'results');
  await mkdir(outDir, { recursive: true });

  const catalogs = await loadArchive(archiveDir, until);
  const periods = [
    ['main', catalogs.filter((c) => c.day >= split)],
    ['early', catalogs.filter((c) => c.day < split)],
  ];
  const runInfo = {
    note: NOT_TRUE_ERROR,
    split,
    until: until ?? catalogs.at(-1)?.day,
    thresholdKm: THRESHOLD_KM,
    satelliteJs: await satelliteJsVersion(),
    periods: {},
  };
  const outliers = [];
  const thresholdNote = `${THRESHOLD_KM} km is the app's close-approach threshold (THRESHOLD_KM): under_3km_pct is the share of pairs whose difference stays below it.`;
  const reentryNote =
    "Objects that left the catalog = missing from the period's last daily catalog, mostly because they re-entered (some leave for other catalog reasons). They are included in all other result files.";

  for (const [period, list] of periods) {
    if (list.length < 2) continue;
    const started = Date.now();
    const { cells, staying, info, byObject } = measurePeriod(list);
    const { rows, limits, stats } = summarizeCells(period, cells);
    await writeFile(join(outDir, `summary-${period}.csv`), toCsv(rows));
    await writeFile(join(outDir, `threshold-3km-${period}.csv`), toCsv(thresholdRows(period, stats), [thresholdNote]));
    await writeFile(join(outDir, `threshold-3km-crossing-${period}.csv`), toCsv(crossingRows(period, stats), [thresholdNote]));
    await writeFile(join(outDir, `reentry-check-${period}.csv`), toCsv(reentryRows(period, cells, staying), [reentryNote]));
    await writeFile(join(outDir, `error-vs-age-${period}.svg`), chart(period, list.map((c) => c.day), cells));
    for (const o of findOutliers(period, byObject, limits)) outliers.push(o); // too many for push(...list)
    runInfo.periods[period] = { days: list.map((c) => c.day), ...info, seconds: Math.round((Date.now() - started) / 1000) };
    console.log(`${period}: ${list.length} catalogs, ${info.pairs} pairs, ${runInfo.periods[period].seconds} s`);
  }

  outliers.sort((a, b) => b.r.distanceKm - a.r.distanceKm);
  await writeFile(join(outDir, 'outliers.csv'), outliersCsv(outliers));
  await writeFile(join(outDir, 'run-info.json'), `${JSON.stringify(runInfo, null, 2)}\n`);
  console.log(`Results in ${outDir}. ${outliers.length} outlier pairs (largest ${OUTLIERS_LISTED} listed).`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`tle-age: FAILED — ${err.message}`);
    process.exit(1);
  });
}
