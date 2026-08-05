# Migration Contract — Astro → Next.js App Router

**Frozen:** 2026-08-05 · **Branch:** `feature/personalagents-v1-phase0`
**Authority:** `IMPLEMENTATION-AMENDMENT-2026-08-05.md` (supersedes conflicting paid-model
clauses in SPEC rev 2.1) and the approved pre-build packet of 2026-08-05.

This document and `contracts/url-contract.json` are the binding preservation contract for
replacing the static Astro site with the approved Next.js application. Both are frozen
*before* any source replacement, so the rebuild is verified against a fixed target rather
than against itself.

## 1. Rollback baseline (production is NOT rolled back by Git)

| Restore point | Identifier |
|---|---|
| Netlify published deploy | site `personalagents-com-v2` (`c4e9cc2e-c997-4ad1-b6d3-dc8b508f10aa`), deploy `69ad4ab86e54f337bfd2e0c2` |
| Repository baseline | `onbcom/personalagents-com` @ `88ee5325c2d288df31a07c114305d0ec1a67004d` |
| Local content archive | campaign repo `.backup/live-site/2026-08-04/` — 43 archived pages + SHA-256 each |

The live site is a **manual Netlify upload with no Git binding**. Pushing this branch does
not and cannot change production. Rollback is a Mike-owned, one-click Netlify deploy
restore. The repository is not a production rollback mechanism.

## 2. URL preservation contract

`contracts/url-contract.json` freezes all **22 indexed URLs**. Rules:

- Canonical form is **trailing slash**. Every contract path must resolve at its
  trailing-slash form.
- Non-trailing-slash forms currently return `200` (duplicate content). The rebuild
  **redirects** them to the trailing-slash form. The URL still resolves, and the
  duplicate-content defect is fixed.
- Contract paths may not 404, and may not be silently dropped.

The stored `prior_title` / `prior_canonical` / `prior_sha256` values are **diff evidence**,
not a reproduction target. Where prior copy asserted unsupported claims it must be replaced
(§3), so byte equality is explicitly *not* the pass condition — path resolution is.

## 3. Claims that must NOT be carried across

The Phase 0 audit found the live site publishes claims with no evidence behind them. Under
the evidence model (*no unsupported public statement, ever*) none of the following may
appear in the rebuilt artifact:

- Independent-testing claims (“after testing dozens of platforms”, “independently
  assessed”, “every platform was evaluated across five dimensions”)
- Numeric platform ratings, scores, or rankings with no verified claim behind them
- Self-declared authority (“The Authority on Autonomous Systems”)
- Unverifiable neutrality claims (“an unbiased review”)
- Simulated or fabricated telemetry / statistics

Production remediation of the *live* site is a separate, publication-gated action. The live
site is unchanged by this work.

## 4. Defects the rebuild must fix

- `robots.txt` → currently 404. Must be served.
- `/sitemap.xml` → currently 404 (only `/sitemap-index.xml` existed). Must be served.
- `/for/architects-ai-agents` → internally linked but 404. No dead internal links.

## 5. Out of scope for this branch

No production deploy, no DNS change, no billing or purchase, no destructive cleanup (the
duplicate Netlify site is **not** deleted), no live-site mutation. Production publication
requires Mike to type exactly `PUBLISH personalagents.com`.
