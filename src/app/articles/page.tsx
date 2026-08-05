import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'
import { formatArticleDate, getAllArticles } from '@/lib/content'

export const metadata: Metadata = {
  title: 'Articles and guides | PersonalAgents.com',
  description:
    'Guides on what personal AI agents are, how they differ from chatbots, how to evaluate a platform, and how to handle the privacy questions before you connect one to your accounts.',
  alternates: { canonical: '/articles/' },
}

export default function ArticlesIndexPage() {
  const articles = getAllArticles()

  return (
    <>
      <PageHeader
        eyebrow="Guides"
        title="Articles and guides"
        standfirst="Conceptual explanation and decision frameworks. These pages teach you how to evaluate personal agent platforms; they do not rank them."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <ol className="space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
          {articles.map((article) => (
            <li key={article.slug} className="bg-white">
              <Link
                href={`/articles/${article.slug}/`}
                className="group grid gap-3 p-7 transition-colors hover:bg-space-50 sm:grid-cols-12 sm:gap-8 sm:p-9"
              >
                <div className="sm:col-span-3">
                  <p className="font-mono text-xs uppercase tracking-[0.14em] text-kinetic-700">
                    {article.category}
                  </p>
                  <p className="mt-2 text-sm text-space-500">
                    <time dateTime={article.pubDate.toISOString()}>
                      {formatArticleDate(article.pubDate)}
                    </time>
                    <span aria-hidden="true"> · </span>
                    {article.readingMinutes} min read
                  </p>
                </div>
                <div className="sm:col-span-9">
                  <h2 className="text-xl group-hover:text-kinetic-700">
                    {article.title}
                  </h2>
                  <p className="mt-2 text-space-700">{article.description}</p>
                </div>
              </Link>
            </li>
          ))}
        </ol>
      </div>
    </>
  )
}
