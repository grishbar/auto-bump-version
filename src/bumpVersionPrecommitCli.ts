#!/usr/bin/env node

/**
 * Pre-commit: ensure package.json version is not less than origin/<base> (default main).
 * Override the base with `--base-branch <name>` (or `--base-branch=<name>`).
 * `--skip-branch-prefix <prefix>` (repeatable) skips this automatic bump when the
 * current branch starts with that prefix (`release` and `release*` are the same).
 * `--commit` and `--amend` still run on those branches.
 * If it equals origin, bumps patch and stages package.json.
 * Always reads the baseline from origin/<branch> only (not the local branch tip).
 *
 * Suffix after "-" is allowed on the MR side (e.g. 14.2.1-fix vs 14.2.1 on main) — not treated as older.
 *
 * Local pre-commit skips entirely during rebase / cherry-pick so `--continue` is not blocked
 * when the in-progress commit still has a version below origin/main.
 *
 * After rebase: run with --post-rebase (Husky `.husky/post-rewrite`, only when "$1" is rebase).
 * Bumps only when HEAD is a branch other than the base branch, the branch is not skipped,
 * the rebase landed on that base branch, and this branch has at least one commit that
 * the base branch does not. If the version is equal to or behind origin, bumps to origin
 * patch+1 and amends HEAD (`git commit --amend --no-edit --no-verify`).
 * `--commit-on-rebase` records that bump as a new commit.
 * `--no-bump-on-rebase` leaves the version unchanged.
 * Skip the hook when "$1" is amend to avoid a loop.
 *
 * CI: run with --check-only (uses --base-branch if set, else CI_MERGE_REQUEST_TARGET_BRANCH_NAME; shallow fetch).
 * Local pre-commit: full fetch (no --depth=1) so the repo stays non-shallow.
 *
 * Resolves the host package from process.cwd() (nearest package.json upward), so the script works when
 * installed under node_modules. Override with BUMP_VERSION_PROJECT_ROOT or VERSION_CHECK_ROOT if needed.
 */

import { execFileSync, execSync, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'node:os';

import {
  appendVersionToCommitMessage,
  bumpCommitSubject,
  bumpPatch,
  commitMessageRecordsVersion,
  isBumpCommitSubject,
  isRebaseOrCherryPickInProgress,
  matchingSkipBranchPrefix,
  nextVersionAgainstOrigin,
  parseBumpVersionCliArgs,
  resolveBaseBranch,
} from './bumpVersionPrecommit.js';
import { runInit } from './bumpVersionInit.js';
import { confirmGitLabRebase } from './gitlabRebase.js';
import {
  msgAlreadyAhead,
  msgAmended,
  msgBehindOrigin,
  msgBumped,
  msgCheckOnlyOk,
  msgCommitOnRebaseRequiresPostRebase,
  msgConflictingFlags,
  msgInvalidVersions,
  msgMissingOriginVersion,
  msgPackageJsonNotFound,
  msgPackageJsonOutsideGit,
  msgRebaseBumpFlagsConflict,
  msgRebaseCommitted,
  msgSkipBranchPrefix,
  msgSkipBumpOnRebase,
  msgSkipRebaseDetached,
  msgSkipRebaseNoUniqueCommits,
  msgSkipRebaseNotOntoBase,
  msgSkipRebaseOnBaseBranch,
  msgSkipRebaseOrCherryPick,
} from './messages.js';

const argv = process.argv.slice(2);
const REQUIRE_INCREASE = argv.includes('--require-increase');

const {
  checkOnly: CHECK_ONLY,
  postRebase: POST_REBASE,
  ciRebase: CI_REBASE,
  commit: COMMIT,
  amend: AMEND,
  baseBranch: CLI_BASE_BRANCH,
  skipBranchPrefixes: SKIP_BRANCH_PREFIXES,
  noBumpOnRebase: NO_BUMP_ON_REBASE,
  commitOnRebase: COMMIT_ON_REBASE,
} = parseBumpVersionCliArgs(argv);

function resolveHostProjectRoot(): string {
  const fromEnv = process.env.BUMP_VERSION_PROJECT_ROOT ?? process.env.VERSION_CHECK_ROOT;
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  let dir = path.resolve(process.cwd());
  const root = path.parse(dir).root;
  while (dir !== root) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error(msgPackageJsonNotFound());
}

/** Path to package.json as in `git show ref:<path>` (posix, relative to repo root). */
function packageJsonPathInGitRepo(projectRoot: string): string {
  const gitRoot = execSync('git rev-parse --show-toplevel', {
    encoding: 'utf-8',
    cwd: projectRoot,
  }).trim();
  const absPkg = path.join(projectRoot, 'package.json');
  const rel = path.relative(gitRoot, absPkg);
  if (rel.startsWith('..')) {
    throw new Error(msgPackageJsonOutsideGit());
  }
  return rel.split(path.sep).join('/');
}

function resolveCliBaseBranch(): string {
  return resolveBaseBranch({
    cliBranch: CLI_BASE_BRANCH,
    checkOnly: CHECK_ONLY || CI_REBASE,
    ciTargetBranch: process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME,
    githubBaseBranch: process.env.GITHUB_BASE_REF,
    envBaseBranch: process.env.VERSION_CHECK_BASE_BRANCH,
  });
}

function tryFetchOriginBranch(branch: string, cwd: string): boolean {
  // --depth=1 only in CI (--check-only): on dev machines it would shallow the whole repo
  const fetchArgs = ['fetch', 'origin', `refs/heads/${branch}`, ...(CHECK_ONLY ? ['--depth=1'] : [])];
  return spawnSync('git', fetchArgs, {
    cwd,
    stdio: ['ignore', 'ignore', 'ignore'],
  }).status === 0;
}

function currentBranchName(cwd: string): string | null {
  try {
    const name = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf-8',
    }).trim();
    return name || null;
  } catch {
    return null;
  }
}

