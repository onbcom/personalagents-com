import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'What is a personal AI agent? | PersonalAgents.com',
  description:
    'A personal AI agent is software that takes actions on your behalf toward a goal you set, rather than only answering questions. What that means in practice, and where the boundary sits.',
  alternates: { canonical: '/what-is-an-agent/' },
}

const DISTINCTIONS = [
  {
    label: 'Assistant',
    summary: 'Responds when asked',
    detail:
      'You ask a question and get an answer. Nothing happens in the world unless you act on it yourself. The output is text, and you remain the one who does things.',
  },
  {
    label: 'Assistant with tools',
    summary: 'Fetches and acts within a turn',
    detail:
      'The same conversation, except the software can search, read a document, or call a service to answer you. It still only acts inside the exchange you started, and stops when it replies.',
  },
  {
    label: 'Agent',
    summary: 'Pursues a goal across steps',
    detail:
      'You describe an outcome rather than a step. The software plans, takes several actions, reacts to what it finds, and continues until it decides it is done. It may act when you are not watching.',
  },
] as const

const CAPABILITY_QUESTIONS = [
  {
    question: 'What can it actually reach?',
    detail:
      'An agent is bounded by the accounts and systems it is connected to. The useful question is never "how capable is the model" but "what has it been given access to, and what can it do with that access".',
  },
  {
    question: 'What can it do without asking?',
    detail:
      'The difference between a tool that drafts a reply and one that sends it is the entire risk profile. Establish which actions are taken autonomously and which wait for confirmation.',
  },
  {
    question: 'What happens when it is wrong?',
    detail:
      'Agents fail in ways that look confident. Ask which of its actions are reversible, whether there is a log of what it did, and how you find out that something went wrong.',
  },
  {
    question: 'Where does your data go?',
    detail:
      'Connecting an agent to your mail or files means that content is processed somewhere. Establish where, how long it is kept, who can see it, and whether it trains a model — from the vendor’s documentation.',
  },
] as const

export default function WhatIsAnAgentPage() {
  return (
    <>
      <PageHeader
        eyebrow="Fundamentals"
        title="What is a personal AI agent?"
        standfirst="An agent is software that takes actions on your behalf toward a goal you set, instead of only answering when spoken to. That one difference is what changes the questions worth asking."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="max-w-2xl">
          <h2 className="text-2xl sm:text-3xl">
            The distinction that matters
          </h2>
          <p className="mt-4 text-space-700">
            &ldquo;Agent&rdquo; is applied loosely in product marketing, often
            to things that are not agents. The practical boundary is autonomy:
            how far the software gets on its own before it needs you again.
          </p>
        </div>

        <ol className="mt-12 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
          {DISTINCTIONS.map((item, index) => (
            <li
              key={item.label}
              className="grid gap-4 bg-white p-7 sm:grid-cols-12 sm:gap-8 sm:p-9"
            >
              <div className="sm:col-span-4">
                <span className="font-mono text-sm text-kinetic-600">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <h3 className="mt-2 text-lg">{item.label}</h3>
                <p className="mt-1 text-sm text-space-500">{item.summary}</p>
              </div>
              <p className="text-space-700 sm:col-span-8">{item.detail}</p>
            </li>
          ))}
        </ol>

        <section className="mt-20 grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <h2 className="text-2xl sm:text-3xl">
              Four questions worth more than any feature list
            </h2>
            <p className="mt-4 text-space-700">
              Feature comparisons date quickly. These questions stay useful,
              and the answers are usually available in a vendor&rsquo;s own
              documentation if you look for them.
            </p>
            <Link
              href="/articles/what-are-personal-ai-agents/"
              className="mt-7 inline-block font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
            >
              Read the longer guide
            </Link>
          </div>

          <dl className="space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200 lg:col-span-7">
            {CAPABILITY_QUESTIONS.map((item) => (
              <div key={item.question} className="bg-white p-7">
                <dt className="text-lg">{item.question}</dt>
                <dd className="mt-2 text-space-700">{item.detail}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </>
  )
}
