/**
 * Seeds the isolated Neon preview branch (`personalagents-preview` /
 * `storybrand-integration`) with a small, clearly-labeled `Preview Demo — *`
 * dataset that exercises the finder's deterministic outcomes.
 *
 * INTPREV-10: the exact dataset below must be shown to and explicitly
 * approved by Mike (see 05-04-PLAN.md Task 3) before this script is ever run
 * against a real database. Writing this file does not run it — nothing here
 * executes until `pnpm db:seed:preview` is invoked deliberately, with the
 * preview branch's `DATABASE_URL` in the environment.
 *
 * Safety, mirrored from scripts/migrate.ts's philosophy of failing loudly
 * rather than guessing:
 *   1. This script reads its connection string exactly like the rest of the
 *      application does — `DATABASE_URL` (see src/lib/db.ts), falling back to
 *      `MIGRATION_DATABASE_URL` only when `DATABASE_URL` is unset, since that
 *      is the name the preview branch's migration-role credential is stored
 *      under (see 05-02-SUMMARY.md). Never hardcoded.
 *   2. It refuses to run unless the resolved connection string's host is
 *      positively identified as the documented preview endpoint
 *      (`ep-weathered-mud-ax19vmlm`). `SEED_CONFIRM_PREVIEW=true` is a narrow
 *      escape hatch for a host that isn't yet catalogued, and even then it
 *      still refuses if the host looks production-flavoured.
 *   3. It never runs an unscoped write against `platforms`. Platforms are
 *      upserted one at a time by their unique `slug`; claims for those exact
 *      platform ids are deleted and re-inserted; sources are upserted by
 *      their unique `storage_key`. Nothing here can ever touch a row this
 *      script did not itself create, no matter what else lives in the
 *      target database.
 */
import { closePool, sql, sqlOne } from '../src/lib/db'

// ---------------------------------------------------------------------------
// Guard: this script may only ever run against the preview branch.
// ---------------------------------------------------------------------------

/** The read-write endpoint documented for personalagents-preview / storybrand-integration. */
const PREVIEW_HOST_FRAGMENT = 'ep-weathered-mud-ax19vmlm'

/** A crude but deliberately conservative net for anything that looks like production. */
const PRODUCTION_HOST_PATTERN = /prod/i

function resolveConnectionString(): string {
  const url = process.env.DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL
  if (!url) {
    throw new Error(
      'Neither DATABASE_URL nor MIGRATION_DATABASE_URL is set. This script needs the ' +
        'storybrand-integration preview branch connection string. See .env.example.',
    )
  }
  return url
}

function assertPreviewBranch(connectionString: string): void {
  let host: string
  try {
    host = new URL(connectionString).hostname
  } catch {
    throw new Error(
      'Refusing to seed: the resolved connection string is not a parseable URL, so its ' +
        'host cannot be verified as the preview branch endpoint.',
    )
  }

  if (host.includes(PREVIEW_HOST_FRAGMENT)) {
    return
  }

  const explicitOverride = process.env.SEED_CONFIRM_PREVIEW === 'true'
  const looksProduction = PRODUCTION_HOST_PATTERN.test(host)

  if (explicitOverride && !looksProduction) {
    console.warn(
      `[seed] WARNING: host "${host}" does not match the documented preview endpoint ` +
        `(${PREVIEW_HOST_FRAGMENT}). Proceeding only because SEED_CONFIRM_PREVIEW=true was ` +
        'set explicitly and the host does not look production-flavoured. This is an escape ' +
        'hatch for an uncatalogued host, not a way around the guard.',
    )
    return
  }

  throw new Error(
    `Refusing to seed: connection host "${host}" is not the documented preview endpoint ` +
      `(${PREVIEW_HOST_FRAGMENT}). This script writes only to the isolated ` +
      'personalagents-preview / storybrand-integration branch. If this really is that branch ' +
      'under an endpoint not yet catalogued here, set SEED_CONFIRM_PREVIEW=true explicitly ' +
      '(refused anyway if the host looks production-flavoured).',
  )
}

