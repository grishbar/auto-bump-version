# @niazox/auto-bump-version

[![npm version](https://img.shields.io/npm/v/@niazox/auto-bump-version.svg)](https://www.npmjs.com/package/@niazox/auto-bump-version)
[![CI](https://github.com/grishbar/auto-bump-version/actions/workflows/ci.yml/badge.svg)](https://github.com/grishbar/auto-bump-version/actions/workflows/ci.yml)

A tiny utility with almost no setup: every new commit against the base branch bumps `package.json` version by **1** (patch). Same command locally (Husky pre-commit) and in CI (`--check-only`).

![Demo: a commit bumps the package.json patch version](./assets/demo.gif)

It keeps the version **not below** `origin/<base>`. If local equals origin, it increments the patch and stages `package.json`. If it is behind, the hook fails (unless you run `--post-rebase`, which jumps to origin patch+1 and amends HEAD when the rebase was onto that base branch). Baseline is always `origin/<branch>`, never the local branch tip.

The default comparison branch is **`main`**. Override with `--base-branch` (for example `--base-branch develop`).

## Install

```bash
npm i -D @niazox/auto-bump-version husky
npx auto-bump-version init
```

`init` asks for your default branch (Enter keeps `main`), then writes Husky hooks and `.github/workflows/check-version.yml`. Use `--yes` to skip the prompt, or `--base-branch develop` to set it without asking.

## Husky

Pre-commit (same pattern as a typical `node …/bumpVersionPrecommitCli.js` hook):

```sh
# .husky/pre-commit
npx auto-bump-version
```

Skip automatic versioning on branches whose names start with a prefix. `release` and `release*` match `release`, `release/1.2`, and `release-hotfix`. Quote a value that contains `*` so the shell does not expand it. Repeat the flag for another prefix. Put the same flags on `post-rewrite` when a rebase on those branches should stay quiet too. `--commit` and `--amend` still bump on a matching branch. The same flag also skips `--check-only`.

```sh
# .husky/pre-commit
npx auto-bump-version --skip-branch-prefix release --skip-branch-prefix hotfix
```

After rebase, bump only when the hook argument is `rebase` (skip `amend` to avoid a loop). The bump runs when all of these are true:

- the current branch is not the base branch versions are compared against
- the branch does not match `--skip-branch-prefix`
- the rebase landed on that base branch (`develop`, `origin/develop`, and so on)
- this branch has at least one commit that is not on the base branch

The version is then raised relative to `origin/<base>` and amended into the last commit. Pass `--commit-on-rebase` to put that bump in a new commit (`<version>` subject and a `Changelog: exclude` trailer). Pass `--no-bump-on-rebase` to leave the version unchanged.

```sh
# .husky/post-rewrite
if [ "$1" = "rebase" ]; then
  npx auto-bump-version --post-rebase
  # npx auto-bump-version --post-rebase --commit-on-rebase
  # npx auto-bump-version --post-rebase --no-bump-on-rebase
fi
```

## CI

`--check-only` does not write files. Fetch is shallow (`--depth=1`) only in this mode so local clones stay non-shallow.

On GitHub pull requests it uses `GITHUB_BASE_REF` when `--base-branch` is not set. On GitLab MRs it uses `CI_MERGE_REQUEST_TARGET_BRANCH_NAME`.

### GitHub Actions

`init` already writes this workflow. You can also add it by hand:

```yaml
# .github/workflows/check-version.yml
name: Check version

on:
  pull_request:

jobs:
  check-version:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: grishbar/auto-bump-version@main
        with:
          base-branch: main
```

Or call the CLI after checkout:

```yaml
- run: npx auto-bump-version --check-only --base-branch main
```

### GitLab CI

To require the merge request version to be strictly higher than its target branch:

```sh
npx auto-bump-version --check-only --require-increase
```

The CLI uses `CI_MERGE_REQUEST_TARGET_BRANCH_NAME` by default on GitLab. The strict check fails if it cannot fetch the current target branch.

### Bump after a confirmed GitLab rebase

Use a manual job in the detached merge request pipeline. After GitLab completes the rebase, play the job for the new head with two job variables. Set `REBASE_BEFORE_SHA` to the previous source commit and `REBASE_HEAD_SHA` to the rebased commit. The caller must observe the rebase action and confirm its success. GitLab also creates MR pipelines for ordinary pushes.

```yaml
bump-after-rebase:
  stage: test
  needs: []
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_EVENT_TYPE == "detached" && $CI_MERGE_REQUEST_TARGET_BRANCH_NAME == "develop" && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID && $CI_MERGE_REQUEST_PROJECT_ID == $CI_PROJECT_ID'
      when: manual
      allow_failure: true
  variables:
    GIT_DEPTH: '0'
  script:
    - npm ci --ignore-scripts
    - git config user.name "Version Bot"
    - git config user.email "version-bot@example.com"
    - npx auto-bump-version --ci-rebase --base-branch develop --skip-branch-prefix release/
```

The job needs Git 2.38 or newer for `git merge-tree --write-tree`, access to both commits, and push access to the source branch. The CLI checks the open MR with `CI_JOB_TOKEN`, verifies the target tip and the rebased tree, and skips versions already ahead. Otherwise it commits the target version plus one in the last numeric segment, preserving the source suffix. The push uses a lease tied to the verified source SHA.

If you [enable pushes with a GitLab job token](https://docs.gitlab.com/ci/jobs/ci_job_token/#allow-git-push-requests-to-your-project-repository), have the caller start a new MR pipeline after the version commit lands. GitLab skips automatic pipelines for job-token pushes.

## Flags

| Flag | Meaning |
| --- | --- |
| `--check-only` | Verify `current >= origin`; no writes. |
| `--require-increase` | Use with `--check-only` to require `current > origin` and a successful fetch. |
| `--ci-rebase` | Verify a completed same-project GitLab MR rebase and push a separate version commit to the source branch if needed. |
| `--post-rebase` | After a rebase onto the base branch, if this branch is not that base, is not skipped, and has a commit the base does not, bump to origin patch+1 when equal or behind and `git commit --amend --no-edit --no-verify`. |
| `--commit-on-rebase` | With `--post-rebase`, record that bump as a new commit. |
| `--no-bump-on-rebase` | With `--post-rebase`, leave the version unchanged. |
| `--commit` | Increment the last numeric segment of the version in HEAD and create a commit with the version as its subject and a `Changelog: exclude` trailer. |
| `--amend` | Increment the last numeric segment of the version in HEAD, amend HEAD, and insert the version on the line after the subject. |
| `--base-branch <name>` | Compare against `origin/<name>` instead of `main`. Also `--base-branch=<name>`. |
| `--skip-branch-prefix <prefix>` | Skip the automatic bump when the current branch starts with `<prefix>`. Repeat the flag for several prefixes. Also `--skip-branch-prefix=<prefix>`. A trailing `*` is optional (`release` and `release*` match the same branches). `--commit` and `--amend` still run. |
| `init` | Write Husky hooks and a GitHub Actions workflow. Asks for the default branch unless `--yes` / `--base-branch` is set. |

Use at most one of `--check-only`, `--post-rebase`, `--ci-rebase`, `--commit`, and `--amend`. `--commit-on-rebase` only applies together with `--post-rebase`. `--no-bump-on-rebase` turns the post-rebase bump off.

Run `--commit` or `--amend` after merging to the release branch. Both skip a repeat bump when HEAD already records the version for that mode. With `CI` and `CI_COMMIT_BRANCH` (or `CI_COMMIT_REF_NAME`) set, the CLI pushes to `origin`. The branch variable supplies the target for a detached checkout. Configure Git author details and push credentials in the job. `--amend` requires permission to force-push and uses a lease tied to the original HEAD.

## Environment

| Variable | Meaning |
| --- | --- |
| `BUMP_VERSION_PROJECT_ROOT` | Directory that contains the host `package.json` (takes precedence). |
| `VERSION_CHECK_ROOT` | Same as `BUMP_VERSION_PROJECT_ROOT`. |
| `VERSION_CHECK_BASE_BRANCH` | Fallback base branch in `--check-only` when CLI and CI target are unset. |
| `CI_MERGE_REQUEST_TARGET_BRANCH_NAME` | GitLab MR target for `--check-only` and `--ci-rebase`. In `--ci-rebase`, an explicit `--base-branch` must match this target. |
| `GITHUB_BASE_REF` | GitHub pull request base branch; used in `--check-only` after the GitLab variable. |

Without those, the CLI walks up from `process.cwd()` to the nearest `package.json`, so it works when installed under `node_modules`.

## Version rules

- Accepted forms: `N.N.N` or `N.N.N-suffix` (any number of numeric segments, e.g. `1.0` or `1.2.3.4`).
- A suffix on the MR side is **not older** than the same numeric base on origin (`14.2.1-fix` > `14.2.1`).
- During rebase or cherry-pick (`CHERRY_PICK_HEAD`, `rebase-merge`, `rebase-apply`), local pre-commit **skips** so `git --continue` is not blocked. A leftover `REBASE_HEAD` alone does not skip the bump. `--check-only` still enforces the constraint.

## Programmatic API

```ts
import {
  bumpPatch,
  compareVersionForMinConstraint,
  nextVersionAgainstOrigin,
  parseProjectVersion,
  resolveBaseBranch,
} from '@niazox/auto-bump-version';

bumpPatch('14.2.1'); // '14.2.2'
nextVersionAgainstOrigin('14.2.1', '14.2.5'); // { cmp: -1, next: '14.2.6' }
```

Also exported: `parseBumpVersionCliArgs`, `matchingSkipBranchPrefix`, `isRebaseOrCherryPickInProgress`, `DEFAULT_BASE_BRANCH`, `GIT_REBASE_OR_CHERRY_PICK_MARKERS`.

## License

MIT

Pre-commit reads `package.json` from the Git index and stages only the updated indexed contents. Unstaged changes are preserved. After a rebase onto the base branch, the post-rewrite hook reads HEAD and amends only its version (or adds a version commit with `--commit-on-rebase`), even while rebase markers still exist. Other staged changes remain pending. A rebase onto any other branch, a rebase of the base branch itself, and a branch whose commits are already on the base leave the version unchanged. Cherry-pick skips local version checks.
