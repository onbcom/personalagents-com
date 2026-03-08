CRITICAL RULES:
1) Do NOT use the Agent tool or sub-agents — they are unavailable.
2) Build everything yourself sequentially.
3) Do NOT use Keystatic, React, or Next.js. Pure Astro static + Tailwind CSS only.
4) Never stop to ask questions. Make reasonable decisions and continue.

TASK:
Read SPEC.md, DESIGN.md, CONTENT.md, and TOOLS.md in this directory.

Build PersonalAgents.com fully per those specs:

1. Install tailwindcss + @tailwindcss/vite. Update astro.config.mjs with Tailwind vite plugin and output: 'static'.
2. Create global CSS at src/styles/global.css with @import "tailwindcss".
3. Create BaseLayout.astro with SEO meta, Inter font import, global CSS import.
4. Create Header.astro (sticky nav, glassmorphism CTA) and Footer.astro (4-column).
5. Build ALL pages:
   - src/pages/index.astro (hero, how-it-works, benefits bento grid, FAQ, CTA)
   - src/pages/what-is-an-agent.astro
   - src/pages/directory.astro (curated agent list from JSON data)
   - src/pages/use-cases.astro (hub linking to persona pages)
   - src/pages/quiz.astro (multi-step form with client JS via script tag)
   - src/pages/newsletter.astro (email capture, Netlify Forms markup)
6. Create persona data file src/data/personas.json with 10 personas from SPEC.md.
7. Create dynamic route src/pages/for/[slug].astro generating 10 persona pSEO pages using getStaticPaths().
8. Create 5 article markdown files in src/content/articles/ and a listing page at src/pages/articles/index.astro + src/pages/articles/[slug].astro.
9. Follow DESIGN.md: colors (#0F172A, #2DD4BF, #8B5CF6, #F8FAFC, #1E293B), Inter font, glass cards, bento grid, generous spacing.
10. Add sitemap via @astrojs/sitemap integration.

After ALL files are written:
- Run: npm install
- Run: npm run build
- Fix any errors until build passes
- Run: git add -A && git commit -m "build: complete PersonalAgents.com" && git push

DO NOT STOP UNTIL THE BUILD PASSES AND CODE IS PUSHED.
