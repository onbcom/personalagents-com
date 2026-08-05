# PersonalAgents.com Implementation Amendment — No Paid Model API

**Approved directly by Mike:** `APPROVE PERSONALAGENTS PREBUILD`  
**Date:** 2026-08-05  
**Applies to:** PersonalAgents.com V1 implementation in `onbcom/personalagents-com`

## Authority

Mike's Mandatory Implementation Instructions and approved pre-build packet supersede every conflicting paid-model clause in `SPEC.md` revision 2.1, `PROJECT-LAUNCH-DIRECTIVE.md`, Phase 0 planning artifacts, and any prior modal or prompt. Preserve the original specification unchanged for audit history.

## Non-negotiable implementation rules

1. No Anthropic API key, Anthropic API, Claude API call, Anthropic SDK package, OpenAI API, Deep Research API, or other separately billed model API.
2. Do not add an API-key environment variable or deployment requirement for a model provider.
3. The default `ModelRuntimeAdapter` is a database-backed asynchronous Hermes job adapter. Do not invent a programmatic Hermes API.
4. The application creates a pending job in Neon with uploaded materials in private R2. The PersonalAgents.com Hermes CEO profile leases and processes it using its existing runtime, submits structured output, and the application validates/stores it.
5. Retain a complete interactive/manual fallback that exports/copies a job packet and accepts a pasted/uploaded structured result.
6. ChatGPT Deep Research is manually run through Mike's subscription. Never automate or scrape the ChatGPT interface.
7. Required providers remain GitHub, Netlify, Neon PostgreSQL, Cloudflare R2, Auth.js, Emailit.com, and Oravoice.ai. No substitutions.
8. Oravoice.ai may use only approved recommendation/catalog/claim tools. Voice remains feature-flagged off until official capability, consent, retention, webhook, latency, cost, and closed-book acceptance gates pass.
9. Unapproved, unsupported, rejected, stale-critical, or conflicting claims cannot enter public pages, recommendation catalogs, Emailit summaries, or voice briefs.
10. Secrets stay server-side. No production deployment, DNS action, billing, purchase, destructive cleanup, or autonomous approval bypass.

## Authorized scope

- Implement on feature branch `feature/personalagents-v1-phase0` in `/opt/data/profiles/dev/home/worktrees/personalagents-v1`.
- Build and verify the approved pre-build plan through a non-production Netlify preview.
- Preserve current valuable URLs and the existing production site.
- Production publication is not authorized and requires a later direct `PUBLISH personalagents.com` token.

## Required first action

Cancel the obsolete Phase 0 question modal without selecting an answer. Read this amendment and `/opt/data/profiles/dev/document_cache/PERSONALAGENTS-PREBUILD-REVIEW-2026-08-05.md`, then execute the approved implementation. Do not ask discovery questions already answered by those documents. End each unit at a green commit or a named blocker.
