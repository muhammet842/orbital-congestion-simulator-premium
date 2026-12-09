# Close-approach check: the 24-hour sweep against a reference sweep

**Question:** of the pairs that pass within 3 km of each other in 24 hours, how many does the app's close-approach sweep find?

> ⚠️ **The reference uses the same TLEs and SGP4, so this measures what the app's shortcuts miss, not the true accuracy of the predictions.**

The app's sweep takes shortcuts to stay fast: it samples every 60 s, finds nearby pairs with a grid, drops pairs whose straight-line closest approach is over 8 km, and assumes straight-line motion between samples. This check runs the same sweep unchanged and compares its full list with an independent sweep that takes none of those shortcuts. The comment in [`src/orbital/conjunction/upcomingSweep.ts`](../../src/orbital/conjunction/upcomingSweep.ts) mentions a one-off check on 12 October 2026 (eb3afd5) that gave about 97%, with no script or data kept; this is a repeatable version of that measurement.

## How to run

```bash
npm run research:conjunction-check
# options: --archive <folder>   --workers 14
```

- The catalog file `tle-2026-11-03.3le.gz` is read from `research/data/tle-archive/` (not tracked by git). If it is missing, it is downloaded from the repository's [`tle-archive` release](https://github.com/muhammet842/orbital-congestion-simulator-premium/releases/tag/tle-archive) (no login needed). Its SHA-256 is checked before use.
- Node cannot resolve the app's extensionless `.ts` imports and its folder import of `src/types` by itself, so a small helper is used ([`ts-hooks.mjs`](ts-hooks.mjs)): the one in `research/perf` plus the folder case. It does not touch the app's code.
- Nothing is random: the same catalog always gives the same events. Run times depend on the computer.
- Files: [`run.mjs`](run.mjs) (catalog, the app's sweeps, comparison, output), [`reference-worker.mjs`](reference-worker.mjs) (one time slice of the reference sweep, run in parallel worker threads), [`lib.mjs`](lib.mjs) (the reference's calculations) and [`lib.test.ts`](lib.test.ts) (their tests, part of `npm test`).

## Data

- **Catalog:** `tle-2026-11-03.3le.gz` from the archive: the public catalog fetched from CelesTrak on 3 November 2026, 28,294 TLEs. It is the same day as the catalog of the browser measurements in [`research/perf`](../perf/README.md) (fetched 2026-11-03).
- **Categories and fetch time:** the archive file holds only names and TLE lines, but the app's object setup also needs each object's category (station / active / debris) and the catalog's fetch time (which decides which TLEs are too old to screen). Both come from [`data/catalog-2026-11-03.json`](data/catalog-2026-11-03.json), taken from the `tle.json` of data-branch commit `7ea6dd1` (the snapshot the site served that day; fetched `2026-11-03T11:00:58.408Z`). Its 28,294 TLEs and names are identical to the archive file's. The data branch keeps only its latest commit, so the two fields are stored here.
- **Objects:** built with the app's own `prepareCatalog` and `createTrackedObjects` ([`src/data/tleLoader.ts`](../../src/data/tleLoader.ts)), as the app builds them (docked stacks merged, objects that fail to propagate dropped). The TLEs are read the way `research/perf/sgp4-node.mjs` reads them.
- **Objects screened:** every object the app's `isScreenable` accepts (orbit reaching below 2,000 km, TLE no more than 7 days from the fetch time), all of them, no sample. The reference sweep screens the same objects.
- **Start:** 2026-11-03T12:00:00Z. **Window:** 24 hours.

## Method

### 1. The app's sweep at 60 s, 30 s and 10 s

- The app's `UpcomingConjunctionSweep` is run exactly as `findUpcomingConjunctions(objects, start, 24 h, step)` runs it, with `step` = 60 s (the app's setting), 30 s and 10 s. Only the sample step changes; the sweep picks its own net radius for each step (`upcomingDetectionRadiusKm`).
- The three runs follow one another in one thread, so their run times can be compared. A run time covers the whole sweep and its `snapshot()`.
- The app keeps at most 30 alerts (`MAX_STORED_ALERTS`) and counts the rest as `hiddenCount`. The comparison does **not** use that cut list: after the sweep, its full internal list (`bestByPair`, one event per NORAD pair) is read without changing any code, and the app's de-duplication (`deduplicatePhysicalConjunctions`) is applied to it. The counts before and after de-duplication, the stored alerts and `hiddenCount` are all recorded.

### 2. The reference sweep

