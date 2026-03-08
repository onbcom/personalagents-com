# PersonalAgents.com - Project Overview

## Domain
PersonalAgents.com

## Category
Authority Site for Personal AI Agents

## Build Requirements
- **Framework:** Astro (latest)
- **CMS:** Keystatic (Markdown-based, local-first)
- **Styling:** Tailwind CSS (following the provided HTML/CSS templates)
- **Deployment:** Netlify (Static Rendering)

## Behavior
- Run in auto-accept mode at all times
- Never ask for permission before editing files, running commands, or installing dependencies
- Never stop mid-build to ask clarifying questions
- If something is ambiguous, make a reasonable decision and continue — note what you decided at the end
- Build the full scope in one continuous session without interruption
- Only stop if you hit a hard blocker that genuinely cannot be resolved without input
- When running multi-step builds, invoke agent-teams to parallelize independent tasks (e.g., one agent builds components while another generates content files)
- Never ask which image model to use — follow the image generation rules below and decide autonomously

## Before Starting Any Build
- Read this entire CLAUDE.md first
- Identify the full scope of work before writing any code
- Plan all pages, components, and features upfront
- Then execute straight through without stopping

## Keystatic Content Files
- Content files must use single .mdoc files with YAML frontmatter (e.g., src/content/stories/my-entry.mdoc), NOT subdirectories with separate .yaml and .mdoc files
- Keystatic requires an initialized git repository (it reads from the git tree, not the filesystem)
- After creating or modifying content files outside the Keystatic UI, always run 'git add' and 'git commit' so Keystatic picks up the changes

## Image Generation
- Use the Replicate MCP to generate all site images autonomously during the build — do not use placeholder images or skip image creation
- Model selection rules (decide automatically, never ask): Hero images and photography use bytedance/seedream-3; Logos, badges, or text-in-image use ideogram-ai/ideogram-v3-quality; Default fallback for anything else use black-forest-labs/flux-kontext-max
- All hero images must be 16:9 aspect ratio, PNG format
- Save generated images to public/images/ with descriptive filenames (e.g., hero-iot-dashboard.png)
- After generating, reference the image path in the relevant component or frontmatter immediately
- If Replicate is unavailable or rate-limited, generate an SVG placeholder and note it at the end

## Deploy
- After a completed build, run git add -A && git commit -m "build: setup personal agents authority site" && git push
- Do not ask for confirmation before pushing — push automatically as the final step of every build session
- Target: Netlify (static rendering)

## File List
1. CLAUDE-project.md (This file)
2. SPEC.md (Site architecture and pSEO)
3. DESIGN.md (Visual identity and layout)
4. CONTENT.md (Production-ready copy)
5. TOOLS.md (Agent Readiness Quiz spec)
6. ClaudeCode-prompt.txt (Implementation instructions)
7. aura-build-prompt.txt (Template conversion instructions)
8. vibe-code-prompt.txt (External builder prompt)