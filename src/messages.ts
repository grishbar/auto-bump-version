/** User-facing CLI text (no internal prefix). */

export function msgConflictingFlags(): string {
  return 'Cannot run --check-only and --post-rebase together. Use one or the other.';
}

export function msgCommitOnRebaseRequiresPostRebase(): string {
  return '--commit-on-rebase must be used with --post-rebase.';
}

export function msgRebaseBumpFlagsConflict(): string {
  return 'Cannot use --no-bump-on-rebase and --commit-on-rebase together.';
}

export function msgSkipBumpOnRebase(): string {
  return 'Skipping the version bump after rebase because --no-bump-on-rebase is set.';
}

export function msgSkipRebaseDetached(): string {
  return 'Skipping the version bump after rebase because HEAD is detached.';
}

export function msgSkipRebaseOnBaseBranch(branch: string): string {
  return `Skipping the version bump after rebase because ${branch} is the branch versions are compared against.`;
}

export function msgSkipRebaseNotOntoBase(branch: string): string {
  return `Skipping the version bump after rebase because this rebase targeted a branch other than ${branch}.`;
}

export function msgSkipRebaseNoUniqueCommits(branch: string): string {
  return `Skipping the version bump after rebase because every commit on this branch is already on ${branch}.`;
}

export function msgRebaseCommitted(): string {
  return 'Committed the version bump as a new commit.';
}

export function msgSkipRebaseOrCherryPick(): string {
  return 'Skipping the version bump because a rebase or cherry-pick is in progress.';
}

export function msgSkipBranchPrefix(branch: string, prefix: string): string {
  return `Skipping automatic versioning on ${branch} because the branch starts with "${prefix}".`;
}

export function msgMissingOriginVersion(branch: string): string {
  return `Could not read the version from origin/${branch}. Fetch that branch and try again.`;
}

export function msgInvalidVersions(current: string, origin: string): string {
  return `Invalid version. Expected 1.2.3 or 1.2.3-suffix, got "${current}" vs "${origin}".`;
}

export function msgBehindOrigin(current: string, origin: string, branch: string): string {
  return `package.json version ${current} is behind origin/${branch} (${origin}). Rebase onto ${branch} or bump the version yourself.`;
}

export function msgCheckOnlyOk(current: string, origin: string, branch: string): string {
  return `Version looks good: ${current} is not behind ${origin} on origin/${branch}.`;
}

export function msgAlreadyAhead(current: string, origin: string, branch: string): string {
  return `Nothing to do: package.json ${current} is already ahead of origin/${branch} (${origin}).`;
}

export function msgBumped(current: string, next: string, branch: string, behind: boolean): string {
  const reason = behind
    ? `it was behind origin/${branch}`
    : `it matched origin/${branch}`;
  return `Bumped package.json ${current} → ${next} because ${reason}, and staged the file.`;
}

export function msgAmended(): string {
  return 'Amended the last commit with the new version.';
}

export function msgPackageJsonNotFound(): string {
  return 'package.json not found. Run this from your project, or set BUMP_VERSION_PROJECT_ROOT.';
}

export function msgPackageJsonOutsideGit(): string {
  return 'package.json is outside the git repository.';
}
