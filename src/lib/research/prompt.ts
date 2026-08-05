/**
 * The standardized manual Deep Research prompt.
 *
 * This is a document a person copies into ChatGPT. It is not a request body.
 * Nothing in this module — or anywhere downstream of it — calls a model
 * provider, holds a provider key, or automates the ChatGPT interface; the
 * separation is deliberate and is required by
 * IMPLEMENTATION-AMENDMENT-2026-08-05.md and SPEC.md §8.1.
 *
 * The prompt is the only instruction the operator reads before running the
 * report, so it states the same evidence rules the intake will enforce. A
 * prompt that asks for prose and an intake that demands citations would make
 * the intake a trap; keeping them in one file, tested against each other, is
 * what stops them drifting apart.
 */

/**
 * Bumped when the prompt changes in a way that makes an older report's shape
 * no longer what the current parser expects. Stored on every intake so a report
 * stays interpretable after the prompt moves on.
 */
export const DEEP_RESEARCH_PROMPT_VERSION = 'deep-research/1'

/** The terminal marker the intake uses to tell a complete report from a truncated one. */
export const COMPLETENESS_MARKER = 'RESEARCH COMPLETE'

/** The sections a baseline report must contain, in order. */
export const REQUIRED_SECTIONS: readonly string[] = [
  'Identity and availability',
  'Pricing',
  'Capabilities',
  'Integrations',
  'Data handling and privacy',
  'Limitations and known issues',
  'Citation inventory',
]

export interface DeepResearchPromptInput {
  platformName: string
  platformSlug: string
  homepageUrl?: string | null
  /** Correlates the pasted report back to the run this prompt started. */
  researchRunId: string
  /** Platform-specific questions, appended to the standard set. */
  extraQuestions?: readonly string[]
}

/**
 * Renders the prompt for one platform and one research run.
 *
 * Pure and synchronous: the same input always produces the same text, which is
 * what lets the version constant above mean something.
 */
export function renderDeepResearchPrompt(input: DeepResearchPromptInput): string {
  const homepage = input.homepageUrl?.trim() || '(no homepage on file — find it first)'
  const lines: string[] = []

  lines.push(`# Deep Research — ${input.platformName}`)
  lines.push('')
  lines.push(`- Prompt version: ${DEEP_RESEARCH_PROMPT_VERSION}`)
  lines.push(`- Research run id: ${input.researchRunId}`)
  lines.push(`- Platform slug: ${input.platformSlug}`)
  lines.push(`- Vendor homepage: ${homepage}`)
  lines.push('')
  lines.push(
    'Paste everything below this line into ChatGPT with Deep Research selected. ' +
      'Start the run, wait for it to finish, then bring the whole report back to ' +
      'the intake page unedited.',
  )
  lines.push('')
  lines.push('---')
  lines.push('')

  lines.push(
    `Research the personal AI agent platform **${input.platformName}** (${homepage}) ` +
      'and produce a report I can publish facts from. I will check every statement ' +
      'you make against the page you took it from, so a claim I cannot check is ' +
      'worse to me than no claim at all.',
  )
  lines.push('')

  lines.push('## Rules')
  lines.push('')
  lines.push(
    '1. Every factual statement must carry an inline link to the page you took it ' +
      'from, and a **verbatim** quotation of the sentence on that page that ' +
      'supports it. Do not paraphrase a number, a price, or a limit — copy it.',
  )
  lines.push(
    '2. Prefer the vendor’s own documentation, pricing, and terms pages. ' +
      'A third-party summary is acceptable only when the vendor is silent, and must ' +
      'be labelled as third-party.',
  )
  lines.push(
    '3. If you cannot answer a question from a citable source, put the question ' +
      'under "Unanswered" and say what you looked at. Leaving it out is worse; ' +
      'guessing is much worse.',
  )
  lines.push(
    '4. State the plan, region, and date each price or limit applies to. A price ' +
      'with no plan attached cannot be published.',
  )
  lines.push(
    '5. Do not describe the product in marketing language. I need what it does, ' +
      'what it costs, and where that is written down.',
  )
  lines.push('')

  lines.push('## Sections, in this order')
  lines.push('')
  for (const [index, section] of REQUIRED_SECTIONS.entries()) {
    lines.push(`${index + 1}. ${section}`)
  }
  lines.push('')
  lines.push(
    'The final section, "Citation inventory", must list every URL you cited, one ' +
      'per line, as a plain link. It is the list I fetch and snapshot, so a URL ' +
      'that appears in the body but not in the inventory will be lost.',
  )
  lines.push('')

  lines.push('## Questions to answer')
  lines.push('')
  for (const [index, question] of STANDARD_QUESTIONS.entries()) {
    lines.push(`${index + 1}. ${question}`)
  }
  if (input.extraQuestions && input.extraQuestions.length > 0) {
    lines.push('')
    lines.push('Platform-specific:')
    lines.push('')
    for (const question of input.extraQuestions) lines.push(`- ${question}`)
  }
  lines.push('')

  lines.push('## Finishing')
  lines.push('')
  lines.push('End the report with this checklist, filled in:')
  lines.push('')
  lines.push('```text')
  for (const section of REQUIRED_SECTIONS) lines.push(`- [ ] ${section}`)
  lines.push('- [ ] Every statement has an inline link and a verbatim quotation')
  lines.push('- [ ] Citation inventory lists every URL cited above')
  lines.push('```')
  lines.push('')
  lines.push(
    `Then, on its own final line, write exactly: ${COMPLETENESS_MARKER} ` +
      `(run ${input.researchRunId})`,
  )
  lines.push('')
  lines.push(
    'That last line is how I detect a report that was cut off mid-generation. ' +
      'Do not write it unless the checklist above it is genuinely complete.',
  )
  lines.push('')

  return lines.join('\n')
}

/**
 * The standard question set every baseline report answers.
 *
 * These map onto the attributes the recommendation rubric needs, which is why
 * they are phrased as answerable questions rather than topics: a topic produces
 * prose, and prose cannot be scored.
 */
export const STANDARD_QUESTIONS: readonly string[] = [
  'What is the product officially called, and who publishes it?',
  'Which countries or regions can sign up today, and where is that stated?',
  'What does each paid plan cost per month, and is there a free plan or trial?',
  'Does it keep memory across sessions, and for how long?',
  'Can it run scheduled or triggered actions without a person present?',
  'Which third-party applications can it act in, and does acting require per-action confirmation?',
  'Can it browse the web, and can it take actions on a web page?',
  'What is the data retention policy, and is customer data used for model training?',
  'Is there a documented human-confirmation step before irreversible actions?',
  'What are the published rate limits, usage caps, or fair-use limits?',
  'What does the vendor itself list as current limitations or known issues?',
  'When was the documentation you used last updated?',
]