function refCommit(cwd: string, ref: string): string | null {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    cwd,
    encoding: 'utf-8',
  });
  if (result.status !== 0) return null;
  const sha = result.stdout.trim();
  return sha || null;
}

/** SHA recorded in rebase-merge/onto or rebase-apply/onto while post-rewrite is running. */
function readRebaseOnto(cwd: string): string | null {
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    let ontoPath: string;
    try {
      ontoPath = execFileSync('git', ['rev-parse', '--git-path', `${dir}/onto`], {
        cwd,
        encoding: 'utf-8',
      }).trim();
    } catch {
      continue;
    }
    const abs = path.isAbsolute(ontoPath) ? ontoPath : path.resolve(cwd, ontoPath);
    if (!fs.existsSync(abs)) continue;
    const recorded = fs.readFileSync(abs, 'utf-8').trim();
    if (!recorded) continue;
    return refCommit(cwd, recorded) ?? recorded;
  }
  return null;
}

function countCommitsNotIn(cwd: string, ref: string): number | null {
  const result = spawnSync('git', ['rev-list', '--count', `${ref}..HEAD`], {
    cwd,
    encoding: 'utf-8',
  });
  if (result.status !== 0) return null;
  const count = Number(result.stdout.trim());
  return Number.isInteger(count) ? count : null;
}

/**
 * Why `--post-rebase` should leave the version alone.
 * Null means this rebase should bump relative to the base branch.
 * Compares the rebase target before fetching, so a newer origin tip does not hide the branch we rebased onto.
 */
function rebaseBumpSkipReason(cwd: string, baseBranch: string): string | null {
  const branch = currentBranchName(cwd);
  if (!branch || branch === 'HEAD') return msgSkipRebaseDetached();
  if (branch === baseBranch) return msgSkipRebaseOnBaseBranch(branch);

  const onto = readRebaseOnto(cwd);
  const originRef = `origin/${baseBranch}`;
  const originSha = refCommit(cwd, originRef);
  const localSha = refCommit(cwd, baseBranch);
  const ontoIsBase = onto != null && (onto === originSha || onto === localSha);
  if (!ontoIsBase) return msgSkipRebaseNotOntoBase(baseBranch);

  const comparisonRef = originSha ? originRef : baseBranch;
  const unique = countCommitsNotIn(cwd, comparisonRef);
  if (unique == null) {
    throw new Error(`Could not list commits on this branch that are missing from ${baseBranch}.`);
  }
  if (unique < 1) return msgSkipRebaseNoUniqueCommits(baseBranch);
  return null;
}

