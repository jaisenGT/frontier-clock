// Compare a data refresh with the previous data and flag anything that deserves a human look.
//
//   node cli/check_update.mjs <old frontier_clock.json> <new frontier_clock.json> [report.md]
//
// Writes a Markdown report (to the given file, or stdout) and prints `unusual=true|false`
// on the last line of stdout. Used by .github/workflows/update-data.yml, which publishes
// every update and opens a GitHub issue when the result is unusual.

import { readFileSync, writeFileSync } from "node:fs";
import { analyze, dailyGrid, gapTrend, GAP_START, groupLags, releaseGrid, toYear } from "../site/core.js";

// Thresholds for "unusual". Generous on purpose: routine weekly updates should pass quietly.
const HERO_JUMP_MONTHS = 3;      // a headline gap moving this much at once
const TREND_JUMP = 2;            // a trend slope (months/year) moving this much
const BACKFILL_DAYS = 90;        // a "new" model released this long before the data date
const ANCHOR_SHIFT = 2;          // GPT-4's ECI moving this much (it sets the inclusion cutoff)

const GROUPS = ["US closed", "China", "Open weights (non-China)"];
const WATCH = GROUPS.slice(1);

const [oldPath, newPath, outPath] = process.argv.slice(2);
const load = (p) => { const d = JSON.parse(readFileSync(p)); d.models.forEach((m) => (m._t = toYear(m.date))); return d; };
const oldData = load(oldPath), newData = load(newPath);

// The site's defaults: all benchmarks, interpolated frontier, at least 2 benchmarks per model.
function summarize(data) {
  const res = analyze(data, data.benchmarks.map((_, i) => i), "interp", { minBenchmarks: 2 });
  if (!res.frontier) return null;
  const lags = groupLags(res.rows, GROUPS, releaseGrid(data));
  const days = dailyGrid(data);
  const daily = groupLags(res.rows, GROUPS, days);
  const out = { leader: lags["US closed"].at(-1)?.leader, groups: {}, bests: new Set() };
  for (const g of WATCH) {
    const last = lags[g].at(-1);
    out.groups[g] = {
      months: last?.lagMonths, best: last?.best,
      trend: gapTrend(daily[g], "lagMonths", days)?.slope,
    };
    lags[g].forEach((p) => out.bests.add(p.best));
  }
  return out;
}
const before = summarize(oldData), after = summarize(newData);

const flags = [], notes = [];
const f1 = (x) => (x == null ? "–" : x.toFixed(1));
const sign = (x) => (x == null ? "–" : (x > 0 ? "+" : "") + x.toFixed(1));

if (!after) flags.push("The new data has no frontier under the default settings: the site would show empty charts.");

// Headline numbers and trends.
const rows = [];
for (const g of WATCH) {
  const b = before?.groups[g] ?? {}, a = after?.groups[g] ?? {};
  rows.push(`| ${g} | ${f1(b.months)} → **${f1(a.months)}** mo | ${b.best ?? "–"} → ${a.best ?? "–"} | ${sign(b.trend)} → **${sign(a.trend)}** mo/yr |`);
  if (b.months != null && a.months != null && Math.abs(a.months - b.months) >= HERO_JUMP_MONTHS)
    flags.push(`${g}: the headline gap moved ${f1(b.months)} → ${f1(a.months)} months in one update.`);
  if (b.trend != null && a.trend != null) {
    if (Math.sign(a.trend) !== Math.sign(b.trend)) flags.push(`${g}: the gap trend changed sign (${sign(b.trend)} → ${sign(a.trend)} months/year).`);
    else if (Math.abs(a.trend - b.trend) >= TREND_JUMP) flags.push(`${g}: the gap trend moved ${sign(b.trend)} → ${sign(a.trend)} months/year.`);
  }
}