// ---------------------------------------------------------------------------
// The approved-for-proposal dataset (see 05-04-PLAN.md <specifics> — do not
// change without re-running the Task 3 approval checkpoint)
// ---------------------------------------------------------------------------

type ClaimSeed = {
  attribute: string
  valueText?: string
  valueNumber?: number
  valueBoolean?: boolean
  unit?: string
  statement: string
  sourceExcerpt: string
}

type PlatformSeed = {
  slug: string
  name: string
  vendor: string
  homepageUrl: string
  claims: ClaimSeed[]
}

const PLATFORM_NAME_PREFIX = 'Preview Demo — '

const SEED_PLATFORMS: PlatformSeed[] = [
  {
    slug: 'preview-demo-full-match',
    name: `${PLATFORM_NAME_PREFIX}Full Match`,
    vendor: 'Preview Demo Vendor',
    homepageUrl: 'https://example.com/preview-demo/full-match',
    claims: [
      {
        attribute: 'fits_context',
        valueText: 'business',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform verified to fit business use.',
        sourceExcerpt: 'Preview demo fixture: fits_context=business.',
      },
      {
        attribute: 'control_boundary_max',
        valueText: 'autonomous',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform verified to support autonomous operation.',
        sourceExcerpt: 'Preview demo fixture: control_boundary_max=autonomous.',
      },
      {
        attribute: 'supports_app_email',
        valueBoolean: true,
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious platform supports email.',
        sourceExcerpt: 'Preview demo fixture: supports_app_email=true.',
      },
      {
        attribute: 'supports_app_calendar',
        valueBoolean: true,
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious platform supports calendar.',
        sourceExcerpt: 'Preview demo fixture: supports_app_calendar=true.',
      },
      {
        attribute: 'monthly_price_usd',
        valueNumber: 40,
        unit: 'usd_per_month',
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious monthly price of $40.',
        sourceExcerpt: 'Preview demo fixture: monthly_price_usd=40.',
      },
      {
        attribute: 'integration_count',
        valueNumber: 15,
        unit: 'count',
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious integration count of 15.',
        sourceExcerpt: 'Preview demo fixture: integration_count=15.',
      },
      {
        attribute: 'local_data_storage',
        valueBoolean: true,
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform stores data locally.',
        sourceExcerpt: 'Preview demo fixture: local_data_storage=true.',
      },
    ],
  },
  {
    slug: 'preview-demo-advisor-only',
    name: `${PLATFORM_NAME_PREFIX}Advisor Only`,
    vendor: 'Preview Demo Vendor',
    homepageUrl: 'https://example.com/preview-demo/advisor-only',
    claims: [
      {
        attribute: 'fits_context',
        valueText: 'personal',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform verified to fit personal use.',
        sourceExcerpt: 'Preview demo fixture: fits_context=personal.',
      },
      {
        attribute: 'control_boundary_max',
        valueText: 'advise',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform verified only to advisory level.',
        sourceExcerpt: 'Preview demo fixture: control_boundary_max=advise.',
      },
      // Deliberately no supports_app_* claims — irrelevant to the
      // simpler_tool outcome, which a zero-required-apps visitor reaches.
      {
        attribute: 'monthly_price_usd',
        valueNumber: 15,
        unit: 'usd_per_month',
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious monthly price of $15.',
        sourceExcerpt: 'Preview demo fixture: monthly_price_usd=15.',
      },
      {
        attribute: 'integration_count',
        valueNumber: 5,
        unit: 'count',
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious integration count of 5.',
        sourceExcerpt: 'Preview demo fixture: integration_count=5.',
      },
      {
        attribute: 'support_level',
        valueText: 'standard',
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious standard support tier.',
        sourceExcerpt: 'Preview demo fixture: support_level=standard.',
      },
    ],
  },
  {
    slug: 'preview-demo-wrong-context',
    name: `${PLATFORM_NAME_PREFIX}Wrong Context`,
    vendor: 'Preview Demo Vendor',
    homepageUrl: 'https://example.com/preview-demo/wrong-context',
    claims: [
      // fits_context=business ONLY, and nothing else — a personal-context
      // visitor finds this platform ineligible on the context gate alone,
      // and (combined with no other eligible platform in a personal-context
      // scenario) demonstrates no_match.
      {
        attribute: 'fits_context',
        valueText: 'business',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform verified to fit business use only.',
        sourceExcerpt: 'Preview demo fixture: fits_context=business (only claim).',
      },
    ],
  },
  {
    slug: 'preview-demo-no-preference-signal',
    name: `${PLATFORM_NAME_PREFIX}No Preference Signal`,
    vendor: 'Preview Demo Vendor',
    homepageUrl: 'https://example.com/preview-demo/no-preference-signal',
    claims: [
      {
        attribute: 'fits_context',
        valueText: 'personal',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform verified to fit personal use.',
        sourceExcerpt: 'Preview demo fixture: fits_context=personal.',
      },
      {
        attribute: 'control_boundary_max',
        valueText: 'approve',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious platform verified to approve-level control.',
        sourceExcerpt: 'Preview demo fixture: control_boundary_max=approve.',
      },
      {
        attribute: 'supports_app_email',
        valueBoolean: true,
        statement: 'PREVIEW DEMO DATA — not real research. Fictitious platform supports email.',
        sourceExcerpt: 'Preview demo fixture: supports_app_email=true.',
      },
      // The ONLY scoreable claim is for an attribute no DEFAULT_RUBRIC
      // criterion reads — mirrors the `gamma` fixture in
      // tests/unit/recommendation.test.ts. This platform is eligible but
      // unscoreable, so a visitor who answers no rubric preferences it has
      // evidence for reaches needs_clarification (zero scored options
      // despite eligibility).
      {
        attribute: 'unrelated_attribute',
        valueText: 'x',
        statement:
          'PREVIEW DEMO DATA — not real research. Fictitious attribute no rubric criterion reads.',
        sourceExcerpt: 'Preview demo fixture: unrelated_attribute=x (unscoreable by design).',
      },
    ],
  },
]

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