/** Skip version gate during rebase/cherry-pick so git `--continue` can finish. */
function shouldSkipForRebaseOrCherryPick(cwd: string): boolean {
  try {
    const gitDirRaw = execSync('git rev-parse --git-dir', {
      encoding: 'utf-8',
      cwd,
    }).trim();
    const gitDir = path.resolve(cwd, gitDirRaw);
    return isRebaseOrCherryPickInProgress((marker) => fs.existsSync(path.join(gitDir, marker)));
  } catch {
    return false;
  }
}

function getOriginBranchPackageVersion(ref: string, projectRoot: string, packageJsonGitPath: string): string | null {
  try {
    const out = execFileSync('git', ['show', `${ref}:${packageJsonGitPath}`], {
      encoding: 'utf-8',
      cwd: projectRoot,
    });
    const data = JSON.parse(out) as { version?: string };
    return data.version ?? null;
  } catch {
    return null;
  }
}

type PackageJson = Record<string, unknown> & { version?: string };

function applyVersion(
  rootDir: string,
  packagePath: string,
  pkgGitPath: string,
  pkg: PackageJson,
  currentVersion: string,
  newVersion: string,
  commitArgs?: string[],
  message?: string,
): void {
  pkg.version = newVersion;
  const updated = `${JSON.stringify(pkg, null, 2)}\n`;
  const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: rootDir,
    encoding: 'utf-8',
  }).trim();
  const git = (args: string[], env = process.env, input?: string) =>
    execFileSync('git', args, { cwd: gitRoot, env, input, encoding: 'utf-8' });
  const indexMode = git(['ls-files', '--stage', '--', pkgGitPath]).split(' ')[0];
  const mode = commitArgs
    ? git(['ls-tree', 'HEAD', '--', pkgGitPath]).split(' ')[0]
    : indexMode;
  const blob = git(['hash-object', '-w', '--stdin'], process.env, updated).trim();
  const stage = (env: NodeJS.ProcessEnv) => git(['update-index', '--add', '--cacheinfo', mode, blob, pkgGitPath], env);

  if (commitArgs) {
    const indexed = indexMode ? JSON.parse(git(['show', `:${pkgGitPath}`])) as PackageJson : null;

    // Isolate the commit from anything the user has staged.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-bump-'));
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tempDir, 'index') };
    try {
      git(['read-tree', 'HEAD'], env);
      stage(env);
      git(['-c', 'core.hooksPath=/dev/null', 'commit', '--no-verify', ...commitArgs], env, message);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    // Preserve staged edits to other package fields as well.
    if (indexed?.version === currentVersion) {
      indexed.version = newVersion;
      const indexBlob = git(['hash-object', '-w', '--stdin'], process.env, `${JSON.stringify(indexed, null, 2)}\n`).trim();
      git(['update-index', '--cacheinfo', indexMode, indexBlob, pkgGitPath]);
    }
  } else {
    stage(process.env);
  }

  // Only synchronize the version in the working copy; never stage its other edits.
  try {
    const working = JSON.parse(fs.readFileSync(packagePath, 'utf-8')) as PackageJson;
    if (working.version === currentVersion) {
      working.version = newVersion;
      fs.writeFileSync(packagePath, `${JSON.stringify(working, null, 2)}\n`, 'utf-8');
    }
  } catch {
    // A deleted or temporarily invalid working copy does not affect the index.
  }
}

