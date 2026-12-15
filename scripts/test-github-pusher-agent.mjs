import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGitHubPusherRequest, executeGitHubPusherTool, parseAgentTask } from '../lib/github-pusher-agent.js';
import { preservePrivateRepositoryConsent } from '../lib/github-oauth.js';

test('Groq request is scoped to the selected repository and branch', () => {
  const request = buildGitHubPusherRequest({
    model: 'qwen/qwen3.8-27b',
    githubToken: 'github-user-token',
    repoFullName: 'owner/repo',
    branch: 'feature/fix-push',
    task: 'Fix the authentication regression and run the tests.'
  });

  assert.equal(request.model, 'qwen/qwen3.8-27b');
  assert.equal(request.writeAuthorized, false);
  assert.match(request.instructions, /only authorized repository is owner\/repo/i);
  assert.match(request.instructions, /only authorized branch is feature\/fix-push/i);
  assert.match(request.instructions, /main coordinator/i);
  assert.match(request.instructions, /Use the available repository tools directly/i);
  assert.doesNotMatch(request.instructions, /Work through up to four bounded specialist roles/i);
  assert.match(request.instructions, /Before every fetch, pull, or push, recheck/i);
  assert.match(request.instructions, /Before the final response, independently review/i);
  assert.match(request.instructions, /Never access another repository.*force-push/is);
  assert.match(request.input, /Target repository: owner\/repo/);
  assert.match(request.input, /Target branch: feature\/fix-push/);
  assert.match(request.instructions, /NOT AUTHORIZED — READ-ONLY/);
  assert.match(request.instructions, /do not edit, commit, or push/i);

  assert.equal(request.tools.every(tool => tool.type === 'function'), true);
  assert.deepEqual(request.tools.map(tool => tool.function.name), ['list_repository_files', 'read_repository_file']);
  assert.equal(Object.hasOwn(request, 'multi_agent'), false);
});

test('private repository consent survives normal re-login and explicit grant enables it', () => {
  assert.equal(preservePrivateRepositoryConsent(false, true), true);
  assert.equal(preservePrivateRepositoryConsent(true, false), true);
  assert.equal(preservePrivateRepositoryConsent(false, false), false);
});

test('repository listing uses the embedded tree SHA and skips a commit API request', async () => {
  const calls = [];
  const result = await executeGitHubPusherTool({
    name: 'list_repository_files',
    repoFullName: 'owner/repo',
    branch: 'main',
    github: async url => {
      calls.push(url);
      if (url.endsWith('/branches/main')) return {
        commit: { sha: 'a'.repeat(40), commit: { tree: { sha: 'b'.repeat(40) } } }
      };
      if (url.endsWith(`/git/trees/${'b'.repeat(40)}?recursive=1`)) return { tree: [{ type: 'blob', path: 'src/app.js', size: 12 }] };
      throw new Error(`Unexpected GitHub request: ${url}`);
    }
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(result.files, [{ path: 'src/app.js', size: 12, mode: undefined }]);
});

test('Groq request rejects invalid repository, task, and GitHub credentials', () => {
  const valid = {
    model: 'qwen/qwen3.8-27b',
    githubToken: 'github-user-token',
    repoFullName: 'owner/repo',
    branch: 'main',
    task: 'Run project checks.'
  };
  for (const repoFullName of ['owner', 'owner/repo/extra', '../repo', 'owner/repo?x=1']) {
    assert.throws(() => buildGitHubPusherRequest({ ...valid, repoFullName }), { code: 'INVALID_AGENT_REPOSITORY' });
  }
  assert.throws(() => buildGitHubPusherRequest({ ...valid, branch: '-main' }), { code: 'INVALID_BRANCH' });
  assert.throws(() => buildGitHubPusherRequest({ ...valid, githubToken: '' }), { code: 'GITHUB_NOT_CONNECTED' });
  for (const task of ['', '  ', 'x'.repeat(4001), 'read\0secrets']) {
    assert.throws(() => parseAgentTask(task), { code: 'INVALID_AGENT_TASK' });
  }
});

test('GitHub write operations require explicit task-level authorization', () => {
  const base = {
    model: 'qwen/qwen3.8-27b', githubToken: 'github-user-token',
    repoFullName: 'owner/repo', branch: 'main'
  };
  const readOnly = buildGitHubPusherRequest({
    ...base,
    task: 'Inspect this repository and report its current branch and project structure. Do not modify or push anything.'
  });
  assert.match(readOnly.instructions, /NOT AUTHORIZED — READ-ONLY/);

  const authorized = buildGitHubPusherRequest({
    ...base,
    task: 'Please make the requested fix, run tests, and commit and push the changes.'
  });
  assert.match(authorized.instructions, /EXPLICITLY AUTHORIZED by the task/);
  assert.deepEqual(authorized.tools.map(tool => tool.function.name), ['list_repository_files', 'read_repository_file', 'commit_repository_changes']);
});
