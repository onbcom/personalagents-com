CRITICAL RULES:
1) Do NOT use the Agent tool or sub-agents — they are unavailable.
2) Build everything yourself sequentially.
3) Do NOT use Keystatic, React, or Next.js. Pure Astro static + Tailwind CSS only.
4) Never stop to ask questions.

TASK:
You have a `template.html` file in this directory. This is the MASTER DESIGN — a fully designed, dark-themed, premium HTML template with custom CSS, animations, mouse-tracking spotlight, tech-grid backgrounds, glassmorphism, and complete production copy.

YOUR JOB: Convert this template.html into a full Astro site while preserving the EXACT visual design, CSS, animations, and layout.

Steps:
1. Read template.html thoroughly — understand every section, style, and animation.
2. Extract the shared CSS/styles into src/styles/global.css (keep ALL custom CSS, animations, variables).
3. Create a BaseLayout.astro that includes all the head tags, fonts, scripts from template.html.
4. Create Header.astro and Footer.astro matching the template exactly.
5. Break the template into pages — the homepage should look IDENTICAL to template.html.
6. Build additional pages per SPEC.md (what-is-an-agent, directory, use-cases, quiz, newsletter, persona pSEO pages, articles) — all using the same dark theme and design system from the template.
7. Keep the Tailwind CDN script if needed OR convert to local Tailwind — but the visual output MUST match.
8. Keep Iconify icons as used in the template.
9. Use CONTENT.md for copy and SPEC.md for routes/structure.
10. Preserve ALL interactive elements (mouse tracking, animations, hover effects, etc.) via inline scripts.

After ALL files are written:
- Run: npm install (if needed)
- Run: npm run build
- Fix any errors until build passes
- Run: git add -A && git commit -m "rebuild: match template.html design exactly" && git push

The site MUST look like the template. DO NOT invent a new design. DO NOT STOP until pushed.