function runReleaseBump(rootDir: string, packagePath: string, pkgGitPath: string): void {
  const flag = AMEND ? '--amend' : '--commit';
  if (shouldSkipForRebaseOrCherryPick(rootDir)) {
    throw new Error(`${flag} cannot run during rebase or cherry-pick.`);
  }

  const git = (args: string[]) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf-8' });
  const head = git(['rev-parse', 'HEAD']).trim();
  const pkg = JSON.parse(git(['show', `${head}:${pkgGitPath}`])) as PackageJson;
  const currentVersion = pkg.version;
  const newVersion = typeof currentVersion === 'string' ? bumpPatch(currentVersion) : null;
  if (!currentVersion || !newVersion) {
    throw new Error(`Invalid or missing package.json version in HEAD: ${currentVersion}.`);
  }

  const message = git(['log', '-1', AMEND ? '--format=%B' : '--format=%s', head]);
  const alreadyBumped = AMEND
    ? commitMessageRecordsVersion(message, currentVersion)
    : isBumpCommitSubject(message, currentVersion);
  if (alreadyBumped) {
    console.log(`Skipping ${flag} because HEAD already records version ${currentVersion}.`);
    return;
  }

  const gitlabBranch = process.env.CI_COMMIT_BRANCH?.trim() || process.env.CI_COMMIT_REF_NAME?.trim();
  const currentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const branch = currentBranch === 'HEAD' ? gitlabBranch : currentBranch;
  if (!branch) {
    throw new Error(`${flag} requires a branch or CI_COMMIT_BRANCH in a detached checkout.`);
  }

  applyVersion(rootDir, packagePath, pkgGitPath, pkg, currentVersion, newVersion,
    [...(AMEND ? ['--amend'] : []), '--cleanup=verbatim', '-F', '-'],
    AMEND ? appendVersionToCommitMessage(message, newVersion) : bumpCommitSubject(newVersion));
  console.log(`Bumped package.json ${currentVersion} → ${newVersion} (${flag}).`);

  if (process.env.CI && gitlabBranch) {
    const target = `refs/heads/${branch}`;
    const lease = AMEND ? [`--force-with-lease=${target}:${head}`] : [];
    execFileSync('git', ['push', ...lease, 'origin', `HEAD:${target}`], {
      cwd: rootDir,
      stdio: 'inherit',
    });
  }
}