const SEED_OPERATOR_EMAIL = 'preview-seed-bot@personalagents.internal'

/** A fixed, deterministic-but-fake 64-hex-char digest — this is fixture data, never real bytes. */
function fakeContentSha256(seed: string): string {
  // Not a real hash of anything; just a deterministic value that satisfies
  // the sources.content_sha256 CHECK (content_sha256 ~ '^[0-9a-f]{64}$').
  const base = Buffer.from(seed).toString('hex').padEnd(64, '0').slice(0, 64)
  return base.replace(/[^0-9a-f]/g, '0')
}

async function upsertSeedOperator(): Promise<string> {
  const row = await sqlOne<{ id: string }>(
    `INSERT INTO users (email, name)
     VALUES ($1, $2)
     ON CONFLICT (lower(email)) DO UPDATE SET updated_at = now()
     RETURNING id`,
    [SEED_OPERATOR_EMAIL, 'Preview Seed Bot'],
  )
  if (!row) throw new Error('Failed to upsert the preview seed operator user.')
  return row.id
}

async function upsertPlatform(platform: PlatformSeed): Promise<string> {
  const row = await sqlOne<{ id: string }>(
    `INSERT INTO platforms (slug, name, vendor, homepage_url, status, published_at, withdrawn_at)
     VALUES ($1, $2, $3, $4, 'published', now(), NULL)
     ON CONFLICT (slug) DO UPDATE
        SET name = EXCLUDED.name,
            vendor = EXCLUDED.vendor,
            homepage_url = EXCLUDED.homepage_url,
            status = 'published',
            published_at = COALESCE(platforms.published_at, now()),
            withdrawn_at = NULL,
            updated_at = now()
     RETURNING id`,
    [platform.slug, platform.name, platform.vendor, platform.homepageUrl],
  )
  if (!row) throw new Error(`Failed to upsert platform ${platform.slug}.`)
  return row.id
}

