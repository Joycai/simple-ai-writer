# CI / PR Quality Gate

> **Status: `living`.** If it disagrees with [`ci.yml`](../../.github/workflows/ci.yml), the doc is the bug.

The [`CI`](../../.github/workflows/ci.yml) workflow runs on every pull request targeting `main`
(and on pushes to `main`). It is the merge gate: a PR may only be merged once CI is green.

> Release builds (installers for macOS/Windows/Linux) are produced separately by the
> manually-triggered [`Release`](../../.github/workflows/release.yml) workflow — not by CI.
> On macOS, the manual Release workflow calls `pnpm tauri:macos:release` to produce a
> Developer ID signed, notarized and stapled Universal DMG. All six Apple Secrets are
> required; missing credentials or failed artifact verification stop the release.
> Ordinary `pnpm tauri build` retains ad-hoc signing for development. See
> [macos-signing.md](macos-signing.md) for local setup, Secrets and pending acceptance.
>
> Release updates all four manifests through the bump-version script. An explicit
> version already present in every manifest is a successful no-op, including
> `--dry-run`: the normal release starts from a merged version bump. Drift and
> invalid inputs still fail. Regression tests exercise the real CLI on isolated
> LF/CRLF fixtures, including repeated dry-run/apply and drift rejection. This
> prevents the three-platform failure seen in run `44467252245` (exit 1 on
> “Already at 2.0.28”, before compilation or Apple credential use).
>
> The sync server's prebuilt binaries (Linux x86_64 / arm64, Windows with the tray exe, macOS)
> come from a third, also manually-triggered workflow,
> [`Package server`](../../.github/workflows/package-server.yml) — artifacts by default, a
> `server-v<version>` GitHub Release on request. Usage: [`server/DEPLOY.md`](../../server/DEPLOY.md) §1.

## App Store candidate preparation

The manual [`Prepare App Store candidate`](../../.github/workflows/appstore-prepare.yml) workflow accepts a build number and produces an arm64 ad-hoc `.app` archive plus bundle, metadata and unreviewed license reports. It uses read-only repository permissions, no Apple credentials, no upload and no GitHub Release. Existing direct distribution remains in `release.yml`. This workflow has not yet been exercised remotely; local equivalent steps passed. Submission readiness is deliberately false while native acceptance, policies and signing remain pending. See [P4 dossier](../feature/app-store/README.md).

The frontend merge gate also runs `node --test scripts/__tests__/appstore-*.test.mjs` and `node scripts/check-appstore-metadata.mjs`. It also runs `python3 -m unittest discover -s scripts/__tests__ -p 'test_appstore_sign.py'` with synthetic certificates/profiles; no Apple credentials are needed. These verify frozen build parameters, signing preflight rejection and draft text limits; the optional `--strict` metadata check currently fails on unresolved submission fields, so it is not a merge prerequisite.

The candidate workflow also creates and verifies a [P5 local review archive](../feature/app-store/p5-release-runbook.md): fresh bundle/metadata reports, source observation and 25 pending acceptance cases, bound by hashes. Ordinary verification proves archive consistency only; strict verification intentionally fails because this preparation tool cannot approve submission. `/store-reports/` is ignored as temporary workflow output.

## What it checks

Server containers have a separate [`Container server`](../../.github/workflows/container-server.yml)
workflow: server PRs build and smoke-test on native amd64 / arm64 runners. Manual runs do the
same; opting into publication from `main` pushes tested images to GHCR and assembles `latest`
and `sha-<full commit>` multi-platform tags. No desktop version bump or installer release is
involved: this is the server's independent distribution. See `server/DEPLOY.md` §4.2.

| Job | Steps | Purpose |
| --- | --- | --- |
| **Detect changed areas** | `dorny/paths-filter` | Decides whether the Rust and sync-server jobs have anything to do |
| **Frontend** | Frozen install → architecture and admin checks → release and App Store checks → `pnpm exec tsc --noEmit` → `pnpm test` → `pnpm build` | Lockfile integrity, architecture limits, release safeguards, strict TypeScript checks, Vitest suite and production bundles |
| **Backend (Rust)** | `cargo fmt --all -- --check` → 默认特性与 all-features 各跑 clippy / test → `cargo build --locked` | Formatting, lints (warnings fail the build), tests, backend compiles |
| **Sync server** | fmt, clippy, test and locked build, in `server/` (no HTTP-plugin test) | The knowledge-base backup server (`server/`) — a plain axum binary, so it needs none of the webview apt packages the Tauri job installs |
| **CI Success** | aggregates the four jobs | Single status check to require in branch protection |

