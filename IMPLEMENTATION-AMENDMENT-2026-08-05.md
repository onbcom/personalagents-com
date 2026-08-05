# PersonalAgents.com Implementation Amendment — No Paid Model API

**Approved directly by Mike:** `APPROVE PERSONALAGENTS PREBUILD`  
**Date:** 2026-08-05  
**Applies to:** PersonalAgents.com V1 implementation in `onbcom/personalagents-com`

## Authority

`SPEC.md` revision 2.3 and Mike's approved implementation instructions supersede every conflicting prior runtime or voice-provider clause.

## Non-negotiable implementation rules

1. No separately billed model API, API key, SDK package, or model API call is required.
2. Do not add an API-key environment variable or deployment requirement for a model provider.
3. The default `ModelRuntimeAdapter` is a database-backed asynchronous Hermes job adapter. Do not invent a programmatic Hermes API.
4. The application creates a pending job in Neon with uploaded materials in private R2. The PersonalAgents.com Hermes CEO profile leases and processes it using its existing runtime, submits structured output, and the application validates/stores it.
5. Retain a complete interactive/manual fallback that exports/copies a job packet and accepts a pasted/uploaded structured result.
6. ChatGPT Deep Research is manually run through Mike's subscription. Never automate or scrape the ChatGPT interface.
7. Required providers are GitHub, Netlify, Neon PostgreSQL, Cloudflare R2, Auth.js, Emailit.com, and VoiceGenie.ai. No substitutions.
8. VoiceGenie.ai uses only the approved, versioned voice knowledge release during calls and returns confirmed qualification answers for deterministic processing during or after the call. Live in-call API access is optional. Voice remains feature-flagged off until knowledge-base, post-call retrieval, consent, retention, latency, cost, and closed-book acceptance gates pass.
9. Unapproved, unsupported, rejected, stale-critical, or conflicting claims cannot enter public pages, recommendation catalogs, Emailit summaries, or voice briefs.
10. Secrets stay server-side. No production deployment, DNS action, billing, purchase, destructive cleanup, or autonomous approval bypass.

## Authorized scope

- Implement on feature branch `feature/personalagents-v1-phase0` in `/opt/data/profiles/dev/home/worktrees/personalagents-v1`.
- Build and verify the approved pre-build plan through a non-production Netlify preview.
- Preserve current valuable URLs and the existing production site.
- Production publication is not authorized and requires a later direct `PUBLISH personalagents.com` token.

## Required first action

Cancel the obsolete Phase 0 question modal without selecting an answer. Read this amendment and `/opt/data/profiles/dev/document_cache/PERSONALAGENTS-PREBUILD-REVIEW-2026-08-05.md`, then execute the approved implementation. Do not ask discovery questions already answered by those documents. End each unit at a green commit or a named blocker.