async function upsertSource(platformId: string, platformSlug: string): Promise<string> {
  const storageKey = `preview-demo/${platformSlug}/source.json`
  const row = await sqlOne<{ id: string }>(
    `INSERT INTO sources (
       platform_id, url, title, publisher, source_type,
       storage_key, content_sha256, content_type, byte_size, captured_at
     )
     VALUES ($1, $2, $3, $4, 'manual_note', $5, $6, 'text/plain', $7, now())
     ON CONFLICT (storage_key) DO UPDATE
        SET platform_id = EXCLUDED.platform_id,
            url = EXCLUDED.url,
            captured_at = now()
     RETURNING id`,
    [
      platformId,
      `https://example.com/preview-demo/${platformSlug}`,
      'Preview Demo Source (fictitious)',
      'PersonalAgents.com Preview',
      storageKey,
      fakeContentSha256(storageKey),
      storageKey.length,
    ],
  )
  if (!row) throw new Error(`Failed to upsert source for platform ${platformSlug}.`)
  return row.id
}

async function reseedClaims(
  platformId: string,
  sourceId: string,
  reviewedBy: string,
  claims: ClaimSeed[],
): Promise<void> {
  // Scoped delete: only claims belonging to this exact platform id, never a
  // blanket delete against any table. Re-inserted fresh below so repeated
  // runs converge on the same claim set rather than accumulating duplicates.
  await sql(`DELETE FROM claims WHERE platform_id = $1::uuid`, [platformId])

  for (const claim of claims) {
    await sql(
      `INSERT INTO claims (
         platform_id, source_id, attribute, value_text, value_number, value_boolean, unit,
         statement, source_excerpt, review_state, reviewed_by, reviewed_at,
         verified_at, expires_at
       )
       VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, 'approved', $10, now(),
         now(), now() + interval '365 days'
       )`,
      [
        platformId,
        sourceId,
        claim.attribute,
        claim.valueText ?? null,
        claim.valueNumber ?? null,
        claim.valueBoolean ?? null,
        claim.unit ?? null,
        claim.statement,
        claim.sourceExcerpt,
        reviewedBy,
      ],
    )
  }
}

async function main(): Promise<void> {
  const connectionString = resolveConnectionString()
  assertPreviewBranch(connectionString)

  // getPool()/sql() read DATABASE_URL directly (see src/lib/db.ts). When only
  // MIGRATION_DATABASE_URL was set, mirror it onto DATABASE_URL so the shared
  // pool connects to the branch this script just verified.
  if (!process.env.DATABASE_URL && process.env.MIGRATION_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.MIGRATION_DATABASE_URL
  }

  console.warn(`[seed] target host verified as the preview branch endpoint. Seeding ${SEED_PLATFORMS.length} "${PLATFORM_NAME_PREFIX}*" platforms.`)

  const reviewedBy = await upsertSeedOperator()

  for (const platform of SEED_PLATFORMS) {
    const platformId = await upsertPlatform(platform)
    const sourceId = await upsertSource(platformId, platform.slug)
    await reseedClaims(platformId, sourceId, reviewedBy, platform.claims)
    console.warn(`[seed] upserted ${platform.name} (${platform.claims.length} claims)`)
  }

  const summary = await sqlOne<{ platform_count: string; claim_count: string }>(
    `SELECT
       (SELECT count(*) FROM platforms WHERE name LIKE $1) AS platform_count,
       (SELECT count(*) FROM claims c
          JOIN platforms p ON p.id = c.platform_id
         WHERE p.name LIKE $1) AS claim_count`,
    [`${PLATFORM_NAME_PREFIX}%`],
  )
  console.warn(
    `[seed] done: ${summary?.platform_count ?? 0} "${PLATFORM_NAME_PREFIX}*" platforms, ` +
      `${summary?.claim_count ?? 0} claims.`,
  )
}

main()
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => closePool())
