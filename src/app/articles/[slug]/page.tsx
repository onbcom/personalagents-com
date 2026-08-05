import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import {
  formatArticleDate,
  getArticle,
  getArticleSlugs,
  getAllArticles,
} from '@/lib/content'
import { extractHeadings, renderMarkdown } from '@/lib/markdown'

export const dynamicParams = false

export function generateStaticParams() {
  return getArticleSlugs().map((slug) => ({ slug }))
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>
}): Promise<Metadata> {
  const { slug } = await params
  const article = getArticle(slug)
  if (!article) return {}

  return {
    title: `${article.title} | PersonalAgents.com`,
    description: article.description,
    alternates: { canonical: `/articles/${article.slug}/` },
    openGraph: {
      type: 'article',
      title: article.title,
      description: article.description,
      publishedTime: article.pubDate.toISOString(),
    },
  }
}

export default async function ArticlePage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  const article = getArticle(slug)
  if (!article) notFound()

  const headings = extractHeadings(article.body)
  const others = getAllArticles()
    .filter((a) => a.slug !== article.slug)
    .slice(0, 3)

  return (
    <>
      <header className="border-b border-space-200 bg-space-950">
        <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
          <p className="font-mono text-xs uppercase tracking-[0.2em] text-kinetic-400">
            {article.category}
          </p>
          <h1 className="mt-4 max-w-3xl text-4xl text-white sm:text-5xl">
            {article.title}
          </h1>
          <p className="mt-5 max-w-2xl text-lg text-space-300">
            {article.description}
          </p>
          <p className="mt-6 text-sm text-space-400">
            <time dateTime={article.pubDate.toISOString()}>
              {formatArticleDate(article.pubDate)}
            </time>
            <span aria-hidden="true"> · </span>
            {article.readingMinutes} min read
          </p>
        </div>
      </header>

      <div className="mx-auto grid max-w-6xl gap-12 px-5 py-16 lg:grid-cols-12 lg:py-20">
        {headings.length > 1 ? (
          <nav
            aria-label="On this page"
            className="lg:col-span-3 lg:sticky lg:top-24 lg:self-start"
          >
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
              On this page
            </h2>
            <ul className="mt-4 space-y-2 border-l border-space-200 text-sm">
              {headings.map((h) => (
                <li
                  key={h.id}
                  className={h.depth === 3 ? 'pl-7' : 'pl-4'}
                >
                  <a
                    href={`#${h.id}`}
                    className="text-space-600 transition-colors hover:text-kinetic-700"
                  >
                    {h.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}

        <article
          className={
            headings.length > 1
              ? 'prose-editorial lg:col-span-8 lg:col-start-5'
              : 'prose-editorial lg:col-span-8'
          }
        >
          {renderMarkdown(article.body)}
        </article>
      </div>

      {others.length > 0 ? (
        <section className="border-t border-space-200 bg-white">
          <div className="mx-auto max-w-6xl px-5 py-16">
            <h2 className="text-2xl">Keep reading</h2>
            <ul className="mt-8 grid gap-px overflow-hidden rounded-card border border-space-200 bg-space-200 sm:grid-cols-3">
              {others.map((other) => (
                <li key={other.slug} className="bg-white">
                  <Link
                    href={`/articles/${other.slug}/`}
                    className="group block h-full p-6 transition-colors hover:bg-space-50"
                  >
                    <p className="font-mono text-xs uppercase tracking-[0.14em] text-kinetic-700">
                      {other.category}
                    </p>
                    <h3 className="mt-3 text-lg group-hover:text-kinetic-700">
                      {other.title}
                    </h3>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}
    </>
  )
}
