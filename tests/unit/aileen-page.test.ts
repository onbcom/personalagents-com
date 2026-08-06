/**
 * /aileen/ is coming-soon-only, and permanently so for Phase 5 (correction,
 * 2026-08-06): Mike authorized Aileen as a visible, inert entry point with
 * honest "not live yet" copy, and kept VoiceGenie disabled — he did not
 * authorize a separate Aileen launch-list signup form/email workflow. 05-03's
 * original build wired exactly that (a `<form>` calling `subscribe()` via a
 * `'use server'` action) before this correction removed it.
 *
 * These tests read the page's source directly, the same way
 * tests/unit/url-contract.test.ts inspects source files rather than
 * rendering them — this repo's Vitest config runs in a plain `node`
 * environment with no DOM/React-rendering harness, and there is nothing in
 * `src/app/aileen/` beyond static JSX worth extracting into a testable view
 * model.
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const AILEEN_DIR = path.join(REPO_ROOT, 'src/app/aileen')
const PAGE_PATH = path.join(AILEEN_DIR, 'page.tsx')
const ACTIONS_PATH = path.join(AILEEN_DIR, 'actions.ts')

function pageSource(): string {
  return readFileSync(PAGE_PATH, 'utf8')
}

describe('/aileen/ has no submission form or server action', () => {
  it('the actions.ts server action file was removed, not just unlinked', () => {
    expect(existsSync(ACTIONS_PATH)).toBe(false)
  })

  it('renders no <form> element', () => {
    expect(pageSource()).not.toMatch(/<form\b/i)
  })

  it('declares no server action ("use server") anywhere in the route', () => {
    expect(pageSource()).not.toMatch(/use server/)
  })

  it('never imports from a local actions module', () => {
    expect(pageSource()).not.toMatch(/from ['"]\.\/actions['"]/)
  })

  it('never calls subscribe() or checkRateLimit(), and never imports the email subscriptions module', () => {
    const source = pageSource()
    expect(source).not.toMatch(/subscribe\s*\(/)
    expect(source).not.toMatch(/checkRateLimit\s*\(/)
    expect(source).not.toMatch(/lib\/email\/subscriptions/)
  })

  it('renders no email input or submit button', () => {
    const source = pageSource()
    expect(source).not.toMatch(/type=["']email["']/)
    expect(source).not.toMatch(/type=["']submit["']/)
  })
})

describe('/aileen/ has no voice call path', () => {
  it('never renders a tel: link', () => {
    expect(pageSource()).not.toMatch(/tel:/)
  })

  it('never branches on the voice-enabled feature flag', () => {
    const source = pageSource()
    expect(source).not.toMatch(/voiceEnabled/)
    expect(source).not.toMatch(/VOICE_ENABLED/)
  })

  it('never mentions VoiceGenie', () => {
    expect(pageSource()).not.toMatch(/voicegenie/i)
  })
})

describe('/aileen/ shows only honest coming-soon copy', () => {
  it('states plainly that Aileen is not live yet', () => {
    expect(pageSource()).toMatch(/isn&apos;t live yet|is not live yet/)
  })

  it('does not imply a signup confirmation or a launch list', () => {
    const source = pageSource()
    expect(source).not.toMatch(/launch list/i)
    expect(source).not.toMatch(/confirmation link/i)
  })
})
