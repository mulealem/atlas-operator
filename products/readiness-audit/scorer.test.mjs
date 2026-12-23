// Scoring rules are pinned here: the same findings always produce the same report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { render, score } from "./scorer.mjs";

const findings = [
  { item: 1, score: 2, observation: "npm test on every PR, last run green" },
  { item: 2, score: 2, observation: "small merged commits, one main branch" },
  { item: 3, score: 0, observation: "deploy is a hand-written wiki page, last tried in March" },
  { item: 4, score: 0, observation: "no rollback procedure" },
  { item: 5, score: 1, observation: "one key in a config file, rest in env" },
  { item: 6, score: 1, observation: "half the next ten items have acceptance criteria" },
  { item: 7, score: 1, observation: "one recent change started from a spec" },
  { item: 8, score: 2, observation: "documented REST APIs for both dependencies" },
  { item: 9, score: 1, observation: "uptime page only" },
  { item: 10, score: 2, observation: "named owner, stated response time" },
  { item: 11, score: 2, observation: "three releases last month" },
  { item: 12, score: 0, observation: "recovery never rehearsed" },
];

test("weights: starred items count double", () => {
  const s = score(findings);
  assert.equal(s.max, 34); // 5 starred items (x2) + 7 plain, 2 points each
  assert.equal(s.total, 4 + 4 + 0 + 0 + 1 + 1 + 1 + 2 + 1 + 2 + 2 + 0); // 18
});

test("bands and fix-first list", () => {
  const s = score(findings);
  assert.equal(s.band, "ready after fixes");
  assert.deepEqual(s.fixFirst, [3, 4, 12]); // lowest weighted first, item order breaks ties
  const weak = score(findings.map((f) => ({ ...f, score: 0 })));
  assert.equal(weak.band, "fix items 1-4 first");
  assert.equal(weak.total, 0);
});

test("deterministic: the same findings render byte-for-byte the same report", () => {
  assert.equal(render(findings), render([...findings].reverse()));
});