// Models added and dropped.
const oldNames = new Set(oldData.models.map((m) => m.name)), newNames = new Set(newData.models.map((m) => m.name));
const added = newData.models.filter((m) => !oldNames.has(m.name)).sort((x, y) => x._t - y._t);
const dropped = oldData.models.filter((m) => !newNames.has(m.name));
const dataDay = toYear(newData.retrieved ?? new Date().toISOString().slice(0, 10));
const backfilled = added.filter((m) => dataDay - m._t > BACKFILL_DAYS / 365.25);
if (backfilled.length) {
  const inWindow = backfilled.filter((m) => m.date >= GAP_START || after?.bests.has(m.name));
  const list = backfilled.map((m) => `${m.name} (${m.date}, ${m.group})`).join(", ");
  (inWindow.length ? flags : notes).push(`Models added that were released over ${BACKFILL_DAYS} days ago: ${list}.` +
    (inWindow.length ? " Some fall inside the gap chart's window and can change its history." : ""));
}
const droppedBests = dropped.filter((m) => before?.bests.has(m.name));
if (droppedBests.length) flags.push(`Epoch no longer lists models that were a group's best in the gap chart: ${droppedBests.map((m) => m.name).join(", ")}.`);
else if (dropped.length) notes.push(`Epoch no longer lists: ${dropped.map((m) => m.name).join(", ")}.`);

// Metadata and benchmarks.
const other = added.filter((m) => m.group === "Other");
if (other.length) flags.push(`New models without a group (missing organization, country or access, see data/model_overrides.json): ${other.map((m) => m.name).join(", ")}.`);
const oldBench = new Set(oldData.benchmarks.map((b) => b.name));
const newBench = newData.benchmarks.filter((b) => !oldBench.has(b.name));
const unclassified = newBench.filter((b) => !b.domain || b.domain === "Unclassified"); // the build labels unmapped benchmarks "Unclassified"
if (unclassified.length) flags.push(`New benchmarks without a domain (add them to data/domains.json): ${unclassified.map((b) => b.name).join(", ")}.`);
if (newBench.length > unclassified.length) notes.push(`New benchmarks: ${newBench.filter((b) => !unclassified.includes(b)).map((b) => `${b.name} (${b.domain})`).join(", ")}.`);
const goneBench = oldData.benchmarks.filter((b) => !newData.benchmarks.some((x) => x.name === b.name));
if (goneBench.length) notes.push(`Benchmarks no longer included: ${goneBench.map((b) => b.name).join(", ")}.`);

// GPT-4 sets the inclusion cutoff; a big revision changes which old models are in.
const anchor = (d) => d.models.find((m) => m.name.startsWith("GPT-4 (Mar 2023)"))?.eci;
const a0 = anchor(oldData), a1 = anchor(newData);
if (a0 != null && a1 != null && Math.abs(a1 - a0) >= ANCHOR_SHIFT) notes.push(`GPT-4's ECI (the inclusion cutoff) moved ${a0} → ${a1}.`);
if (before?.leader !== after?.leader) notes.push(`Best model overall: ${before?.leader ?? "–"} → ${after?.leader ?? "–"}.`);

const unusual = flags.length > 0;
const report = [
  `## Epoch data update: ${oldData.retrieved} → ${newData.retrieved}`,
  "",
  `${newData.models.length} models (${added.length} new, ${dropped.length} dropped), ${newData.benchmarks.length} benchmarks. ` +
    `Data version ${oldData.version} → ${newData.version}.`,
  "",
  "| Group | Behind the frontier | Best model | Gap trend |",
  "|---|---|---|---|",
  ...rows,
  "",
  unusual ? "### Worth a look\n\n" + flags.map((x) => `- ${x}`).join("\n") : "Nothing unusual: this update was published automatically.",
  "",
  added.length ? "### New models\n\n" + added.map((m) => `- ${m.name} (${m.date}, ${m.org}, ${m.group})`).join("\n") : "",
  "",
  notes.length ? "### Notes\n\n" + notes.map((x) => `- ${x}`).join("\n") : "",
  "",
  "_Defaults: all benchmarks, interpolated frontier, at least 2 benchmarks per model. The gap trend is fitted from " + GAP_START + "._",
].join("\n").replace(/\n{3,}/g, "\n\n");

if (outPath) writeFileSync(outPath, report + "\n");
else console.log(report);
console.log(`unusual=${unusual}`);
