/**
 * Governance tests.
 *
 * These encode the non-negotiable rules from
 * IMPLEMENTATION-AMENDMENT-2026-08-05.md as executable checks, so a future
 * change that violates them fails CI instead of shipping.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { scanRepository } from '../../scripts/secret-scan'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

function readJson(rel: string): unknown {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8'))
}

describe('no separately billed model API', () => {
  const pkg = readJson('package.json') as {
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
  }
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies }

  const FORBIDDEN_PACKAGE_PATTERNS = [
    /^@anthropic-ai\//,
    /^openai$/,
    /^@google\/generative-ai$/,
    /^@mistralai\//,
    /^cohere-ai$/,
    /^langchain/,
    /^@langchain\//,
    /^ollama$/,
  ]

  it('declares no model-provider SDK as a dependency', () => {
    const offenders = Object.keys(allDeps).filter((name) =>
      FORBIDDEN_PACKAGE_PATTERNS.some((re) => re.test(name)),
    )
    expect(offenders).toEqual([])
  })

  it('does not reference a model-provider API key in .env.example', () => {
    const env = readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8')
    const declaredVars = env
      .split('\n')
      .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
      .map((line) => line.split('=')[0])

    const offenders = declaredVars.filter((name) =>
      /^(?:ANTHROPIC|OPENAI|CLAUDE|GEMINI|MISTRAL|COHERE|GROQ)_/.test(
        name ?? '',
      ),
    )
    expect(offenders).toEqual([])
  })

  it('only permits hermes_job or manual as MODEL_RUNTIME_MODE', () => {
    const env = readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8')
    const match = env.match(/^MODEL_RUNTIME_MODE=(.*)$/m)
    expect(match).not.toBeNull()
    expect(['hermes_job', 'manual']).toContain(match?.[1]?.trim())
  })

  it('finds no credentials or paid-model references in tracked files', () => {
    expect(scanRepository()).toEqual([])
  })
})

describe('URL preservation contract', () => {
  const contract = readJson('contracts/url-contract.json') as {
    paths: Array<{ path: string }>
    rules: { canonical_form: string }
  }

  it('freezes all 22 indexed URLs', () => {
    expect(contract.paths).toHaveLength(22)
  })

  it('requires the trailing-slash canonical form', () => {
    expect(contract.rules.canonical_form).toBe('trailing_slash')
    for (const entry of contract.paths) {
      expect(entry.path.endsWith('/')).toBe(true)
    }
  })

  it('is enforced by next.config trailingSlash', () => {
    const cfg = readFileSync(path.join(REPO_ROOT, 'next.config.ts'), 'utf8')
    expect(cfg).toMatch(/trailingSlash:\s*true/)
  })
})

describe('deployment safety', () => {
  it('has no committed .env file', () => {
    const tracked = execFileSync('git', ['ls-files'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }).split('\n')

    const offenders = tracked.filter(
      (f) => f === '.env' || /^\.env\.(?!example$)/.test(f),
    )
    expect(offenders).toEqual([])
  })
})
