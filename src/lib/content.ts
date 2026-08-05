/**
 * Article content loader.
 *
 * Articles are markdown files on disk, read at build time. Frontmatter is parsed
 * with `yaml` and validated with Zod, so a malformed or incomplete article fails
 * the build rather than rendering a half-empty page in production.
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'

const ARTICLES_DIR = path.join(process.cwd(), 'src/content/articles')

const FrontmatterSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  pubDate: z.coerce.date(),
  category: z.string().min(1),
  featured: z.boolean().default(false),
})

export type Article = {
  slug: string
  title: string
  description: string
  pubDate: Date
  category: string
  featured: boolean
  body: string
  readingMinutes: number
}

const FRONTMATTER_DELIMITER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/

/** Splits a markdown file into its YAML frontmatter block and its body. */
export function splitFrontmatter(raw: string): {
  frontmatter: string
  body: string
} {
  const match = FRONTMATTER_DELIMITER.exec(raw)
  if (!match) return { frontmatter: '', body: raw }
  return { frontmatter: match[1] ?? '', body: raw.slice(match[0].length) }
}

/** Average adult prose rate; used only as a reader courtesy, never as a claim. */
const WORDS_PER_MINUTE = 220

export function estimateReadingMinutes(body: string): number {
  const words = body.trim().split(/\s+/).filter(Boolean).length
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE))
}

function parseArticle(fileName: string, raw: string): Article {
  const slug = fileName.replace(/\.md$/, '')
  const { frontmatter, body } = splitFrontmatter(raw)

  if (!frontmatter) {
    throw new Error(`Article "${fileName}" has no frontmatter block.`)
  }

  const result = FrontmatterSchema.safeParse(parseYaml(frontmatter))
  if (!result.success) {
    throw new Error(
      `Article "${fileName}" has invalid frontmatter: ${result.error.message}`,
    )
  }

  return {
    slug,
    ...result.data,
    body,
    readingMinutes: estimateReadingMinutes(body),
  }
}

let cache: Article[] | null = null

/** All articles, newest first. Cached for the lifetime of the build process. */
export function getAllArticles(): Article[] {
  if (cache) return cache

  const files = readdirSync(ARTICLES_DIR).filter((f) => f.endsWith('.md'))
  const articles = files.map((file) =>
    parseArticle(file, readFileSync(path.join(ARTICLES_DIR, file), 'utf8')),
  )

  articles.sort((a, b) => b.pubDate.getTime() - a.pubDate.getTime())
  cache = articles
  return articles
}

export function getArticle(slug: string): Article | undefined {
  return getAllArticles().find((a) => a.slug === slug)
}

export function getArticleSlugs(): string[] {
  return getAllArticles().map((a) => a.slug)
}

export function formatArticleDate(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date)
}
