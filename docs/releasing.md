# Releasing

A release is cut by running the **Release** workflow by hand on `main`
(Actions > Release > Run workflow). It publishes everything a version consists of:

| Artifact                                       | Where it goes            |
| ---------------------------------------------- | ------------------------ |
| Six single-file binaries + `SHA256SUMS`        | GitHub release assets    |
| `@oomol-lab/open-connector` (headless runtime) | npm                      |
| `ghcr.io/oomol-lab/open-connector` image       | `latest` + `vX.Y.Z` tags |
| GitHub release with generated notes            | tag `vX.Y.Z`             |

The npm package README is `docs/headless.md`. To pack it locally without
publishing:

```sh
npm ci
npm run build:runtime
npm pack ./dist/package --pack-destination dist
```

## Choosing the version

`package.json` stays at `0.0.0-development`; git tags are the only record of released
versions. The workflow takes two inputs:

- `expected_version`: an explicit `X.Y.Z` (or `X.Y.Z-fix.N` on `dev`). Leave it empty to
  derive the version.
- `version_bump`: `patch` (default), `minor`, or `major`, applied to the latest `vX.Y.Z`
  tag when `expected_version` is empty (stable releases only).

## Dev fix releases

Dispatch the **Release** workflow on `dev` to cut a `vX.Y.Z-fix.N` prerelease, for hotfixes
that ship before the next stable release. The base `X.Y.Z` is the latest upstream stable tag
(`v1.13.0` today), fetched from `oomol-lab/open-connector` because the fork carries no tags of
its own; the fix counter starts at 1 and increments (`1.13.0-fix.1`, `1.13.0-fix.2`, …),
independent of the bump input. The version tag is created at the dispatched `dev` commit.

A fix release publishes only the GitHub release (marked as a prerelease) and the Docker image,
tagged with the fix version only. It does **not** move `latest`, and it skips the binaries and
npm jobs — on this fork those require Blacksmith native runners and npm trusted publishing that
the fork does not have. Deleting a published fix tag or its release is not required to cut the
next fix: the counter simply keeps incrementing.

## What the run does

1. Computes the version and creates a **draft** release for it, targeting the dispatched commit.
2. In parallel: builds and smoke-tests the binaries and attaches them to the draft; builds,
   verifies, and publishes the npm package; builds and pushes the multi-arch image.
3. Publishes the draft. GitHub creates the tag at that moment, so users never see a release
   without its assets and `releases/latest/download/...` never points at a partial one.

## Retrying a failed run

Every step is idempotent, so retry without cleaning anything up:

- **Re-run failed jobs** on the failed run keeps the computed version and repeats only what
  failed.
- Dispatching the workflow again on the same commit recomputes the same version: the existing
  draft is reused, an npm version that is already published is skipped, release assets are
  replaced in place, and image tags are re-pointed.

An explicit `expected_version` whose tag already points at another commit is refused; pick a
different version instead.

## One-time setup

- npm trusted publishing: the package settings of `@oomol-lab/open-connector` on npmjs.com
  trust GitHub Actions for `oomol-lab/open-connector` with workflow filename `release.yml` and
  `npm publish` allowed. npm matches the workflow that was dispatched, not the reusable
  workflow that runs the publish command. No npm token is stored in the repository, and npm
  records provenance automatically.
- The GHCR packages are created on first push and must be flipped to public once in the
  GitHub Packages UI.
