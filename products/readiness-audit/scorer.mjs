// The readiness-audit scorer: findings in, report out. Deterministic by rule.
//
// findings: [{ item: 1..12, score: 0|1|2, observation: "..." }]
// The report lists the score band, the weighted total, and the fix-first list
// (weighted-score items ascending, then the rest ascending).

const WEIGHTS = { 1: 2, 2: 2, 3: 2, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1, 11: 1, 12: 2 };
const LABELS = {
  1: "Tests run in CI",
  2: "Version control hygiene",
  3: "Deployment path",
  4: "Rollback",
  5: "Secrets handling",
  6: "Backlog readiness",
  7: "Spec quality",
  8: "Tool access",
  9: "Monitoring",
  10: "Ownership",
  11: "Release cadence",
  12: "Recovery",
};

export function score(findings) {
  const rows = findings.map((f) => ({ ...f, label: LABELS[f.item], weight: WEIGHTS[f.item], weighted: f.score * WEIGHTS[f.item] })).sort((a, b) => a.item - b.item);
  const total = rows.reduce((a, r) => a + r.weighted, 0);
  const max = Object.values(WEIGHTS).reduce((a, w) => a + w * 2, 0);
  const band = total >= 20 ? "ready now" : total >= 12 ? "ready after fixes" : "fix items 1-4 first";
  const fixFirst = [...rows].sort((a, b) => a.weighted - b.weighted || a.item - b.item).slice(0, 3).map((r) => r.item);
  return { total, max, band, fixFirst, rows };
}

export function render(findings) {
  const s = score(findings);
  const lines = [
    "# Harness Readiness Audit — report",
    "",
    `Weighted score: ${s.total} / ${s.max} — ${s.band}.`,
    "",
    "Fix first: " + s.fixFirst.join(", ") + ".",
    "",
    "| # | Item | Score | Weighted | Observation |",
    "|---|------|-------|----------|-------------|",
    ...s.rows.map((r) => `| ${r.item} | ${r.label} | ${r.score}/2 | ${r.weighted} | ${r.observation} |`),
    "",
  ];
  return lines.join("\n");
}
