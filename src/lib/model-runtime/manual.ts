/**
 * The manual fallback.
 *
 * When `MODEL_RUNTIME_MODE=manual` — or when the Hermes worker is simply not
 * running — a job still has to be doable. The fallback is not a degraded mode
 * bolted on at the end: it is the same job row, the same schema, and the same
 * validation, with a human in the worker's seat.
 *
 * The brief below is rendered for a person to read. It states the evidence rules
 * inline rather than assuming the operator remembers them, because the failure
 * this system is built to prevent — a plausible sentence with no source behind
 * it — is exactly what an unguided operator produces under time pressure.
 *
 * ChatGPT Deep Research is run manually through the owner's own subscription.
 * Nothing here automates or scrapes that interface, and nothing here calls a
 * separately billed model API.
 */
import { ResearchBrief, RESULT_SCHEMA_VERSION } from './schemas'

/** A skeleton the operator fills in. Kept in sync with ResearchResult by test. */
export function resultTemplate(platformSlug: string): string {
  return JSON.stringify(
    {
      schemaVersion: RESULT_SCHEMA_VERSION,
      platformSlug,
      findings: [
        {
          attribute: 'pricing.monthly_usd',
          statement: 'Example: the Pro plan costs 20 USD per month.',
          sourceUrl: 'https://example.com/pricing',
          sourceTitle: 'Pricing',
          sourceType: 'vendor_pricing',
          sourceExcerpt: 'Paste the exact sentence from the page here.',
          valueNumber: 20,
          unit: 'USD/month',
          validForDays: 90,
        },
      ],
      unanswered: [],
      operatorNotes: '',
    },
    null,
    2,
  )
}

/**
 * Renders a job brief as Markdown for an operator to work from.
 *
 * Returns a string rather than writing a file: the caller decides whether it is
 * downloaded, shown in the admin UI, or attached to an email.
 */
export function renderBriefMarkdown(args: {
  jobId: string
  kind: string
  brief: unknown
}): string {
  const parsed = ResearchBrief.safeParse(args.brief)
  if (!parsed.success) {
    return [
      `# Job ${args.jobId} — brief unavailable`,
      '',
      'The stored brief does not match the current brief schema, so it cannot be',
      'rendered safely. Re-issue the job with a corrected brief.',
    ].join('\n')
  }

  const brief = parsed.data
  const lines: string[] = []

  lines.push(`# Research brief — ${brief.platformName}`)
  lines.push('')
  lines.push(`- Job: \`${args.jobId}\``)
  lines.push(`- Kind: \`${args.kind}\``)
  lines.push(`- Platform: \`${brief.platformSlug}\``)
  lines.push('')

  lines.push('## Rules')
  lines.push('')
  lines.push(
    'Every finding must come from a page you actually opened, and must quote the exact sentence that supports it. If a question cannot be answered from a citable source, put it under `unanswered`. An unanswered question costs nothing; an unsourced answer cannot be published and wastes a review cycle.',
  )
  lines.push('')
  lines.push(
    'Prefer the vendor’s own documentation, pricing, and terms pages. A model summary is not a source. Do not paraphrase a number — copy it.',
  )
  lines.push('')

  lines.push('## Questions')
  lines.push('')
  for (const [i, question] of brief.questions.entries()) {
    lines.push(`${i + 1}. ${question}`)
  }
  lines.push('')

  if (brief.requiredAttributes.length > 0) {
    lines.push('## Attributes the rubric needs')
    lines.push('')
    for (const attribute of brief.requiredAttributes) {
      lines.push(`- \`${attribute}\``)
    }
    lines.push('')
  }

  if (brief.knownSourceUrls.length > 0) {
    lines.push('## Already captured')
    lines.push('')
    lines.push('These are on file. Re-read them if relevant, but do not re-capture.')
    lines.push('')
    for (const url of brief.knownSourceUrls) lines.push(`- ${url}`)
    lines.push('')
  }

  if (brief.notes) {
    lines.push('## Notes')
    lines.push('')
    lines.push(brief.notes)
    lines.push('')
  }

  lines.push('## Return format')
  lines.push('')
  lines.push('Paste JSON of exactly this shape back into the job:')
  lines.push('')
  lines.push('```json')
  lines.push(resultTemplate(brief.platformSlug))
  lines.push('```')
  lines.push('')

  return lines.join('\n')
}
