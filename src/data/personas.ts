/**
 * Persona definitions for the /for/<slug>/ routes.
 *
 * EVIDENCE RULE — read before editing.
 *
 * These pages are public. Under the project's core value ("no unsupported public
 * statement, ever") nothing here may assert an outcome, a statistic, a ranking, or a
 * capability of a named commercial platform. The previous static site did exactly that
 * (see MIGRATION-CONTRACT.md §3) and the claims were fabricated.
 *
 * What is allowed here is a description of the *work* a role does and the *questions*
 * that role should ask when evaluating a personal agent. Those are statements about the
 * reader's own situation, not unverified assertions about the world.
 *
 * Platform-specific facts belong in the claims system, where each one carries a verified
 * evidence reference — not in this file.
 */

export type Persona = {
  /** Frozen by contracts/url-contract.json — never change without a contract revision. */
  slug: string
  /** Plural role name, e.g. "Executive Assistants". */
  name: string
  /** Page <h1>. */
  heading: string
  /** Meta description and hero standfirst. Descriptive, never promissory. */
  summary: string
  /** Concrete recurring work this role does. Descriptive of the job, not of any product. */
  workContexts: string[]
  /** What this role should weigh when comparing platforms. Questions, not answers. */
  evaluationPriorities: { title: string; detail: string }[]
  /** Constraints that commonly disqualify otherwise-capable tools for this role. */
  constraints: string[]
}

