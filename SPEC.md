# Site Specification - PersonalAgents.com

## Inputs & Assumptions
- **Target Audience:** Digital professionals, tech-optimists, and productivity seekers.
- **Current Year:** 2026.
- **Tone:** Authoritative, visionary, yet practical.

## Sitemap & Routes
1. `/` (Home) - The category definition and value prop.
2. `/what-is-an-agent` (Deep-dive guide).
3. `/directory` (Curated list of 2026 agents).
4. `/use-cases` (pSEO Hub for specific agent applications).
5. `/quiz` (Agent Readiness Tool).
6. `/newsletter` (Lead capture).

## pSEO Configuration
- **Entity Type:** AI Agent Industry Use Case
- **Route Options:**
  1. `/use-cases/personal-agent-for-[task]` (e.g., /personal-agent-for-travel-planning)
  2. `/industry/[industry]-ai-agents` (e.g., /industry/real-estate-ai-agents)
  3. **Selected Route:** `/for/[persona]-ai-agents` — *Reasoning: Users search for AI tools based on their identity. "AI agents for architects" or "AI agents for stay-at-home parents" targets high-intent persona-based traffic.*
- **Persona Entities (Initial 10):**
  - Executive Assistants
  - Software Engineers
  - Content Creators
  - Real Estate Agents
  - Financial Planners
  - E-commerce Managers
  - Students
  - Research Scientists
  - Digital Nomads
  - Healthcare Admins

## CMS Setup (Keystatic)
- Collection: `Articles`
  - Fields: Title, Slug, Publish Date, Featured Image, Excerpt, Content (MDX), Category.
- Collection: `Personas` (pSEO)
  - Fields: Persona Name, Hero Subhead, Top 3 Benefits, Recommended Agent Stack, Case Study Text.

## Conversion Specs
- **Primary Goal:** Newsletter Signup / Tool Completion.
- **Secondary Goal:** Affiliate clicks to featured agent platforms.
- **Forms:** Simple email capture with "Instant Access" feedback.

## Done Criteria
- [ ] 5 High-quality pillar articles published.
- [ ] 10 persona-based pSEO pages live.
- [ ] Agent Readiness Quiz functional with result pages.
- [ ] 100% Score on Lighthouse for Accessibility and SEO.
- [ ] All 2026 images generated and active.
- [ ] Keystatic git-based workflow verified.