It uses none of the app's sweep or closest-approach code: satellite.js's `sgp4()` directly (version 7.2.0, the app's), with its own pair search and its own closest-approach search.

1. **Samples every 5 s**, from 5 s before the start to 5 s after the end. Positions are TEME, like the app's. A sample where SGP4 fails, or where the position is inside the Earth, counts as no position.
2. **Safe radius.** At each sample, every pair closer than **63.95 km** is found. If a pair passes within 3 km at time t*, the nearest sample is at most 2.5 s away, and in 2.5 s the distance between two objects grows by at most their relative speed × 2.5 s. No object in a closed orbit moves faster than the escape speed at Earth's surface (11.19 km/s), so the relative speed is at most 22.38 km/s (head-on). The radius is 22.38 × 2.5 + 3 km + 5 km margin = 63.95 km. This is above the 16 km/s × 2.5 s + 3 km ≈ 50 km asked for, because orbits reaching below 2,000 km include stretched ones that move faster than 8 km/s near their lowest point. The run also checks every sampled speed against the 11.19 km/s bound and stops if one is higher.
3. **Pair search.** A uniform grid with cells as large as the radius: two points within the radius are always in the same or in touching cells, and all 27 cells around each point are searched. The test compares it with a brute-force search over every pair (3,000 points on an orbit-like shell with clusters, and hand-made pairs exactly at the radius and across cell edges): the two find exactly the same pairs, each once.
4. **Which pairs are refined.** For each pair within the radius at sample k, its distance at samples k−1, k and k+1 is compared. If the distance at k is a discrete minimum (no larger than at k−1, smaller than at k+1), the pair's continuous closest approach lies between samples k−1 and k+1, and it is refined there. Each closest approach is found once: at the sample that is its discrete minimum. That sample is within the radius: the sample nearest to t* is, and the discrete minimum is no farther than it.
5. **Closest approach.** The SGP4 distance itself is minimised with golden-section search on [t_k − 5 s, t_k + 5 s], until the time interval is under **1 µs**. SGP4 is called with the time in fractional minutes, so it is not rounded to the millisecond as a JavaScript `Date` would be. At 22 km/s, 1 µs is 2 cm, so the distance is accurate well under 1 m. The test checks the search on two cases with a known answer: two straight-line paths and two circular paths crossing head-on; both are found to under 1 µs and 1 mm. No straight-line model is used.
6. **Kept:** every closest approach under 3.05 km inside the 24-hour window (the ones from 3.00 to 3.05 km are kept only to show passes just over the threshold). The relative speed at closest approach is recorded.
7. **What the app leaves out by design** is marked on each reference event under 3 km, in the order the app applies its rules, using the app's own rules:
   - `shares-orbit-data`: the two objects have identical TLE lines (`sharesOrbitData`);
   - `co-orbiting`: relative speed under 0.05 km/s (`isCoOrbitingPair`);
   - `pair-keeps-closest-only`: the app keeps one event per NORAD pair in 24 hours, the closest; the pair's other passes are marked;
   - `removed-by-deduplication`: the app's `deduplicatePhysicalConjunctions` counts the event as the same physical encounter as another one.

### 3. Comparison

- **Matching:** the same NORAD pair (in either order) and closest-approach times at most **±60 s** apart. Each event is used once; the closest times are matched first.
- For each app sweep (60, 30, 10 s):
  - **captured:** reference events under 3 km matched by an app event;
  - **missed:** reference events under 3 km with no app event; split into **by design** (any mark from step 2.7) and **other**;
  - **extra:** app events with no reference event under 3 km;
  - for captured events, the median and largest **distance difference** (m) and **time difference** (ms) between the app and the reference.
- **Near the threshold:** passes from 2.95 to 3.05 km are counted separately (reference events in that range and how many were matched; app events in that range and how many matched a reference event under 3 km), because a pass that close to 3 km can look missed or extra from a rounding-size difference.
- **Each missed event** is listed with its NORAD numbers, time, distance, relative speed and a diagnosis: for the samples of that app sweep around the closest approach, the app's own steps are replayed for that pair (net radius, co-orbiting check, straight-line closest approach and its ±half-step window, the 8 km screen, the SGP4 refinement), and other app events of the same pair are named.
- **Each extra event** is listed with the reference's own minimum distance within ±5 s of the app's time.

## Parameters and why

| Parameter | Value | Why |
|---|---|---|
| Catalog | `tle-2026-11-03.3le.gz` | Asked for; same day as the `research/perf` browser measurement's catalog |
| Start, window | 2026-11-03T12:00:00Z, 24 h | Asked for; 24 h is the app's horizon (`UPCOMING_HORIZON_MS`) |
| Objects | all `isScreenable` objects | Asked for; passes under 3 km are rare, so a sample would hold too few |
| App sample steps | 60 s (the app's), 30 s, 10 s | Asked for |
| Reference sample step | 5 s | Asked for |
| Reference radius | 63.95 km | Step 2.2: no closed orbit is faster than 11.19 km/s |
| Closest-approach tolerance | 1 µs | At least 1 ms and 1 m were asked for; 1 µs costs ~34 SGP4 pairs per approach |
| Reference events kept to | 3.05 km | To count passes just over the threshold |
| Matching tolerance | ±60 s | See Decisions |
| Near-threshold band | 2.95–3.05 km | Asked for |

## Decisions

| Decision | Options considered | Chosen | Decided by |
|---|---|---|---|
| Matching tolerance | ±60 s, ±10 s, ±1 s. Two passes of the same pair are at least ~45 min (half an orbit) apart, so none of them can match a different pass; they differ only when the app's closest-approach time is seconds off the reference's: a tight tolerance would count such a pass as both missed and extra, ±60 s counts it as captured and shows the difference in the time-difference columns. | **±60 s** | Muhammet |
| A pair passing under 3 km more than once in 24 h | The app keeps only the closest pass of each pair (`bestByPair`). Its other passes count as missed **by design** or as missed **other**. | **By design** (`pair-keeps-closest-only`) | Muhammet |
| Categories and fetch time of the catalog | From the `tle.json` of data-branch commit `7ea6dd1` (the same day's catalog; all TLEs identical to the archive file), or from the archive alone (fetch time 12:00Z, every object "active", so the station preference of de-duplication is lost). Both give the same 26,261 screened objects. | **`7ea6dd1` tle.json** | Muhammet |
| Reference radius | The instructions ask for at least 16 km/s × 2.5 s + 3 km + margin (~50 km). | **63.95 km** (two surface escape speeds, 5 km margin); larger, so it can only add pairs | Claude, within the instructions |
| Which pairs the reference refines | Every pair within the radius whose distance at a sample is a discrete minimum (step 2.4). | As described | Claude, within the instructions |

## Results

> ⚠️ The reference uses the same TLEs and SGP4, so this measures what the app's shortcuts miss, not the true accuracy of the predictions.

Run on 2026-12-09 at commit `519aa08`: Intel Core 7 230H (16 logical cores), 17 GB memory, Windows 11, Node 26.13.0, satellite.js 7.2.0. Total run time 556 s. Details: [`results/run-info.json`](results/run-info.json).

**Catalog:** 28,294 TLEs → 28,284 objects after the app's setup (9 docked modules merged, 1 object that does not propagate at the start dropped) → **26,261 screened objects**.

**Reference sweep** (5 s samples, 14 worker threads, 209.0 s): 17,281 samples, 454,551,649 SGP4 positions, no SGP4 failure; highest sampled speed 10.47 km/s (bound: 11.19 km/s). 26,582,973 pair-samples inside the 63.95 km radius, 8,511,209 discrete minima refined, none at the edge of its interval. **18,709 closest approaches under 3 km** (19,525 under 3.05 km).

Of the 18,709, marked as left out by the app by design: **3,741** `pair-keeps-closest-only`, **332** `co-orbiting`, 0 `shares-orbit-data`, 0 `removed-by-deduplication` (4,073 in total).

[`results/summary.csv`](results/summary.csv):

| | App, 60 s | App, 30 s | App, 10 s |
|---|---|---|---|
| Run time | 58.0 s | 82.4 s | 204.6 s |
| Events before de-duplication | 14,629 | 14,635 | 14,636 |
| Events after de-duplication | 14,629 | 14,635 | 14,636 |
| Stored alerts (max. 30 soonest + 30 closest) | 60 | 60 | 60 |
| `hiddenCount` | 14,569 | 14,575 | 14,576 |
| Reference events under 3 km | 18,709 | 18,709 | 18,709 |
| **Captured** | **14,629** | **14,635** | **14,636** |
| **Missed** | **4,080** | **4,074** | **4,073** |
| – by design | 4,073 | 4,073 | 4,073 |
| – other | 7 | 1 | 0 |
| **Extra** | **0** | **0** | **0** |
| Distance difference, median / max | 0.003 / 0.861 m | 0.004 / 0.861 m | 0.005 / 1.182 m |
| Time difference, median / max | 0.354 / 3.224 ms | 0.431 / 4.746 ms | 0.499 / 4.746 ms |

Captured ÷ (reference − by design): 60 s 14,629 / 14,636; 30 s 14,635 / 14,636; 10 s 14,636 / 14,636.

**Near the threshold (2.95–3.05 km):** 1,661 reference events, 845 of them under 3 km and 816 from 3.00 to 3.05 km. At 60 s: 687 of the 845 captured, 157 missed by design (154 `pair-keeps-closest-only`, 3 `co-orbiting`), 1 missed other (2.987 km, below). None of the 816 from 3.00 to 3.05 km appears in the app's list. The app's list has 687 events from 2.95 to 3.05 km (all under 3 km), all matched to a reference event under 3 km.

**Missed, other** ([`results/missed.csv`](results/missed.csv), `kind` = `other`): 7 at 60 s, 1 at 30 s, 0 at 10 s.

| Sweep | Pair (NORAD) | Closest approach (UTC) | Distance | Relative speed | Straight-line CPA from the two samples around it |
|---|---|---|---|---|---|
| 60 s | 1815 – 69920 | 2026-11-03 14:07:30.001 | 2.298 km | 12.21 km/s | +30.0121 s / −30.0091 s |
| 60 s | 67859 – 67981 | 2026-11-03 16:39:29.992 | 2.715 km | 14.12 km/s | +30.0032 s / −30.0191 s |
| 60 s | 53388 – 69149 | 2026-11-03 17:35:29.992 | 2.472 km | 9.64 km/s | +30.0036 s / −30.0188 s |
| 60 s | 43799 – 56110 | 2026-11-03 20:29:30.002 | 2.987 km | 12.35 km/s | +30.0129 s / −30.0093 s |
| 60 s | 56839 – 66829 | 2026-11-04 05:55:29.994 | 2.832 km | 10.34 km/s | +30.0051 s / −30.0172 s |
| 60 s | 59579 – 66446 | 2026-11-04 07:45:30.004 | 0.181 km | 7.62 km/s | +30.0150 s / −30.0073 s |
| 60 s | 59684 – 61928 | 2026-11-04 11:58:29.994 | 0.545 km | 9.46 km/s | +30.0049 s / −30.0175 s |
| 30 s | 62199 – 63241 | 2026-11-03 20:04:44.999 | 2.751 km | 14.05 km/s | +15.0008 s / −15.0020 s |

All eight have the same diagnosis: the closest approach falls within 10 ms of the midpoint between two samples. From the earlier sample, the app's straight-line estimate puts it just after that sample's window (+30 s, or +15 s at 30 s); from the later sample, just before that sample's window (−30 s / −15 s). Each sample leaves the pass to the other, so neither checks it. The pair is inside the net radius at both samples.

**Missed by design:** the same 4,073 reference events at every step: 3,741 further passes of a pair the app lists once (the app keeps the closest), 332 pairs moving under 0.05 km/s relative to each other. Every one is in `missed.csv` with its diagnosis.

**Extra:** none at any step ([`results/extra.csv`](results/extra.csv) has only its header).

## Files (`results/`)

| File | Contents |
|---|---|
| `summary.csv` | The table above: one row per sweep, plus the reference's run time and counts |
| `reference-events.csv` | Every reference closest approach under 3.05 km: NORAD numbers and names, time (also as Unix ms with fractions), distance, relative speed, `below_3km`, design marks, and whether each app sweep captured it |
| `app-events-60s.csv`, `-30s`, `-10s` | The app's full list (before de-duplication) with `kept_after_dedup` and `in_stored_30` (in the stored alert pool) |
| `missed.csv` | Every missed reference event under 3 km, for each sweep, with `kind` (`by-design` / `other`) and the diagnosis |
| `extra.csv` | App events with no reference event under 3 km (none in this run) |
| `run-info.json` | Commit, satellite.js version, catalog file and SHA-256, start, parameters, computer, run times, reference counters |

## Limits

- **Same model on both sides.** Both sweeps use the same TLEs and SGP4, so a pass the TLEs place wrongly is wrong in both. This measures the sweep's shortcuts, not whether the passes really happen.
- **One catalog, one day.** One 24-hour window from one catalog; another day or catalog can give other counts.
- **The reference's own assumption:** between two samples 5 s apart a pair's distance has one minimum. Within 64 km, two objects' relative path bends by metres in 5 s, so a second minimum would need a relative speed near zero; such pairs are co-orbiting and left out by the app anyway.
- **Run times** depend on the computer and on what else is running; the counts do not.
