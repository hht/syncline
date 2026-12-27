# Method

How Syncline earns trust in code an AI agent writes: which evidence each module needs, which check produces it, where each check runs and how long it may take, and what is still missing. Measured times are from 2026-11-24 on an 18-core Apple silicon machine; re-measure when a check changes.

The method in one line: rules are written as a specification, the specification is checked (TLC, or Lean's proofs, see [Architecture decisions](adr.md)), the code is held equal to the specification, and tests check its laws on generated inputs. Three principles bound it: lightweight first (a rule and a small script, never a system for a hypothetical threat), visible (a cheap machine check, or a violation that shows in the commit report), and affordable (every check sits in a tier with a time budget; nothing taking hours is a gate).

## Risk tiers

Only logic whose correctness reading cannot settle gets a specification (Core principle 7).

| Tier | Modules | Evidence required |
|---|---|---|
| C, state and concurrency | Pushes, pulls, fanout, broadcast, and scheduling (`src/cloud/`, `src/cloudflare/`); the device sync state machine (`rust/core/`) | Everything below, plus a TLA+ model, a conformance check between model and code, and seeded simulation |
| B, single-machine logic | Message and position parsing (`src/protocol/`), table declarations, keys, and validation (`src/tables/`), bucket rules (`src/cloud/rules.ts`, `src/cloud/buckets.ts`), option parsing (`src/expo/opening.ts`), the retries of a failing query (`src/react/retries.ts`), exports and checksums (`src/features/` other than `background.ts`) | Static checks, boundary tests, plus laws tested with fast-check, or proven in Lean and compared with it |
| A, glue | Platform shells and bindings (`src/expo/` other than `opening.ts`, `src/features/background.ts`, `src/react/` other than `retries.ts`, `ios/`, `android/`) | Static checks, boundary tests, and platform tests |

## Budgets and where each check runs

| Tier | Budget | Checks | Measured |
|---|---|---|---|
| Pre-commit (lefthook) | ≤ 2 min | `pnpm check --changed` on the index in a worktree of its own (`tools/check/staged.ts`); commit message gate | 30 s to 2 min |
| Each change | ≤ 15 min | Full `pnpm check`: all gates, all tests, coverage thresholds | 1 to 2.5 min |
| Protocol change | Estimated before running | `pnpm model` (configurations up to ~2 hours each, stated in each `.cfg` header), `pnpm model:trace` | About 8 hours on 2026-12-08, beside other load |
| Release | Estimated before running | A read-only review by area of what changed since the last release, `pnpm e2e`, Cloudflare probes, three-platform end-to-end check | `pnpm e2e` about 10 s once the web wasm is built; the rest manual |

Vitest run by an AI agent picks its agent reporter, which shows a passing test's console output only with `--reporter=verbose`.

## Evidence by layer

| Layer | Question | What Syncline has | Gap |
|---|---|---|---|
| 0 Static | Are structure, types, and dependency direction right? | `tsc`, Biome with the Hermes built-ins rule, dependency-cruiser (`.dependency-cruiser.json`), knip, jscpd, forbidden words, English, comment rules | 34 direct calls to `Date.now()`, `Math.random()`, or `new Date()` across 14 files in `src/`, and `crypto.getRandomValues` for commit nonces, so time and randomness are not yet injected everywhere; no rule limiting tests to public entry points |
| 1 Specification | Are the rules consistent and proven? | Five TLA+ models with their properties ([Models](model.md)); laws in doc comments (Core principle 7), partly; Lean definitions with proven rules (`proofs/`), of a failing query's retries, what a shard pushes to a connection and a device lands of it, how a pull is cut into chunks, how pushed writes join into one, when an object's tasks run, how a device keeps its pending writes over the cloud's rows, and how it lands chunks that may come from a cache | The device's sync state machine (`rust/core/src/sync/`) has no Lean definition |
| 2 Falsifiable specification | Does each rule do work? | A catalog of model mutations each configuration must report ([Mutation testing](model-mutations.md)) | The catalog is not rerun automatically; TLC action coverage unused |
| 3 Code equals specification | Is the code faithful to the specification? | Trace validation of private and shared spaces; random simulation of fanout, schedule, and ownership; Lean definitions run on the code's random inputs (`*.lean.test.ts`); seeded simulations (`test/simulation*.test.ts`); random orders of app calls, network events, tokens, timers, and storage faults on a device's connection, which must keep moving, catch up in bounded time, and ask no more often than its delays allow (`operations.test.ts`) | Fanout has no trace validation ([Conformance](model.md#conformance)) |
| 4 Boundaries | Can outside input break through? | Hostile values at every integrator, network, and storage boundary (`test/support/test-hostile.ts`, Core principle 4) | No script checks that every public entry point has such a test |
| 5 Platform | Does the platform behave as assumed? | Workers runtime tests (`*.workerd.test.ts`), device tests on real SQLite, probes on Cloudflare (`probes/cloudflare/`), version-tagged `@see` (Core principle 6) | — |
| 6 Tests catch wrong code | Does a wrong change fail a test? | Laws tested with fast-check through public interfaces; a review by area of what changed since the last release, before a release | Nothing measures how much wrong code the tests catch: mutation testing was dropped as costing days per real bug found ([Architecture decisions](adr.md)) |
| 7 End to end | Do the parts work together? | `pnpm e2e`: Argent drives the web app in `e2e/web`, bundled by Metro through Syncline's Metro config from this checkout, checking that local databases keep their own files across a reload and that a site keeps at most 5; a three-platform check of a fresh Expo app after each release | iOS, Android, and sync are checked by hand; to be automated with Argent on the critical paths only |
| 8 Cost and size | Did anything get slower, costlier, or bigger? | Exact statement and message byte counts on hot paths (`test/hot-paths.test.ts`); read-row bounds that do not grow with scale (`test/scale/`); a size budget for the web wasm (`test/web-wasm-size.test.ts`) | Byte counts cover one push and one pull; no size budget for the JavaScript bundle |
| 9 Production | Do invariants hold on live data? | Online checksums comparing row content by range | — |

## Protected files

Models, proofs, gates with their scripts, thresholds, and patches, CI, and agent rules are protected; the list is `protectedPaths` in `tools/check/commit-message.ts`. Changing one needs the user's explicit approval, with each change and its reason listed in the report, and the commit message gate rejects a commit whose message body does not name each protected file it changes. The gate checks only that each file is named, not its reason or the approval, and runs only in the local hook.

## Not covered

- Security beyond access rules: token verification has its own tests; injection, secrets, and supply chain rely on review and the production dependency audit in CI.
- Version evolution: state written by one release and read by the next, and older devices syncing with a newer Worker.
- Resources: memory, handles, and leaks over long runs.

## Next steps

In order, each kept within its tier's budget:

1. Inject time and randomness in `src/` and add the static rule.
