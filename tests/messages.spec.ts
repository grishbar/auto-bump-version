import {
  msgAlreadyAhead,
  msgBehindOrigin,
  msgBumped,
  msgCheckOnlyOk,
  msgCommitOnRebaseRequiresPostRebase,
  msgConflictingFlags,
  msgRebaseBumpFlagsConflict,
  msgRebaseCommitted,
  msgSkipBranchPrefix,
  msgSkipBumpOnRebase,
  msgSkipRebaseNoUniqueCommits,
  msgSkipRebaseNotOntoBase,
  msgSkipRebaseOnBaseBranch,
  msgSkipRebaseOrCherryPick,
} from '../src/messages';

describe('CLI messages', () => {
  test('explain bump, skip, and failure in plain language', () => {
    expect(msgBumped('1.0.0', '1.0.1', 'main', false)).toBe(
      'Bumped package.json 1.0.0 → 1.0.1 because it matched origin/main, and staged the file.'
    );
    expect(msgBehindOrigin('1.0.0', '1.0.5', 'main')).toContain('is behind origin/main');
    expect(msgCheckOnlyOk('1.0.1', '1.0.0', 'main')).toContain('Version looks good');
    expect(msgAlreadyAhead('1.0.2', '1.0.0', 'main')).toContain('Nothing to do');
    expect(msgSkipRebaseOrCherryPick()).toContain('rebase or cherry-pick');
    expect(msgSkipBranchPrefix('release/1.2', 'release')).toBe(
      'Skipping automatic versioning on release/1.2 because the branch starts with "release".'
    );
    expect(msgConflictingFlags()).toContain('Use one or the other');
    expect(msgCommitOnRebaseRequiresPostRebase()).toContain('--post-rebase');
    expect(msgRebaseBumpFlagsConflict()).toContain('--no-bump-on-rebase');
    expect(msgSkipBumpOnRebase()).toContain('--no-bump-on-rebase');
    expect(msgSkipRebaseOnBaseBranch('develop')).toContain('develop');
    expect(msgSkipRebaseNotOntoBase('develop')).toContain('other than develop');
    expect(msgSkipRebaseNoUniqueCommits('develop')).toContain('already on develop');
    expect(msgRebaseCommitted()).toContain('new commit');
  });
});