async function main(): Promise<void> {
  if (argv[0] === 'init') {
    const rootDir = (() => {
      try {
        return resolveHostProjectRoot();
      } catch (err) {
        console.error(err instanceof Error ? err.message : err);
        process.exit(1);
      }
    })();
    void runInit(argv.slice(1), { projectRoot: rootDir }).catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
    return;
  }

  if (CHECK_ONLY && POST_REBASE) {
    console.error(msgConflictingFlags());
    process.exit(1);
  }

  if ([CHECK_ONLY, POST_REBASE, CI_REBASE, COMMIT, AMEND].filter(Boolean).length > 1) {
    console.error('Use only one of --check-only, --post-rebase, --ci-rebase, --commit and --amend.');
    process.exit(1);
  }

  if (REQUIRE_INCREASE && !CHECK_ONLY) {
    console.error('--require-increase must be used with --check-only.');
    process.exit(1);
  }

  if (COMMIT_ON_REBASE && !POST_REBASE) {
    console.error(msgCommitOnRebaseRequiresPostRebase());
    process.exit(1);
  }

  if (NO_BUMP_ON_REBASE && COMMIT_ON_REBASE) {
    console.error(msgRebaseBumpFlagsConflict());
    process.exit(1);
  }

  const afterRebase = POST_REBASE || CI_REBASE;
  if (afterRebase && NO_BUMP_ON_REBASE) {
    console.log(msgSkipBumpOnRebase());
    process.exit(0);
  }

  const rootDir = resolveHostProjectRoot();
  const packagePath = path.join(rootDir, 'package.json');
  const pkgGitPath = packageJsonPathInGitRepo(rootDir);

  if (COMMIT || AMEND) {
    try {
      runReleaseBump(rootDir, packagePath, pkgGitPath);
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
    return;
  }

  if (!CI_REBASE && SKIP_BRANCH_PREFIXES.length > 0) {
    const branch = currentBranchName(rootDir);
    const matchedPrefix = branch ? matchingSkipBranchPrefix(branch, SKIP_BRANCH_PREFIXES) : undefined;
    if (branch && matchedPrefix) {
      console.log(msgSkipBranchPrefix(branch, matchedPrefix));
      process.exit(0);
    }
  }

  // post-rewrite runs before Git removes rebase markers; only pre-commit skips those.
  // CI --check-only must still enforce the version constraint.
  const cherryPickPath = execFileSync('git', ['rev-parse', '--git-path', 'CHERRY_PICK_HEAD'], { cwd: rootDir, encoding: 'utf-8' }).trim();
  if (!CHECK_ONLY && ((!POST_REBASE && shouldSkipForRebaseOrCherryPick(rootDir)) ||
    fs.existsSync(path.resolve(rootDir, cherryPickPath)))) {
    console.log(msgSkipRebaseOrCherryPick());
    process.exit(0);
  }

  const baseBranch = resolveCliBaseBranch();
  if (POST_REBASE) {
    try {
      const skipReason = rebaseBumpSkipReason(rootDir, baseBranch);
      if (skipReason) {
        console.log(skipReason);
        process.exit(0);
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
  }

  const rebase = CI_REBASE ? await confirmGitLabRebase(rootDir, baseBranch, SKIP_BRANCH_PREFIXES) : undefined;
  if (CI_REBASE && !rebase) return;
  if (!rebase && !tryFetchOriginBranch(baseBranch, rootDir) && REQUIRE_INCREASE) {
    console.error(`Could not fetch origin/${baseBranch} for the strict version check.`);
    process.exit(1);
  }

  const source = CHECK_ONLY ? fs.readFileSync(packagePath, 'utf-8') :
    execFileSync('git', ['show', `${afterRebase ? 'HEAD' : ''}:${pkgGitPath}`], { cwd: rootDir, encoding: 'utf-8' });
  const pkg = JSON.parse(source) as PackageJson;
  const currentVersion = pkg.version;
  if (!currentVersion && !REQUIRE_INCREASE && !CI_REBASE) process.exit(0);
  if (typeof currentVersion !== 'string' || !currentVersion) {
    console.error('package.json must contain a version.');
    process.exit(1);
  }

  const baseRef = rebase?.base ?? (REQUIRE_INCREASE ? 'FETCH_HEAD' : `origin/${baseBranch}`);
  const originVersion = getOriginBranchPackageVersion(baseRef, rootDir, pkgGitPath);
  if (originVersion == null) {
    console.error(msgMissingOriginVersion(baseBranch));
    process.exit(1);
  }

  const decision = nextVersionAgainstOrigin(currentVersion, originVersion);
  if (decision == null) {
    console.error(msgInvalidVersions(currentVersion, originVersion));
    process.exit(1);
  }

  const { cmp, next: newVersion } = decision;

  if (cmp < 0 && !afterRebase) {
    console.error(msgBehindOrigin(currentVersion, originVersion, baseBranch));
    process.exit(1);
  }

  if (REQUIRE_INCREASE && cmp === 0) {
    console.error(`package.json version ${currentVersion} must be higher than origin/${baseBranch} (${originVersion}).`);
    process.exit(1);
  }

  if (CHECK_ONLY) {
    console.log(msgCheckOnlyOk(currentVersion, originVersion, baseBranch));
    process.exit(0);
  }

  if (cmp > 0) {
    console.log(msgAlreadyAhead(currentVersion, originVersion, baseBranch));
    process.exit(0);
  }

  const rebaseMessage = CI_REBASE || COMMIT_ON_REBASE ? bumpCommitSubject(newVersion) : undefined;
  applyVersion(
    rootDir,
    packagePath,
    pkgGitPath,
    pkg,
    currentVersion,
    newVersion,
    afterRebase
      ? (rebaseMessage ? ['--cleanup=verbatim', '-F', '-'] : ['--amend', '--no-edit'])
      : undefined,
    rebaseMessage,
  );
  if (rebase) {
    // The new commit must be a direct child of the exact MR head that was verified.
    if (refCommit(rootDir, 'HEAD^') !== rebase.head) throw new Error('The checkout changed during the bump.');
    execFileSync('git', [
      'push', `--force-with-lease=${rebase.ref}:${rebase.head}`, 'origin', `HEAD:${rebase.ref}`,
    ], { cwd: rootDir, stdio: 'inherit' });
    console.log(`Pushed package.json ${currentVersion} → ${newVersion} to ${rebase.ref}.`);
    return;
  }
  if (POST_REBASE) console.log(COMMIT_ON_REBASE ? msgRebaseCommitted() : msgAmended());
  console.log(msgBumped(currentVersion, newVersion, baseBranch, cmp < 0));

  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
