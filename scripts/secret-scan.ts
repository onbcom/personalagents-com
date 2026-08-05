/**
 * Secret scan — a build gate, not a linter.
 *
 * Scans every git-tracked file for (a) credential-shaped literals and (b) any
 * reference to a separately billed model-provider API. The second check is a
 * governance control: IMPLEMENTATION-AMENDMENT-2026-08-05.md forbids adding a
 * model-provider key or SDK, and a rule that is only written in a document
 * eventually gets violated by accident.
 *
 * Exits non-zero on any finding.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'

type Finding = {
  file: string
  line: number
  rule: string
  detail: string
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..')

/** Files whose whole purpose is to name the forbidden things. */
const GOVERNANCE_DOC_ALLOWLIST = new Set([
  'scripts/secret-scan.ts',
  'IMPLEMENTATION-AMENDMENT-2026-08-05.md',
  'MIGRATION-CONTRACT.md',
  'README.md',
  'CLAUDE.md',
  '.env.example',
  'tests/unit/governance.test.ts',
])

/** Never scan binary-ish or vendored paths. */
const SKIP_PREFIXES = ['docs/legacy-astro/', 'public/', '.verification/']
const SKIP_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.svg',
  '.webp',
  '.pdf',
  '.woff',
  '.woff2',
  '.zip',
])

const CREDENTIAL_RULES: Array<{ rule: string; re: RegExp; detail: string }> = [
  {
    rule: 'aws-access-key-id',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    detail: 'AWS/R2 access key id literal',
  },
  {
    rule: 'google-oauth-secret',
    re: /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/,
    detail: 'Google OAuth client secret literal',
  },
  {
    rule: 'private-key-block',
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
    detail: 'private key block',
  },
  {
    rule: 'postgres-url-with-password',
    re: /postgres(?:ql)?:\/\/[^\s:@/]+:(?!REPLACE\b)[^\s:@/]{6,}@/i,
    detail: 'PostgreSQL URL containing a real password',
  },
  {
    rule: 'github-token',
    re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
    detail: 'GitHub token literal',
  },
  {
    rule: 'slack-token',
    re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
    detail: 'Slack token literal',
  },
]

const FORBIDDEN_MODEL_RULES: Array<{ rule: string; re: RegExp; detail: string }> =
  [
    {
      rule: 'anthropic-api-key',
      re: /\bsk-ant-[A-Za-z0-9_-]{10,}/,
      detail: 'Anthropic API key literal',
    },
    {
      rule: 'openai-api-key',
      re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/,
      detail: 'OpenAI API key literal',
    },
    {
      rule: 'model-provider-env-var',
      re: /\b(?:ANTHROPIC|OPENAI|CLAUDE|GEMINI|MISTRAL|COHERE|GROQ)_API_KEY\b/,
      detail:
        'model-provider API key env var — forbidden by the no-paid-model amendment',
    },
    {
      rule: 'model-provider-sdk-import',
      re: /(?:from|require\()\s*['"](?:@anthropic-ai\/|openai|@google\/generative-ai|@mistralai\/|cohere-ai)/,
      detail:
        'model-provider SDK import — forbidden by the no-paid-model amendment',
    },
    {
      rule: 'model-provider-endpoint',
      re: /https:\/\/api\.(?:anthropic\.com|openai\.com)\b/,
      detail:
        'direct model-provider API endpoint — forbidden by the no-paid-model amendment',
    },
  ]

function trackedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return out.split('\0').filter(Boolean)
}

function shouldScan(file: string): boolean {
  if (SKIP_PREFIXES.some((p) => file.startsWith(p))) return false
  if (SKIP_EXTENSIONS.has(path.extname(file).toLowerCase())) return false
  const abs = path.join(REPO_ROOT, file)
  try {
    // Skip anything large enough to be a lockfile-sized artifact of no interest.
    if (statSync(abs).size > 2 * 1024 * 1024) return false
  } catch {
    return false
  }
  return true
}

export function scanRepository(): Finding[] {
  const findings: Finding[] = []

  for (const file of trackedFiles()) {
    if (!shouldScan(file)) continue

    let content: string
    try {
      content = readFileSync(path.join(REPO_ROOT, file), 'utf8')
    } catch {
      continue
    }
    if (content.includes('\u0000')) continue

    const isGovernanceDoc = GOVERNANCE_DOC_ALLOWLIST.has(file)
    const rules = isGovernanceDoc
      ? CREDENTIAL_RULES
      : [...CREDENTIAL_RULES, ...FORBIDDEN_MODEL_RULES]

    const lines = content.split('\n')
    lines.forEach((line, index) => {
      for (const { rule, re, detail } of rules) {
        if (re.test(line)) {
          findings.push({ file, line: index + 1, rule, detail })
        }
      }
    })
  }

  return findings
}

function main(): void {
  const findings = scanRepository()

  if (findings.length === 0) {
    console.warn('secret-scan: clean — no credentials or paid-model references')
    return
  }

  console.error(`secret-scan: ${findings.length} finding(s)\n`)
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line}  [${f.rule}] ${f.detail}`)
  }
  process.exitCode = 1
}

main()
