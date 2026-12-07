# TLE age and position difference

**Question:** as a TLE gets older, how far does the position computed from it drift from the position a newer TLE of the same object gives?

> ⚠️ **This measures the difference between two TLEs, not the true error.** The "newer" TLE in each comparison is also an estimate; the object's true position is unknown. Read the results as "how far the older TLE strays from a more recent estimate". This note is also on the first line of every CSV file and under every chart.

## How to run

```bash
npm run research:tle-age -- --until 2026-11-29     # the run reported below
# or with your own archive folder:
npm run research:tle-age -- --archive "C:\Users\...\Documents\tle-archive"
```

- If the archive folder is empty or missing, the files are downloaded from the repository's [`tle-archive` release](https://github.com/muhammet842/orbital-congestion-simulator-premium/releases/tag/tle-archive) (no login needed) into `research/data/tle-archive/` (not tracked by git). `gh release download tle-archive --dir research/data/tle-archive` does the same.
- `--until 2026-11-29`: the last day used. The archive keeps growing every day; with `--until`, the run below can be repeated on exactly the same days.
- `--split 2026-10-19`: the first day of the main period (the default).
- The run below compared 16.4 million pairs in about 3 minutes (Intel Core 7 230H). It keeps every pair's difference in memory, so the npm script gives Node up to 8 GB (`--max-old-space-size=8192`); the computer needs that much free memory. Nothing is random: the same archive always gives the same results.

## Data

The archive holds daily copies of the public catalog published by CelesTrak (see [docs/OPERATIONS.md](../../docs/OPERATIONS.md), "TLE archive"). There is one file per day; because only one copy is taken per day, an object's updates within a day are not seen.

**The main period's data runs from 19 October to 29 November 2026: 39 daily catalogs, with 3 days missing (21 October, 23 October and 25 November).** The results are frozen at 29 November (`--until 2026-11-29`); later archive days are not used.

| Period | Days | Catalogs | Objects | Note |
|---|---|---|---|---|
| **Main** | 2026-10-19 → 2026-11-29 | 39 of 42 days | 28,462 | The app's full catalog (~28,000 objects; what it leaves out: [Data source](../../README.md#data-source)). Missing: 21 October, 23 October, 25 November. |
| **Early** (reported separately) | 2026-07-03 → 2026-10-18 | 47 | 17,159 | ~10,000–12,000-object catalog; every 3–4 days in July–August, nothing on 1–19 September. |

The two periods are never mixed: the catalog's choice of objects differs, so each is measured on its own.

## Method, step by step

