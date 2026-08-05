# Dependency decisions

Baseline is the approved pre-build packet of 2026-08-05 (§4). That packet pinned
versions "observed during this review" and pre-authorised reduction: *"Scaffold-time
compatibility and vulnerability checks may reduce this list."* Every deviation from the
packet is recorded here with the evidence that forced it.

Adding a **provider, SDK, paid service, or architecture dependency not in the packet**
still requires a new review. Nothing below adds one.

## Deviations

### `typescript` 7.0.2 → 6.0.3

The packet already flagged this pin as *"subject to Next 16 compatibility; otherwise
latest compatible stable 6.x."* It is not compatible.

Evidence — loading the Next lint config under TS 7.0.2:

```
typescript-eslint does not support TS 7.0.
See https://github.com/typescript-eslint/typescript-eslint/issues/10940
```

`@typescript-eslint/*` 8.66.0 declares `typescript@>=4.8.4 <6.1.0`. `6.0.3` is the newest
stable release inside that range, so it is the packet's own stated fallback. Revisit when
typescript-eslint ships TS 7 support.

### `eslint` 10.8.0 → 9.39.5

ESLint 10 removed `context.getFilename()`. `eslint-plugin-react@7.37.5` — a transitive
dependency of `eslint-config-next@16.3.0` — still calls it, and 7.37.5 is that plugin's
latest published release, so no forward fix exists today.

Evidence — running `eslint .` under ESLint 10.8.0:

```
TypeError: Error while loading rule 'react/display-name':
contextOrFilename.getFilename is not a function
  at resolveBasedir (eslint-plugin-react/lib/util/version.js:31:100)
```

`eslint-config-next@16.3.0` declares `eslint@>=9.0.0`, and its bundled plugins declare
`^9`. `9.39.5` is the newest release the whole graph supports. After the change
`pnpm peers check` reports **no peer dependency issues**. Revisit when
`eslint-plugin-react` ships ESLint 10 support.

### Not installed: `@eslint/eslintrc`

`eslint-config-next@16.3.0` exports flat configs directly
(`eslint-config-next/core-web-vitals`, `eslint-config-next/typescript`), so the FlatCompat
shim is unnecessary. One fewer dependency than a default scaffold.

## Build-script approvals

pnpm blocks postinstall scripts by default. Two are approved in `pnpm-workspace.yaml`
under `onlyBuiltDependencies`, both required for the toolchain to function at all:

| Package | Why |
|---|---|
| `esbuild` | native binary fetch; Vitest and tsx cannot run without it |
| `unrs-resolver` | native binary fetch; the ESLint import resolver needs it |

No other package is permitted to run install scripts.

## Deliberately absent

Per `IMPLEMENTATION-AMENDMENT-2026-08-05.md`, and enforced by
`tests/unit/governance.test.ts` plus `scripts/secret-scan.ts`:

- no Anthropic / OpenAI / Gemini / Mistral / Cohere SDK
- no model-provider API key environment variable
- no ORM, Redis, CMS, workflow engine, or browser-automation package
- no email or voice provider SDK — Emailit and VoiceGenie.ai are called over
  their documented HTTPS contracts using built-in `fetch` and `node:crypto`
