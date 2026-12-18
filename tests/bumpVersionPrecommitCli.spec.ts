import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach } from 'vitest';

const cliPath = fileURLToPath(new URL('../src/bumpVersionPrecommitCli.ts', import.meta.url));
const tsxBin = path.resolve('node_modules/.bin/tsx');
const fixtures: string[] = [];

afterEach(() => {
  for (const dir of fixtures.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed:\n${result.stderr}\n${result.stdout}`);
  }
  return result.stdout;
}

function writePkg(dir: string, version: string): void {
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'host-app', version }, null, 2)}\n`
  );
}

function readVersion(dir: string): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8')) as {
    version: string;
  };
  return pkg.version;
}

function createFixture(options: {
  originVersion: string;
  localVersion?: string;
  branch?: string;
}): { root: string; workDir: string } {
  const branch = options.branch ?? 'main';
  const tmpRoot = path.join(fileURLToPath(new URL('.', import.meta.url)), '.tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(tmpRoot, 'auto-bump-'));
  fixtures.push(root);

  const originDir = path.join(root, 'origin.git');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(originDir);
  fs.mkdirSync(workDir);

  git(originDir, ['init', '--bare', '--template=']);
  git(workDir, ['init', '-b', branch, '--template=']);
  git(workDir, ['config', 'user.email', 'test@example.com']);
  git(workDir, ['config', 'user.name', 'Test']);
  writePkg(workDir, options.originVersion);
  git(workDir, ['add', 'package.json']);
  git(workDir, ['commit', '-m', 'init']);
  git(workDir, ['remote', 'add', 'origin', originDir]);
  git(workDir, ['push', '-u', 'origin', branch]);

  if (options.localVersion != null && options.localVersion !== options.originVersion) {
    writePkg(workDir, options.localVersion);
    git(workDir, ['add', 'package.json']);
  }

  return { root, workDir };
}

function runCli(
  cwd: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = {}
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(tsxBin, [cliPath, ...args], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('bumpVersionPrecommit CLI', () => {
  test('--ci-rebase rejects an ordinary push before fetching or writing', () => {
    const { workDir } = createFixture({ originVersion: '1.2.3' });
    const result = runCli(workDir, ['--ci-rebase'], { CI_PIPELINE_SOURCE: 'push' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('GitLab MR job');
    expect(git(workDir, ['status', '--porcelain'])).toBe('');
  });

  test('--ci-rebase verifies both heads and pushes only the version to the MR branch', () => {
    const { root, workDir } = createFixture({ originVersion: '1.2.3.4', branch: 'develop' });
    const remote = path.join(root, 'origin.git');
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'Feature']);
    const before = git(workDir, ['rev-parse', 'HEAD']).trim();
    git(workDir, ['push', 'origin', 'feature']);
    git(workDir, ['checkout', 'develop']);
    fs.writeFileSync(path.join(workDir, 'base.txt'), 'base');
    git(workDir, ['add', 'base.txt']);
    git(workDir, ['commit', '-m', 'Advance develop']);
    git(workDir, ['push', 'origin', 'develop']);
    const base = git(workDir, ['rev-parse', 'HEAD']).trim();
    git(workDir, ['rebase', 'develop', 'feature']);
    git(workDir, ['push', '--force-with-lease', 'origin', 'feature']);
    git(workDir, ['checkout', '--detach']);
    const head = git(workDir, ['rev-parse', 'HEAD']).trim();

    const mock = path.join(root, 'gitlab.mjs');
    fs.writeFileSync(mock, `
      globalThis.fetch = async (url, options) => {
        if (url !== 'https://gitlab.example/api/v4/projects/1/merge_requests/2?include_rebase_in_progress=true'
            || options.headers['JOB-TOKEN'] !== 'test') throw new Error('Unexpected request');
        return Response.json({
          state: 'opened', source_project_id: 1, source_branch: 'feature', target_branch: 'develop',
          rebase_in_progress: false, merge_error: null, sha: '${head}',
          diff_refs: { base_sha: '${base}', start_sha: '${base}' },
        });
      };`);
    const env = {
      NODE_OPTIONS: `--import=${pathToFileURL(mock).href}`,
      CI_API_V4_URL: 'https://gitlab.example/api/v4', CI_JOB_TOKEN: 'test', CI_JOB_MANUAL: 'true',
      CI_PIPELINE_SOURCE: 'merge_request_event', CI_MERGE_REQUEST_EVENT_TYPE: 'detached',
      CI_PROJECT_ID: '1', CI_MERGE_REQUEST_PROJECT_ID: '1', CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '1',
      CI_MERGE_REQUEST_IID: '2', CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'feature',
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'develop', CI_MERGE_REQUEST_DIFF_BASE_SHA: base,
      CI_COMMIT_SHA: head, REBASE_BEFORE_SHA: before, REBASE_HEAD_SHA: head,
    };
    const args = ['--ci-rebase', '--base-branch', 'develop'];
    expect(runCli(workDir, args, { ...env, REBASE_HEAD_SHA: before }).status).toBe(1);
    expect(runCli(workDir, args, { ...env, CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '3' }).status).toBe(1);
    expect(runCli(workDir, [...args, '--skip-branch-prefix', 'feat'], env).status).toBe(0);
    expect(git(workDir, ['rev-parse', 'HEAD']).trim()).toBe(head);

    const result = runCli(workDir, args, env);
    expect(result.status, result.stderr).toBe(0);
    expect(git(remote, ['rev-parse', 'develop']).trim()).toBe(base);
    expect(git(remote, ['rev-parse', 'feature^']).trim()).toBe(head);
    expect(git(remote, ['diff', '--name-only', head, 'feature']).trim()).toBe('package.json');
    expect(JSON.parse(git(remote, ['show', 'feature:package.json'])).version).toBe('1.2.3.5');
    expect(git(remote, ['log', '-1', '--format=%B', 'feature']).trim()).toBe('1.2.3.5\n\nChangelog: exclude');
  });

  test('--commit adds a version commit with a changelog trailer and skips it on rerun', () => {
    const { workDir } = createFixture({ originVersion: '1.2.3.4' });
    fs.writeFileSync(path.join(workDir, 'staged.txt'), 'staged');
    git(workDir, ['add', 'staged.txt']);

    expect(runCli(workDir, ['--commit']).status).toBe(0);
    expect(readVersion(workDir)).toBe('1.2.3.5');
    expect(git(workDir, ['log', '-1', '--format=%B']).trim()).toBe('1.2.3.5\n\nChangelog: exclude');
    expect(git(workDir, ['diff', '--cached', '--name-only']).trim()).toBe('staged.txt');

    const head = git(workDir, ['rev-parse', 'HEAD']);
    expect(runCli(workDir, ['--commit']).status).toBe(0);
    expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  test('--amend preserves the message body and trailers and force-pushes from detached GitLab CI', () => {
    const { root, workDir } = createFixture({ originVersion: '1.2.3' });
    git(workDir, ['commit', '--amend', '-m', 'Feature', '-m', 'Body', '-m', 'Changelog: added']);
    git(workDir, ['push', '--force-with-lease', 'origin', 'main']);
    git(workDir, ['checkout', '--detach']);
    const env = { CI: 'true', CI_COMMIT_BRANCH: 'main' };

    expect(runCli(workDir, ['--amend'], env).status).toBe(0);
    expect(git(workDir, ['log', '-1', '--format=%B']).trim()).toBe(
      'Feature\n1.2.4\n\nBody\n\nChangelog: added'
    );
    expect(readVersion(workDir)).toBe('1.2.4');
    expect(git(workDir, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');

    const head = git(workDir, ['rev-parse', 'HEAD']);
    expect(git(path.join(root, 'origin.git'), ['rev-parse', 'refs/heads/main'])).toBe(head);
    expect(runCli(workDir, ['--amend'], env).status).toBe(0);
    expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  test('rejects combining the release flags', () => {
    const { workDir } = createFixture({ originVersion: '1.2.3' });
    expect(runCli(workDir, ['--commit', '--amend']).status).toBe(1);
    expect(readVersion(workDir)).toBe('1.2.3');
  });

  test('bumps patch and stages package.json when version equals origin', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const result = runCli(workDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Bumped package.json 1.0.0 → 1.0.1');
    expect(readVersion(workDir)).toBe('1.0.1');
    expect(git(workDir, ['diff', '--cached', '--name-only']).trim()).toBe('package.json');
  });

  test('skips the bump on a branch that starts with --skip-branch-prefix', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0', branch: 'release/1.2' });
    const result = runCli(workDir, ['--skip-branch-prefix', 'release*']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Skipping automatic versioning on release/1.2');
    expect(result.stdout).toContain('starts with "release"');
    expect(readVersion(workDir)).toBe('1.0.0');
    expect(git(workDir, ['diff', '--cached', '--name-only']).trim()).toBe('');
  });

  test('still bumps a branch outside the skipped prefixes', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0', branch: 'feature/release-notes' });
    const result = runCli(workDir, [
      '--base-branch', 'feature/release-notes',
      '--skip-branch-prefix', 'release',
      '--skip-branch-prefix', 'hotfix',
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Bumped package.json 1.0.0 → 1.0.1');
    expect(readVersion(workDir)).toBe('1.0.1');
  });

  test('--post-rebase stays quiet on a skipped branch prefix', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0', branch: 'release' });
    const result = runCli(workDir, ['--post-rebase', '--skip-branch-prefix', 'release']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Skipping automatic versioning on release');
    expect(readVersion(workDir)).toBe('1.0.0');
    expect(git(workDir, ['log', '-1', '--format=%s']).trim()).toBe('init');
  });

  test('--commit still bumps on a skipped branch prefix', () => {
    const { workDir } = createFixture({ originVersion: '1.2.3', branch: 'release/1.0' });
    const result = runCli(workDir, ['--commit', '--skip-branch-prefix', 'release']);

    expect(result.status).toBe(0);
    expect(readVersion(workDir)).toBe('1.2.4');
  });

  test('is a no-op when version is already ahead of origin', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0', localVersion: '1.0.1' });
    const before = fs.readFileSync(path.join(workDir, 'package.json'), 'utf-8');
    const result = runCli(workDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Nothing to do');
    expect(fs.readFileSync(path.join(workDir, 'package.json'), 'utf-8')).toBe(before);
    expect(git(workDir, ['diff', '--cached', '--name-only']).trim()).toBe('package.json');
  });

  test('exits 1 when version is behind origin without --post-rebase', () => {
    const { workDir } = createFixture({ originVersion: '1.0.1', localVersion: '1.0.0' });
    const result = runCli(workDir);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is behind origin/main');
    expect(readVersion(workDir)).toBe('1.0.0');
  });

  test('--check-only does not write package.json', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const before = fs.readFileSync(path.join(workDir, 'package.json'), 'utf-8');
    const result = runCli(workDir, ['--check-only']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Version looks good');
    expect(fs.readFileSync(path.join(workDir, 'package.json'), 'utf-8')).toBe(before);
  });

  test.each([
    ['1.0.0', 1],
    ['1.0.1', 1],
    ['1.0.2', 0],
  ] as const)('checks version %s against the GitLab target in strict mode', (version, status) => {
    const { workDir } = createFixture({ originVersion: '1.0.1', localVersion: version, branch: 'develop' });
    const result = runCli(workDir, ['--check-only', '--require-increase'], {
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'develop',
    });

    expect(result.status).toBe(status);
    expect(readVersion(workDir)).toBe(version);
  });

  test('strict mode fails when the remote base cannot be fetched', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0', localVersion: '1.0.1' });
    git(workDir, ['remote', 'set-url', 'origin', './nonexistent']);

    const result = runCli(workDir, ['--check-only', '--require-increase']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Could not fetch origin/main');
  });

  test('bumps when only a stale REBASE_HEAD remains', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const gitDir = git(workDir, ['rev-parse', '--git-dir']).trim();
    fs.writeFileSync(path.join(workDir, gitDir, 'REBASE_HEAD'), git(workDir, ['rev-parse', 'HEAD']));
    const result = runCli(workDir);

    expect(result.status).toBe(0);
    expect(readVersion(workDir)).toBe('1.0.1');
  });

  test('exits 1 when --check-only and --post-rebase are used together', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const result = runCli(workDir, ['--check-only', '--post-rebase']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cannot run --check-only and --post-rebase together');
  });

  test('uses the staged version and preserves unstaged fields', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    fs.writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ version: '9.0.0', private: true }));
    expect(runCli(workDir).status).toBe(0);
    const indexed = JSON.parse(git(workDir, ['show', ':package.json']));
    expect(indexed.version).toBe('1.0.1');
    expect(indexed.private).toBeUndefined();
    expect(readVersion(workDir)).toBe('9.0.0');
  });

  test('skips cherry-pick even when the staged version is behind', () => {
    const { workDir } = createFixture({ originVersion: '2.0.0', localVersion: '1.0.0' });
    fs.writeFileSync(path.join(workDir, '.git', 'CHERRY_PICK_HEAD'), 'dummy');
    expect(runCli(workDir).status).toBe(0);
    expect(readVersion(workDir)).toBe('1.0.0');
  });

  function markRebaseOnto(workDir: string, sha: string): void {
    const rebaseMerge = path.join(workDir, '.git', 'rebase-merge');
    fs.mkdirSync(rebaseMerge, { recursive: true });
    fs.writeFileSync(path.join(rebaseMerge, 'onto'), `${sha}\n`);
  }

  test('post-rebase amends HEAD despite rebase markers and preserves staged edits', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const mainSha = git(workDir, ['rev-parse', 'main']).trim();
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'feature']);
    markRebaseOnto(workDir, mainSha);
    fs.writeFileSync(path.join(workDir, 'extra.txt'), 'pending');
    git(workDir, ['add', 'extra.txt']);
    fs.writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: 'host-app', version: '1.0.0', private: true }));
    git(workDir, ['add', 'package.json']);
    const result = runCli(workDir, ['--post-rebase']);
    expect(result.status, result.stderr).toBe(0);
    const committed = JSON.parse(git(workDir, ['show', 'HEAD:package.json']));
    expect(committed.version).toBe('1.0.1');
    expect(committed.private).toBeUndefined();
    expect(git(workDir, ['ls-tree', '--name-only', 'HEAD'])).not.toContain('extra.txt');
    expect(JSON.parse(git(workDir, ['show', ':package.json'])).private).toBe(true);
    expect(git(workDir, ['diff', '--cached', '--name-only'])).toContain('extra.txt');
    expect(git(workDir, ['log', '-1', '--format=%s']).trim()).toBe('feature');
  });

  test('post-rebase leaves the base branch unchanged', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    markRebaseOnto(workDir, git(workDir, ['rev-parse', 'main']).trim());
    const result = runCli(workDir, ['--post-rebase']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('branch versions are compared against');
    expect(readVersion(workDir)).toBe('1.0.0');
    expect(git(workDir, ['log', '-1', '--format=%s']).trim()).toBe('init');
  });

  test('post-rebase skips a rebase that did not land on the base branch', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'feature']);
    markRebaseOnto(workDir, git(workDir, ['rev-parse', 'HEAD']).trim());
    const result = runCli(workDir, ['--post-rebase']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('targeted a branch other than main');
    expect(readVersion(workDir)).toBe('1.0.0');
    expect(git(workDir, ['rev-list', '--count', 'HEAD']).trim()).toBe('2');
  });

  test('post-rebase skips a branch whose commits are already on the base branch', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const mainSha = git(workDir, ['rev-parse', 'main']).trim();
    git(workDir, ['checkout', '-b', 'feature']);
    markRebaseOnto(workDir, mainSha);
    const result = runCli(workDir, ['--post-rebase']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already on main');
    expect(readVersion(workDir)).toBe('1.0.0');
  });

  test('--no-bump-on-rebase leaves the version unchanged after a qualifying rebase', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const mainSha = git(workDir, ['rev-parse', 'main']).trim();
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'feature']);
    markRebaseOnto(workDir, mainSha);
    const result = runCli(workDir, ['--post-rebase', '--no-bump-on-rebase']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--no-bump-on-rebase');
    expect(readVersion(workDir)).toBe('1.0.0');
    expect(git(workDir, ['log', '-1', '--format=%s']).trim()).toBe('feature');
  });

  test('--no-bump-on-rebase does not affect the pre-commit bump', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const result = runCli(workDir, ['--no-bump-on-rebase']);

    expect(result.status).toBe(0);
    expect(readVersion(workDir)).toBe('1.0.1');
  });

  test('--commit-on-rebase adds a version commit instead of amending', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const mainSha = git(workDir, ['rev-parse', 'main']).trim();
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'feature']);
    markRebaseOnto(workDir, mainSha);
    const result = runCli(workDir, ['--post-rebase', '--commit-on-rebase']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('new commit');
    expect(git(workDir, ['log', '-1', '--format=%B']).trim()).toBe('1.0.1\n\nChangelog: exclude');
    expect(git(workDir, ['log', '-1', '--skip=1', '--format=%s']).trim()).toBe('feature');
    expect(JSON.parse(git(workDir, ['show', 'HEAD:package.json'])).version).toBe('1.0.1');
    expect(JSON.parse(git(workDir, ['show', 'HEAD^:package.json'])).version).toBe('1.0.0');
    expect(readVersion(workDir)).toBe('1.0.1');
  });

  test('rejects --commit-on-rebase without --post-rebase', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const result = runCli(workDir, ['--commit-on-rebase']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--commit-on-rebase must be used with --post-rebase');
    expect(readVersion(workDir)).toBe('1.0.0');
  });

  test('rejects combining --no-bump-on-rebase and --commit-on-rebase', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const result = runCli(workDir, ['--post-rebase', '--no-bump-on-rebase', '--commit-on-rebase']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cannot use --no-bump-on-rebase and --commit-on-rebase together');
    expect(readVersion(workDir)).toBe('1.0.0');
  });

  test('a real rebase automatically bumps the last commit through post-rewrite', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'feature']);
    git(workDir, ['checkout', 'main']);
    writePkg(workDir, '1.0.1');
    git(workDir, ['add', 'package.json']);
    git(workDir, ['commit', '-m', 'base update']);
    git(workDir, ['push', 'origin', 'main']);
    git(workDir, ['checkout', 'feature']);
    const hooks = path.join(workDir, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'post-rewrite'),
      `#!/bin/sh\nif [ "$1" = rebase ]; then\n  "${tsxBin}" "${cliPath}" --post-rebase\nfi\n`, { mode: 0o755 });
    git(workDir, ['rebase', 'main']);
    expect(JSON.parse(git(workDir, ['show', 'HEAD:package.json'])).version).toBe('1.0.2');
    expect(git(workDir, ['log', '-1', '--format=%s']).trim()).toBe('feature');
    expect(git(workDir, ['status', '--porcelain']).trim()).toBe('');
  });

  test('a rebase onto another branch does not bump the version', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    git(workDir, ['checkout', '-b', 'other']);
    fs.writeFileSync(path.join(workDir, 'other.txt'), 'other');
    git(workDir, ['add', 'other.txt']);
    git(workDir, ['commit', '-m', 'other']);
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'feature']);
    const hooks = path.join(workDir, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'post-rewrite'),
      `#!/bin/sh\nif [ "$1" = rebase ]; then\n  "${tsxBin}" "${cliPath}" --post-rebase\nfi\n`, { mode: 0o755 });
    git(workDir, ['rebase', 'other']);

    expect(JSON.parse(git(workDir, ['show', 'HEAD:package.json'])).version).toBe('1.0.0');
    expect(git(workDir, ['log', '-1', '--format=%s']).trim()).toBe('feature');
    expect(git(workDir, ['rev-list', '--count', 'HEAD']).trim()).toBe('3');
  });

  test('a real rebase can record the bump as a new commit', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    git(workDir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature');
    git(workDir, ['add', 'feature.txt']);
    git(workDir, ['commit', '-m', 'feature']);
    git(workDir, ['checkout', 'main']);
    writePkg(workDir, '1.0.1');
    git(workDir, ['add', 'package.json']);
    git(workDir, ['commit', '-m', 'base update']);
    git(workDir, ['push', 'origin', 'main']);
    git(workDir, ['checkout', 'feature']);
    const hooks = path.join(workDir, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'post-rewrite'),
      `#!/bin/sh\nif [ "$1" = rebase ]; then\n  "${tsxBin}" "${cliPath}" --post-rebase --commit-on-rebase\nfi\n`, { mode: 0o755 });
    git(workDir, ['rebase', 'main']);

    expect(git(workDir, ['log', '-1', '--format=%B']).trim()).toBe('1.0.2\n\nChangelog: exclude');
    expect(git(workDir, ['log', '-1', '--skip=1', '--format=%s']).trim()).toBe('feature');
    expect(JSON.parse(git(workDir, ['show', 'HEAD:package.json'])).version).toBe('1.0.2');
    expect(JSON.parse(git(workDir, ['show', 'HEAD^:package.json'])).version).toBe('1.0.1');
  });

  test('init --yes writes Husky hooks for main', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const result = runCli(workDir, ['init', '--yes']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Using base branch: main');
    expect(result.stdout).toContain('Wrote .husky/pre-commit');
    expect(fs.readFileSync(path.join(workDir, '.husky/pre-commit'), 'utf-8')).toContain(
      "--base-branch 'main'"
    );
    expect(fs.readFileSync(path.join(workDir, '.husky/post-rewrite'), 'utf-8')).toContain(
      '--post-rebase'
    );
    expect(fs.existsSync(path.join(workDir, '.github/workflows/check-version.yml'))).toBe(true);
  });

  test('init --base-branch records the chosen branch', () => {
    const { workDir } = createFixture({ originVersion: '1.0.0' });
    const result = runCli(workDir, ['init', '--yes', '--base-branch', 'develop']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Using base branch: develop');
    expect(fs.readFileSync(path.join(workDir, '.husky/pre-commit'), 'utf-8')).toContain(
      "--base-branch 'develop'"
    );
  });
});