1. **Each object's different TLEs are collected.** The same TLE (the same epoch) can appear in many daily files because it was not updated in between; such a TLE is counted **once**. That way rarely updated objects do not get extra weight. Objects whose TLE never changed during the period cannot be compared, and their number is reported.
2. **Only TLEs of the same object are compared** (the same NORAD number). Every (older, newer) TLE pair of an object is one measurement.
3. **TLE age comes from the epochs, not from file dates:** age = newer TLE's epoch − older TLE's epoch (days). The epoch is columns 19–32 of TLE line 1 (`26285.85396186` = day 285.85396186 of 2026). Code: `epochFromLine1` ([lib.mjs](lib.mjs)).
4. **Position difference:** the older TLE is propagated with the SGP4 model to the newer TLE's epoch; the newer TLE is evaluated at its own epoch. The distance between the two positions is measured in km. The newer TLE's epoch is chosen because a TLE is most accurate at its own epoch. The calculations use satellite.js 7.2.0, the version the app uses (TEME frame). The previous run (main period to 2 November) used 7.1.0; the early period, whose data did not change, gives identical results with both versions.
5. **The difference is split into three directions** (relative to the newer TLE's orbit at that moment):
   - **along-track** (`along`): the object moved forwards or backwards along its orbit, i.e. it is "early or late";
   - **radial** (`radial`): up/down;
   - **cross-track** (`cross`): sideways, out of the orbit plane.
6. **Groups:**
   - The layer (LEO/MEO/GEO/HEO) comes from the newer TLE's orbit shape, using **the app's own function** (`classifyOrbitFromElements`, [src/orbital/classify.ts](../../src/orbital/classify.ts)).
   - Starlink satellites manoeuvre often, so they are also reported as **STARLINK**, and the other LEO objects as **LEO_EXCL_STARLINK**. **STATIONS**: the ISS and Tiangong (only two objects, so few samples).
   - Age groups: 0–14 days rounded to the nearest day (`0` = under half a day), then `15-30` and `31+`.
7. **Statistics (for each group and age):** sample count `n`, **median** (the main result), quartiles `Q1`–`Q3`, 95th percentile, mean and sample standard deviation. Quartiles use Excel's `PERCENTILE.INC` rule.
8. **Extreme differences (manoeuvres):** because the main result is the median, a few manoeuvres do not distort it. In addition, pairs above **Q3 + 3 × (Q3 − Q1)** in each group are counted as outliers (Tukey's rule). Their numbers and shares are in the summary tables, and the 1,000 largest are listed in `outliers.csv`.
9. **Pairs that cannot be computed are left out and counted:**
   - **SGP4 error:** the model could not propagate (mostly objects that are re-entering).
   - **Physically impossible result:** SGP4 sometimes returns a meaningless result without reporting an error. For example, a just-launched satellite's first TLE propagated months ahead can give billions of km. A result counts as invalid when the predicted position is inside the Earth, or its distance from Earth's centre is **more than 1,000 km** outside the newer orbit's lowest-to-highest range (`isPlausiblePosition`). Real changes are far smaller: Starlink raises its orbit from about 350 km to 550 km.
10. **The 3 km threshold:** 3 km is the app's close-approach threshold (`THRESHOLD_KM`, read from [`src/orbital/conjunction/settings.ts`](../../src/orbital/conjunction/settings.ts)): the 24-hour sweep lists pairs that pass within 3 km. For each group and age, the run gives the share of pairs whose difference stays **below 3 km**, and the first whole-day age at which the **median** difference goes above 3 km (`firstAgeOver`). It shows how old a TLE can be before its own drift is as large as the threshold itself. It is not a collision probability.
11. **Objects that left the catalog (re-entry check):** an object missing from the period's last daily catalog has left it, mostly by re-entering (Swift, NORAD 28485, re-entered on 4 November 2026 according to SATCAT; its last TLE in the archive is from 3 November). Such objects are **kept** in all results, and the re-entry check gives each median with and without them. Objects that were still in the last catalog but already coming down (deorbiting Starlink satellites) are not flagged by this; see the SGP4 errors below.

## Results (main period)

> ⚠️ Every number below is a **difference between two TLEs, not the true error** (see the note at the top).

Run on 2026-11-30 with `--until 2026-11-29`: 39 daily catalogs from 19 October to 29 November 2026 (21 October, 23 October and 25 November missing).

Pairs measured: **16,410,491**. Objects whose TLE never changed during the period: 62. SGP4 errors: 35,567 pairs. Impossible results: 2,911 pairs. Of these 38,478 failed pairs, 38,043 belong to 774 Starlink satellites that were being lowered out of orbit (still in the last catalog); the older TLE of such a satellite, propagated over many days, no longer gives a position. Failed pairs are left out of every result. The successful, shorter-age pairs of these satellites do count in the Starlink and LEO rows.

Median position difference (km). In brackets, the median of its along-track part:

| Group | 1 day | 3 days | 7 days | 14 days |
|---|---|---|---|---|
| LEO (no Starlink) | 0.20 (0.18) | 0.76 (0.71) | 3.71 (3.67) | 20.8 (20.8) |
| Starlink | 9.16 (9.15) | 69.0 (69.0) | 380 (379) | 1,502 (1,463) |
| MEO | 0.18 (0.14) | 0.46 (0.37) | 1.11 (0.96) | 2.84 (2.68) |
| GEO | 0.74 (0.47) | 2.64 (1.69) | 8.98 (6.26) | 26.8 (23.3) |
| HEO | 0.69 (0.56) | 2.29 (1.91) | 7.95 (6.80) | 31.7 (27.6) |
| Stations (ISS, Tiangong) | 0.61 (n=68) | 6.63 (n=61) | 52.9 (n=67) | 320 (n=51) |

All values (quartiles, 95th percentile, mean, standard deviation, radial and cross-track parts, outlier shares, share under 3 km) are in [`results/summary-main.csv`](results/summary-main.csv). Early period: [`results/summary-early.csv`](results/summary-early.csv) (8,321,979 pairs; 24,056 SGP4 errors, 11,035 impossible results; unchanged from the previous run). For example, in the early period the median difference for LEO without Starlink is 0.23 km at 1 day, 3.93 km at 7 days and 17.4 km at 14 days.

Charts: [`results/error-vs-age-main.svg`](results/error-vs-age-main.svg), [`results/error-vs-age-early.svg`](results/error-vs-age-early.svg). A chart point needs at least 20 pairs.

**Compared with the previous run** (main period 2026-10-19 to 2026-11-02, 13 catalogs, 1,771,754 pairs, satellite.js 7.1.0): the medians of LEO without Starlink, MEO and GEO stayed within about 15% (for example LEO without Starlink at 7 days: 4.09 → 3.71 km; MEO at 14 days: 3.25 → 2.84 km). Starlink grew (7 days: 309 → 380 km; 14 days: 1,103 → 1,502 km): the longer period holds more of the satellites being lowered out of orbit. The stations' 14-day value rested on 2 pairs before and on 51 now. With three times as many days, long ages are no longer sparse: LEO without Starlink has 281,158 pairs at 14 days instead of 12,438.

### The 3 km threshold

([`results/threshold-3km-main.csv`](results/threshold-3km-main.csv), [`results/threshold-3km-crossing-main.csv`](results/threshold-3km-crossing-main.csv))

The age at which the **median** difference first goes above 3 km, the app's close-approach threshold:

| Group | Last age with median under 3 km | First age with median over 3 km |
|---|---|---|
| LEO (Starlink included) | 2 days (2.49 km) | 3 days (4.74 km) |
| LEO (no Starlink) | 6 days (2.55 km) | 7 days (3.71 km) |
| Starlink | 0 days (1.73 km) | 1 day (9.16 km) |
| MEO | 14 days (2.84 km) | not within 14 days |
| GEO | 3 days (2.64 km) | 4 days (3.92 km) |

Share of pairs whose difference stays **under 3 km**, by TLE age (%):

| Group | 0 d | 1 d | 2 d | 3 d | 5 d | 7 d | 10 d | 14 d | 15–30 d |
|---|---|---|---|---|---|---|---|---|---|
| LEO (Starlink included) | 83.9 | 61.3 | 51.7 | 45.1 | 33.7 | 25.5 | 17.2 | 10.3 | 4.9 |
| LEO (no Starlink) | 98.6 | 94.5 | 87.4 | 77.7 | 60.4 | 46.0 | 31.2 | 19.0 | 8.9 |
| Starlink | 64.3 | 22.8 | 10.1 | 6.3 | 3.2 | 1.6 | 0.8 | 0.3 | 0.1 |
| MEO | 98.5 | 94.8 | 93.1 | 90.9 | 86.3 | 79.7 | 65.2 | 51.8 | 33.4 |
| GEO | 89.9 | 80.9 | 64.2 | 53.0 | 39.0 | 30.9 | 22.2 | 14.9 | 10.1 |

The parts of the difference, medians of their absolute values in km: along-track / radial / cross-track (in brackets the median of the whole difference):

| Group | 1 day | 3 days | 7 days | 14 days |
|---|---|---|---|---|
| LEO (Starlink included) | 0.945 / 0.074 / 0.064 (0.98) | 4.71 / 0.208 / 0.178 (4.74) | 25.3 / 0.548 / 0.440 (25.3) | 116 / 1.70 / 0.838 (116) |
| LEO (no Starlink) | 0.180 / 0.048 / 0.028 (0.20) | 0.712 / 0.142 / 0.076 (0.76) | 3.67 / 0.351 / 0.181 (3.71) | 20.8 / 0.765 / 0.379 (20.8) |
| Starlink | 9.15 / 0.203 / 0.163 (9.16) | 69.0 / 0.729 / 0.445 (69.0) | 379 / 11.3 / 1.14 (380) | 1,463 / 167 / 2.50 (1,502) |
| MEO | 0.143 / 0.033 / 0.035 (0.18) | 0.371 / 0.088 / 0.084 (0.46) | 0.956 / 0.195 / 0.185 (1.11) | 2.68 / 0.399 / 0.353 (2.84) |
| GEO | 0.467 / 0.139 / 0.114 (0.74) | 1.69 / 0.404 / 0.332 (2.64) | 6.26 / 0.852 / 0.752 (8.98) | 23.3 / 1.47 / 1.36 (26.8) |

Almost all of the difference is **along the orbit**: an old TLE puts the object in the right orbit but early or late on it. In the previous run the median crossed 3 km at the same ages for LEO without Starlink (7 days), Starlink (1 day) and GEO (4 days); for LEO with Starlink one day later than before (3 days, previously 2), and for MEO no longer within 14 days (previously 13).

### Objects that left the catalog (re-entry check)

([`results/reentry-check-main.csv`](results/reentry-check-main.csv); the 25 leaving objects with the most pairs are in [`results/run-info.json`](results/run-info.json))

203 objects of the main period are missing from its last catalog (29 November). Most are old Starlink satellites and rocket bodies that re-entered; Swift (28485) is one of them, with 105 pairs, no failed pair and none among the 1,000 largest differences. Together they make 31,350 of the 16.4 million pairs: 0.02–1.2% of a group's pairs at any age. Leaving them out moves no median shown above by more than 1.1% (the largest change: LEO at 2 days, 1.11%), and the 3 km crossing ages stay the same. **They do not distort the main results.**

In the early period the same check finds 5,241 objects, but there the catalog's choice of objects changed during the period (for example the Globalstar satellites left the fetched groups), so most of them did not re-enter; the early check is not a re-entry measure.

## Output files

| File | Contents |
|---|---|
| `results/summary-main.csv`, `summary-early.csv` | One row per group and age (columns below). |
| `results/error-vs-age-*.svg` | Median difference (line) and Q1–Q3 band, logarithmic y axis. Opens in a browser and can be inserted into a document. |
| `results/outliers.csv` | The 1,000 largest outlier pairs: NORAD, name, layer, age, both epochs, difference and its parts. |
| `results/threshold-3km-*.csv` | The 3 km table: for LEO, LEO without Starlink, Starlink, MEO and GEO, per age: `n`, median, share under 3 km, and the medians of the three parts. |
| `results/threshold-3km-crossing-*.csv` | Per group: the last age whose median is under 3 km and the first whose median is over it. |
| `results/reentry-check-*.csv` | Per group and age: how many pairs come from objects that left the catalog, and the median and the share under 3 km with and without them. |
| `results/run-info.json` | The days used, the threshold, the satellite.js version and the counts (objects, pairs, errors, objects that left the catalog with the 25 that have the most pairs). |

`summary-*.csv` columns: `period` · `group` · `age_days` age group · `n` number of pairs · `median_km` median · `q1_km`, `q3_km` quartiles · `p95_km` 95th percentile · `mean_km` mean · `std_km` standard deviation · `median_abs_along_km`, `median_abs_radial_km`, `median_abs_cross_km` medians of the parts' absolute values · `under_3km_pct` share of pairs under 3 km · `outlier_limit_km` Tukey limit · `outliers_n`, `outliers_pct` number and share of outlier pairs. The first lines are notes starting with `#`; skip them when opening a file in a spreadsheet.

## Reading the results

- **Not the true error:** the newer TLE's own error is part of the difference. Especially at short ages (0–1 day), the measured difference is largely the two TLEs' errors combined.
- **Pairs are not independent:** the same TLE takes part in many pairs (day 1's TLE is compared with both day 2's and day 3's). So even though `n` is very large, the number of independent observations is smaller; do not read the standard deviation as a measurement uncertainty.
- **Mean and median can be very different:** a few very large differences (manoeuvres, just-launched satellites) inflate the mean. That is why the main result is the median.
- **Keep Starlink apart:** Starlink satellites manoeuvre often and make up a large part of the LEO objects, so the "LEO" row (Starlink included) does not represent other LEO objects.
- **Long ages (`31+`) are still special cases:** the main period lasts 42 days, so ages over 30 days come only from objects whose TLE stayed the same for a long time, or from the period's two ends.
- **The 3 km share is about the TLE, not about collisions:** "78% under 3 km at 3 days" means that for 78% of the pairs, the older TLE's position stays within 3 km of the newer one's. It says how far a close approach computed from that TLE can be off; it is not a collision probability.
- **One copy per day:** the archive is taken once a day, so ages fall in 1-day steps and updates within a day are not seen.
- **Missing days:** 21 October, 23 October, 25 November and the gaps in the early period reduce the sample count in some age groups; they do not change the results.

## Code layout

| File | Purpose |
|---|---|
| [`lib.mjs`](lib.mjs) | The calculations (no file access): reading epochs, matching TLEs, the SGP4 comparison, splitting into parts, statistics, the 3 km share and crossing age. |
| [`run.mjs`](run.mjs) | Reads the archive, measures both periods, writes CSV, SVG and JSON. |
| [`chart.mjs`](chart.mjs) | An SVG line chart with no libraries. |
| [`lib.test.ts`](lib.test.ts) | Tests (run by `npm test`): for example epoch reading, splitting into parts, the Tukey limit and the 3 km helpers, with examples that can be checked by hand. |

## References

- Hoots, F. R. and Roehrich, R. L. (1980). *Spacetrack Report No. 3: Models for Propagation of NORAD Element Sets.* The definition of the SGP4 model.
- Vallado, D. A., Crawford, P., Hujsak, R. and Kelso, T. S. (2006). *Revisiting Spacetrack Report #3.* AIAA/AAS Astrodynamics Specialist Conference, AIAA 2006-6753. The SGP4 version in use today.
- CelesTrak, public TLE catalog: https://celestrak.org
- satellite.js 7.2.0 (a JavaScript implementation of SGP4; the previous run used 7.1.0): https://github.com/shashwatak/satellite-js
- CelesTrak SATCAT record of Swift (NORAD 28485): decay date 2026-11-04. https://celestrak.org/satcat/records.php?CATNR=28485
- Tukey, J. W. (1977). *Exploratory Data Analysis.* Addison-Wesley. The outlier rule (Q3 + 3 × IQR).
