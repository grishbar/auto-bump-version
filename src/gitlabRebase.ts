import { execFileSync } from 'node:child_process';
import { matchingSkipBranchPrefix } from './bumpVersionPrecommit.js';
import { msgSkipBranchPrefix } from './messages.js';

const sha = /^[a-f0-9]{40}$/;

/** GitLab runs the rebase on the server. The caller supplies both heads when playing the job. */
export async function confirmGitLabRebase(cwd: string, baseBranch: string, skipPrefixes: string[]) {
  const {
    CI_API_V4_URL: api, CI_JOB_TOKEN: token, CI_PROJECT_ID: project,
    CI_MERGE_REQUEST_IID: iid, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: branch,
    CI_MERGE_REQUEST_DIFF_BASE_SHA: base, CI_COMMIT_SHA: head, REBASE_BEFORE_SHA: before,
  } = process.env;

  if (
    process.env.CI_PIPELINE_SOURCE !== 'merge_request_event' ||
    process.env.CI_MERGE_REQUEST_EVENT_TYPE !== 'detached' ||
    process.env.CI_JOB_MANUAL !== 'true' ||
    !project || process.env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID !== project ||
    process.env.CI_MERGE_REQUEST_PROJECT_ID !== project ||
    process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME !== baseBranch ||
    !branch || branch === baseBranch || !iid || !api || !token
  ) {
    throw new Error('--ci-rebase requires a manual, same-project GitLab MR job targeting the selected base branch.');
  }
  const prefix = matchingSkipBranchPrefix(branch, skipPrefixes);
  if (prefix) {
    console.log(msgSkipBranchPrefix(branch, prefix));
    return;
  }
  if (
    !head || !sha.test(head) || head !== process.env.REBASE_HEAD_SHA ||
    !before || !sha.test(before) || before === head || !base || !sha.test(base)
  ) {
    throw new Error('--ci-rebase requires REBASE_BEFORE_SHA and REBASE_HEAD_SHA for this pipeline.');
  }

  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const ref = `refs/heads/${branch}`;
  git('check-ref-format', ref);
  git('check-ref-format', `refs/heads/${baseBranch}`);
  if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD' || git('rev-parse', 'HEAD') !== head) {
    throw new Error('Expected a detached checkout of the rebased commit.');
  }

  const url = `${api}/projects/${project}/merge_requests/${iid}?include_rebase_in_progress=true`;
  const response = await fetch(url, { headers: { 'JOB-TOKEN': token }, redirect: 'error' });
  if (!response.ok) throw new Error(`GitLab MR request failed (HTTP ${response.status}).`);
  const mr = await response.json();
  if (
    mr.state !== 'opened' || String(mr.source_project_id) !== project ||
    mr.source_branch !== branch || mr.target_branch !== baseBranch ||
    mr.rebase_in_progress !== false || mr.merge_error !== null || mr.sha !== head ||
    mr.diff_refs?.base_sha !== base || mr.diff_refs.start_sha !== base || head === base
  ) {
    console.log('Skipping an ineligible or superseded rebase.');
    return;
  }

  git('fetch', '--no-tags', 'origin', `refs/heads/${baseBranch}`);
  if (git('rev-parse', 'FETCH_HEAD') !== base) {
    console.log(`Skipping because origin/${baseBranch} has advanced.`);
    return;
  }
  // The old head can be absent from a fresh checkout after GitLab rewrites the branch.
  git('fetch', '--no-tags', 'origin', before);
  if (
    git('merge-base', base, head) !== base || git('merge-base', base, before) === base ||
    git('merge-tree', '--write-tree', base, before) !== git('rev-parse', 'HEAD^{tree}')
  ) {
    throw new Error('The commit does not match the expected rebase result.');
  }
  return { ref, head, base };
}
