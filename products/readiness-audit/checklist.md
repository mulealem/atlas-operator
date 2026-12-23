# Harness Readiness Audit — the 12-point checklist

Each item is scored **pass** (2), **partial** (1) or **fail** (0) against the
team's repository and backlog export, with the observation quoted. Maximum
24 points; the report recommends what to fix first (the lowest score with the
highest weight). Weights: ×1 unless marked ★ (×2).

| # | Item | What passes looks like |
|---|------|------------------------|
| 1 ★ | Tests run in CI | `npm test` (or equivalent) runs on every pull request and the last run is green |
| 2 ★ | Version control hygiene | One main branch, small merged commits, no long-lived unmerged feature branches holding the release |
| 3 ★ | Deployment path | A single documented command or pipeline takes a commit to running |
| 4 ★ | Rollback | The previous release can be restored in under five minutes, and it has been exercised at least once |
| 5 | Secrets handling | No key in the repository; secrets come from an env file or a vault the repo does not contain |
| 6 | Backlog readiness | The next ten backlog items each have acceptance criteria a stranger could test |
| 7 | Spec quality | At least one recent change started from a written spec (not a chat message) |
| 8 | Tool access | The systems the service talks to can be reached through documented tools or APIs (an MCP-style door is ideal) |
| 9 | Monitoring | Someone can tell whether the service is healthy right now, without reading code |
| 10 | Ownership | Each service has a named owner and a stated response time |
| 11 | Release cadence | The team has shipped at least twice in the last month |
| 12 ★ | Recovery | Restoring service and data after a kill -9 or a crashed deploy has been rehearsed |

## Score bands

- **20–24**: ready for a delivery-harness pilot now.
- **12–19**: ready after the fix-first list; a pilot can start within two weeks.
- **0–11**: fix items 1–4 first; the audit's recommendations come before any pilot.

The scorer (`scorer.mjs`) is deterministic: the same findings file always
produces the same report, and `scorer.test.mjs` pins the scoring rules.