Notes:
- The frontend job checks the [architecture inventory](../feature/architecture-remediation-plan.md) against production source at the PR base commit or the previous tip on a push to `main`. This requires the base commit in the local checkout. The inventory records ownership, review status and temporary exceptions. Changing recorded line counts cannot raise the limit.
- The same job checks [long-function reviews](../../scripts/function-audit/README.md) with Node and stable Rust. Functions spanning more than 100 physical lines, including nested functions, need an explicit responsibility, decision and verification record in `scripts/architecture-functions.json`. The locked Rust parser builds through Cargo. A changed function body requires a fresh review even at the same line count. Moving a function within the same file without changing its contents leaves its review intact.
- Frontend tests run with Vitest (`src/**/*.test.ts`, config in `vitest.config.ts`) — one test file per module in the nearest `__tests__/`, plus the repo-wide source-scanning guards in `src/lib/__tests__/` (the Hard Rules in `AGENTS.md` are what they enforce).
- The frontend job tests macOS release policy and version updates separately. Both checks run without Apple credentials. The [local recipe](#keeping-ci-green-locally) includes these and the App Store preparation checks so packaging regressions surface before push.
- `pnpm build` also runs `prototypes:build`: a strict check of the local design studio and a separate Vite bundle into `prototypes/dist/`. The app bundle remains in the root `dist/`, which is the only frontend directory Tauri packages. See [prototyping.md](prototyping.md).
- Rust unit tests live inline (`#[cfg(test)] mod tests`) in the modules they test, under `src-tauri/src/` and `server/src/` — there is no separate `tests/` directory in either crate. `grep -l "mod tests" src-tauri/src/*.rs server/src/*.rs` lists them.
- `clippy` is enforced with `-D warnings`: any new warning fails CI.
- Both Rust jobs install `dtolnay/rust-toolchain@stable`, i.e. **whatever stable is on the
  day the job runs** — which is often newer than the toolchain on your machine. Clippy gains
  lints between releases, so a local `cargo clippy` can be clean while CI fails on a lint that
  did not exist locally (this has happened: `byte_char_slices`). Run `rustup update stable`
  before trusting a local clippy run as a CI prediction.

### Why the Rust and server jobs are conditional

Most PRs here are frontend-only, and the Rust job spends nearly all of its ~2–3 minutes on
setup that proves nothing when no Rust file moved: ~30–80 s installing the webkit dev tree
via apt, plus ~40–70 s restoring the cargo cache. So it is gated on the diff touching
`src-tauri/**` or `.github/workflows/ci.yml`; a frontend-only PR finishes in about 35 s.

`server/**` gates the sync-server job the same way, and it shares nothing with the Tauri
job — no apt step, its own cargo cache — so a server-only PR is also about half a minute.

`CI Success` therefore treats a **skipped** Rust or server job as a pass — it only fails on an actual
non-success. Keep it that way if you add more conditional jobs: `needs: [...]` with
`if: always()` reports skipped jobs as `skipped`, not `success`, so a naive
`!= "success"` check would fail every frontend-only PR.

### Why the apt list is short

The Rust job links, it does not bundle — no AppImage or `.deb` comes out of CI — so it
installs only what `cargo build` needs to link:

- `libwebkit2gtk-4.1-dev` — the webview; the bulk of the install time.
- `libdbus-1-dev` — `libdbus-sys` really is in the build graph, reached via `tao → dbus`.
  (Not for `keyring`: v4 talks to Secret Service through `zbus`, which is pure Rust.)

Deliberately **absent**, and they should stay absent:

- `librsvg2-dev`, `patchelf` — bundler-only. `release.yml` still installs them.
- `libappindicator3-dev` — the `libappindicator` crate is not in the Linux dependency graph
  at all (this app has no tray icon). Verify with:
  ```bash
  cd src-tauri && cargo tree --target x86_64-unknown-linux-gnu -e normal -i libappindicator
  ```

If a link error ever points at a missing `-dev` package, add that one package rather than
reinstating the whole old list.

### Why the packages come from a cache

The step is installed through [`awalsh128/cache-apt-pkgs-action`] rather than a plain
`apt-get install`, because its problem was the **tail**, not the average. Measured across
40 successful runs before the change:

```
21 21 22 23 23 23 24 26 27 27 27 27 28 29 29 29 29 31 31 33
34 35 35 36 37 38 41 41 42 44 44 45 45 49 49 55 57 78 165 445
```

Median 33 s, p90 ~50 s — but 78 / 165 / 445 s at the top, because it fetches from the public
Ubuntu mirrors and those occasionally crawl. Restoring from the Actions cache swaps that for
GitHub's own infrastructure; on a cache **miss** the action just runs apt, i.e. exactly the
old behaviour, so the worst case is unchanged and the common case loses its tail.

Bump the action's `version:` input to force the cache to rebuild (e.g. after changing the
package list). If a restore ever produces a subtly broken install, that surfaces as a link
error in `cargo build`, not as a silent pass.