export const PERSONAS: readonly Persona[] = [
  {
    slug: 'executive-assistants-ai-agents',
    name: 'Executive Assistants',
    heading: 'Personal AI agents for executive assistants',
    summary:
      'What to weigh when evaluating a personal agent for calendar, inbox, and briefing work carried out on behalf of someone else.',
    workContexts: [
      'Scheduling and rescheduling across people who do not share a calendar system',
      'Triaging an inbox where the cost of missing one message is high',
      'Assembling briefing material before a meeting from mail, documents, and notes',
      'Tracking commitments made on someone else’s behalf and chasing the follow-ups',
    ],
    evaluationPriorities: [
      {
        title: 'Acting on behalf of another person',
        detail:
          'Assistants operate inside a principal’s accounts. Establish exactly whose credentials the agent uses, what it can send without review, and whether the principal can see the agent’s actions.',
      },
      {
        title: 'Reversibility of outbound actions',
        detail:
          'A wrongly sent message or a cancelled meeting cannot be undone by an audit log. Ask what the tool holds for review versus what it dispatches directly.',
      },
      {
        title: 'Calendar and mail coverage',
        detail:
          'Confirm the specific providers and account types in use are supported, including delegated and shared mailboxes, which are frequently excluded.',
      },
    ],
    constraints: [
      'Delegated-access and shared-mailbox support is a common gap',
      'Employer policy may restrict which tools may connect to corporate mail',
    ],
  },
  {
    slug: 'software-engineers-ai-agents',
    name: 'Software Engineers',
    heading: 'Personal AI agents for software engineers',
    summary:
      'What to weigh when evaluating a personal agent that reads a codebase, runs commands, or opens changes on your behalf.',
    workContexts: [
      'Reading unfamiliar code to answer a specific question',
      'Running builds, tests, and scripts and acting on the output',
      'Drafting changes and raising them for human review',
      'Keeping track of work in issue trackers and code review queues',
    ],
    evaluationPriorities: [
      {
        title: 'Execution boundary',
        detail:
          'An agent that can run commands can also delete work. Establish where execution happens, what filesystem and network access it has, and whether that boundary is enforced or merely requested.',
      },
      {
        title: 'Source code egress',
        detail:
          'Determine what leaves your machine, where it is processed, how long it is retained, and whether it is used for model training. Get this from the vendor’s own documentation, in writing.',
      },
      {
        title: 'Review before merge',
        detail:
          'The value of an agent that writes code depends entirely on the review gate in front of it. Confirm nothing reaches a shared branch without a human approving it.',
      },
    ],
    constraints: [
      'Employer policy usually governs which tools may touch proprietary source',
      'Repositories under regulatory or customer-contract restrictions may exclude hosted processing entirely',
    ],
  },
  {
    slug: 'content-creators-ai-agents',
    name: 'Content Creators',
    heading: 'Personal AI agents for content creators',
    summary:
      'What to weigh when evaluating a personal agent for research, drafting, scheduling, and audience correspondence.',
    workContexts: [
      'Gathering and organising research material for a piece',
      'Producing drafts and variants for different channels',
      'Scheduling publication across platforms with different formats',
      'Handling routine audience replies without losing your own voice',
    ],
    evaluationPriorities: [
      {
        title: 'Disclosure obligations',
        detail:
          'Platforms and advertisers increasingly require AI-assisted material to be labelled. Confirm the current rules for every channel you publish on before automating any part of the pipeline.',
      },
      {
        title: 'Rights in what it produces',
        detail:
          'Read the vendor’s terms on ownership of generated output and on whether your inputs train their models. These differ substantially between products.',
      },
      {
        title: 'Publishing under your own name',
        detail:
          'Anything an agent posts is attributable to you. Decide which surfaces it may publish to directly and which require you to approve first.',
      },
    ],
    constraints: [
      'Sponsorship contracts often restrict AI-generated deliverables',
      'Direct publishing access is a large blast radius for a small convenience gain',
    ],
  },
  {
    slug: 'digital-nomads-ai-agents',
    name: 'Digital Nomads',
    heading: 'Personal AI agents for digital nomads',
    summary:
      'What to weigh when evaluating a personal agent that has to work across borders, time zones, and unreliable connections.',
    workContexts: [
      'Coordinating travel, accommodation, and logistics across time zones',
      'Keeping client work moving while in transit',
      'Tracking expenses and paperwork across multiple currencies and jurisdictions',
      'Managing a working day that has no fixed office hours',
    ],
    evaluationPriorities: [
      {
        title: 'Availability by region',
        detail:
          'Products are not offered everywhere. Verify service availability and payment support for the countries you actually work from, not just your billing address.',
      },
      {
        title: 'Where your data is processed',
        detail:
          'Working across jurisdictions can change which rules apply to your data. Establish where processing and storage happen before you route client material through a tool.',
      },
      {
        title: 'Degraded connectivity',
        detail:
          'Ask what the tool does when the connection drops mid-task: whether work resumes, restarts, or is silently lost.',
      },
    ],
    constraints: [
      'Regional availability and payment methods are frequent blockers',
      'Client contracts may specify where their data is permitted to be processed',
    ],
  },
  {
    slug: 'students-ai-agents',
    name: 'Students',
    heading: 'Personal AI agents for students',
    summary:
      'What to weigh when evaluating a personal agent for study, research, and coursework — starting with what your institution permits.',
    workContexts: [
      'Finding and organising sources for an assignment',
      'Turning lectures and reading into revision material',
      'Keeping track of deadlines across several courses',
      'Working through problems where the goal is to learn the method, not obtain the answer',
    ],
    evaluationPriorities: [
      {
        title: 'Your institution’s rules come first',
        detail:
          'Academic misconduct policies vary by institution, department, and individual assignment. Check the rules that apply to your specific work before using any tool on it. Nothing on this site overrides them.',
      },
      {
        title: 'Citation integrity',
        detail:
          'Generated references are sometimes fabricated. Every citation must be opened and checked against the actual source before it goes in your work.',
      },
      {
        title: 'Cost over a full course',
        detail:
          'Compare the real annual cost against any student pricing, and check what happens to your material if you stop paying.',
      },
    ],
    constraints: [
      'Assignment-level rules override general institutional policy',
      'Some assessments prohibit these tools outright',
    ],
  },
  {
    slug: 'real-estate-agents-ai-agents',
    name: 'Real Estate Agents',
    heading: 'Personal AI agents for real estate agents',
    summary:
      'What to weigh when evaluating a personal agent for lead follow-up, listing preparation, and client correspondence.',
    workContexts: [
      'Responding to enquiries quickly, at any hour',
      'Preparing listing and marketing material from property details',
      'Keeping a CRM current without manual data entry',
      'Coordinating viewings, offers, and the paperwork trail behind them',
    ],
    evaluationPriorities: [
      {
        title: 'Regulated communication',
        detail:
          'Property advertising and client communication are regulated, and the rules differ by jurisdiction. Confirm what your licensing body requires before letting a tool send anything unreviewed.',
      },
      {
        title: 'Fair housing and advertising rules',
        detail:
          'Generated marketing copy can breach advertising rules without any intent to discriminate. Listing material needs human review against the rules that bind you.',
      },
      {
        title: 'Client data handling',
        detail:
          'You hold financial and personal information belonging to clients. Establish where it is stored and how long it is retained before connecting a CRM.',
      },
    ],
    constraints: [
      'Licensing bodies may require a named licensee to approve client communication',
      'Record-retention obligations may conflict with a vendor’s deletion policy',
    ],
  },
  {
    slug: 'financial-planners-ai-agents',
    name: 'Financial Planners',
    heading: 'Personal AI agents for financial planners',
    summary:
      'What to weigh when evaluating a personal agent in a regulated advisory practice, where supervision and record-keeping are not optional.',
    workContexts: [
      'Preparing for client meetings from portfolio and correspondence history',
      'Drafting documentation and file notes',
      'Monitoring deadlines, reviews, and reporting obligations',
      'Keeping the client record complete and retrievable',
    ],
    evaluationPriorities: [
      {
        title: 'Supervision and record-keeping',
        detail:
          'Regulators generally require client communication to be supervised and retained. Establish whether a tool can satisfy your specific obligations before it touches client correspondence — with your compliance function, not with a vendor sales page.',
      },
      {
        title: 'Nothing that resembles advice',
        detail:
          'Output that reads as a recommendation carries regulatory weight regardless of how it was produced. Draw the line explicitly and keep the tool behind it.',
      },
      {
        title: 'Client data protection',
        detail:
          'Financial data attracts specific obligations. Confirm processing location, retention, subprocessors, and breach notification in the contract.',
      },
    ],
    constraints: [
      'Compliance approval is normally required before adoption, not after',
      'Retention obligations frequently exceed what consumer tools guarantee',
    ],
  },
  {
    slug: 'healthcare-admins-ai-agents',
    name: 'Healthcare Administrators',
    heading: 'Personal AI agents for healthcare administrators',
    summary:
      'What to weigh when evaluating a personal agent in an environment where patient data is legally protected.',
    workContexts: [
      'Scheduling and rescheduling appointments',
      'Handling referral and authorisation paperwork',
      'Managing correspondence between patients, clinicians, and payers',
      'Keeping administrative records accurate and complete',
    ],
    evaluationPriorities: [
      {
        title: 'Patient data is legally protected',
        detail:
          'Protected health information may only be processed by a vendor under an appropriate agreement. Route this through your privacy officer or counsel. Absence of such an agreement is a hard stop, not a risk to weigh.',
      },
      {
        title: 'Contractual assurances, not marketing claims',
        detail:
          'Compliance is established by an executed agreement and the vendor’s documented controls. A badge on a website is not evidence.',
      },
      {
        title: 'Audit trail',
        detail:
          'Determine whether every access and action is logged in a form that satisfies your organisation’s audit requirements.',
      },
    ],
    constraints: [
      'Consumer-tier products commonly exclude protected health information in their terms',
      'Institutional procurement and security review normally apply',
    ],
  },
  {
    slug: 'ecommerce-managers-ai-agents',
    name: 'E-commerce Managers',
    heading: 'Personal AI agents for e-commerce managers',
    summary:
      'What to weigh when evaluating a personal agent that touches catalogue data, customer service, or anything connected to orders.',
    workContexts: [
      'Maintaining product catalogue and listing data across channels',
      'Handling routine customer service enquiries',
      'Monitoring inventory and reconciling stock',
      'Pulling reporting together from several systems',
    ],
    evaluationPriorities: [
      {
        title: 'Write access to a live store',
        detail:
          'Pricing and inventory changes take effect immediately and are visible to customers. Establish what the agent may change directly and what a human confirms first.',
      },
      {
        title: 'Payment and order data',
        detail:
          'Anything touching payment data carries obligations. Keep cardholder data out of general-purpose tools unless your payment provider and acquirer have approved it.',
      },
      {
        title: 'Customer-facing replies',
        detail:
          'An automated reply is a statement by your business, and may constitute a binding commitment. Decide which categories are answerable without review.',
      },
    ],
    constraints: [
      'Marketplace terms may restrict automated listing changes',
      'Payment-industry rules constrain where cardholder data may go',
    ],
  },
  {
    slug: 'research-scientists-ai-agents',
    name: 'Research Scientists',
    heading: 'Personal AI agents for research scientists',
    summary:
      'What to weigh when evaluating a personal agent for literature work, data handling, and writing, where provenance has to hold up.',
    workContexts: [
      'Searching and screening literature',
      'Extracting and organising data from papers and datasets',
      'Drafting and revising manuscripts and grant material',
      'Keeping a record of methods that others can reproduce',
    ],
    evaluationPriorities: [
      {
        title: 'Every citation gets checked',
        detail:
          'Generated references can be plausible and wrong. Each one must be resolved to the actual source before it enters a manuscript. This is not negotiable in published work.',
      },
      {
        title: 'Publisher and funder policy',
        detail:
          'Journals and funders have disclosure requirements for AI-assisted work, and they differ. Check the specific policies that apply to your submission.',
      },
      {
        title: 'Unpublished data and confidential review',
        detail:
          'Unpublished results and material under peer review carry confidentiality obligations. Establish the vendor’s retention and training policy before that material goes anywhere near a tool.',
      },
    ],
    constraints: [
      'Peer review material is normally confidential and cannot be uploaded',
      'Institutional data-governance rules may restrict processing location',
    ],
  },
] as const

export const PERSONA_SLUGS: readonly string[] = PERSONAS.map((p) => p.slug)

export function getPersona(slug: string): Persona | undefined {
  return PERSONAS.find((p) => p.slug === slug)
}