One thing was given up in the trade: the action resolves dependencies itself and exposes no
`--no-install-recommends`, so recommended packages come back. That makes the short package
list above matter *more*, not less — it is now what keeps the cache small.

[`awalsh128/cache-apt-pkgs-action`]: https://github.com/awalsh128/cache-apt-pkgs-action

## Enforcing "must pass before merge"

The workflow defines the checks; **GitHub branch protection** is what makes them required.
Enable it once per repository (requires admin):

### Option A — GitHub UI
Settings → Branches → Add branch ruleset (or protect `main`) → enable
**Require status checks to pass before merging** → search and add **`CI Success`**.
Also recommended: **Require branches to be up to date before merging**.

### Option B — `gh` CLI
```bash
gh api -X PUT repos/Joycai/simple-ai-writer/branches/main/protection \
  -H "Accept: application/vnd.github+json" \
  -f 'required_status_checks[strict]=true' \
  -f 'required_status_checks[contexts][]=CI Success' \
  -f 'enforce_admins=true' \
  -f 'required_pull_request_reviews[required_approving_review_count]=0' \
  -f 'restrictions=' 2>/dev/null
```
(Requiring only `CI Success` is enough — it transitively depends on the `changes`, `frontend`,
`rust` and `server` jobs. Requiring `Backend (fmt, clippy, test, build)` or
`Sync server (fmt, clippy, test, build)` directly would deadlock every PR that doesn't touch
that area, since the job is skipped rather than run.)

## Keeping CI green locally

For pnpm dependency refreshes, keep the Tauri JS API and plugins on the same
major/minor releases as `src-tauri/Cargo.lock`; `pnpm exec tauri info` checks this
alignment. Their manifest ranges use `~` so `pnpm update` cannot independently
advance a minor release. Upgrade these pairs together when updating the backend;
frontend type-checks and mocks alone cannot verify their IPC compatibility.

Run the frontend checks from the repository root with an up-to-date `origin/main`. CI uses pnpm 10, Node.js LTS, Python 3 and stable Rust (for the function parser).

Run the suite without provider credentials to match CI. Local keys can activate `live.*.test.ts` probes that make billable requests. To skip those files explicitly, substitute `pnpm exec vitest run --exclude '**/live.*.test.ts'` for `pnpm test` below.

```bash
pnpm install --frozen-lockfile
node --test scripts/__tests__/architecture-size.test.mjs scripts/__tests__/admin-console.test.mjs
node scripts/architecture-size.mjs --base origin/main
node --test scripts/__tests__/architecture-functions.test.mjs
node scripts/architecture-functions.mjs
node --test scripts/__tests__/macos-release.test.mjs
node --test scripts/__tests__/release-version.test.mjs
node --test scripts/__tests__/appstore-*.test.mjs
python3 -m unittest discover -s scripts/__tests__ -p 'test_appstore_sign.py'
node scripts/check-appstore-metadata.mjs
pnpm exec tsc --noEmit
pnpm test
pnpm build
```

Run the following checks for changes to `src-tauri/`. Changes to `.github/workflows/ci.yml` trigger both Rust jobs.

```bash
cd src-tauri
cargo fmt --all -- --check     # or `cargo fmt --all` to auto-fix
cargo clippy --all-targets -- -D warnings
cargo clippy --all-targets --all-features -- -D warnings
cargo test
cargo test --all-features
cargo build --locked
cd ..
```

For changes to `server/`, run the sync server checks.

```bash
cd server
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-features
cargo build --locked
cd ..
```


### Mac App Store 渠道边界

`app-store` Cargo 特性关闭终端模块及其 IPC；默认特性保留站外版行为。
因此 Rust 门禁同时检查默认与 all-features 两套代码，不能只跑后者而漏掉终端测试。
本地沙盒包使用 `pnpm tauri:appstore`，独立构建目录与签名限制见
[上架计划 P0](../feature/mac-app-store-plan.md#7-p0-实施记录2026-11-04)。现有 Release 工作流继续只负责站外分发。
