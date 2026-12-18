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
  assert.match(request.instructions, /only initially authorized branch is feature\/fix-push/i);
  assert.match(request.instructions, /main coordinator/i);
  assert.match(request.instructions, /user explicitly selected these permissions/i);
  assert.match(request.instructions, /Before every remote write, recheck/i);
  assert.match(request.instructions, /Never access another repository.*force-push/is);
  assert.match(request.instructions, /Never push directly to the main branch/i);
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

test('permission presets expose only the capabilities selected for this run', () => {
  const base = {
    model: 'qwen/qwen3.8-27b',
    githubToken: 'github-user-token',
    repoFullName: 'owner/repo',
    branch: 'main',
    task: 'Review the repository and suggest improvements.'
  };

  const readOnly = buildGitHubPusherRequest({ ...base, permissions: { preset: 'read_only' } });
  assert.deepEqual(readOnly.tools.map(tool => tool.function.name), ['list_repository_files', 'read_repository_file']);
  assert.equal(readOnly.canCommitAndPush, false);

  const assisted = buildGitHubPusherRequest({ ...base, permissions: { preset: 'assisted' } });
  assert.deepEqual(assisted.tools.map(tool => tool.function.name), [
    'list_repository_files', 'read_repository_file', 'propose_repository_changes'
  ]);
  assert.equal(assisted.permissions.delete_files, false);
  assert.equal(assisted.canCommitAndPush, false);
  assert.match(assisted.instructions, /Proposal.*do not change GitHub/i);

  const write = buildGitHubPusherRequest({ ...base, permissions: { preset: 'write_access' } });
  assert.ok(write.tools.some(tool => tool.function.name === 'commit_repository_changes'));
  assert.equal(write.canCommitAndPush, true);
  assert.equal(write.permissions.run_checks, false);

  const full = buildGitHubPusherRequest({ ...base, permissions: { preset: 'full_access' } });
  assert.deepEqual(full.tools.map(tool => tool.function.name), [
    'list_repository_files', 'read_repository_file', 'propose_repository_changes',
    'commit_repository_changes', 'create_repository_branch', 'run_repository_checks'
  ]);
  assert.equal(full.permissions.run_checks, true);
  assert.equal(full.permissions.create_branches, true);
});

test('individual permission switches override presets and commit plus push are both required', () => {
  const base = {
    model: 'qwen/qwen3.8-27b',
    githubToken: 'github-user-token',
    repoFullName: 'owner/repo',
    branch: 'main',
    task: 'Fix the selected issue.'
  };
  const custom = buildGitHubPusherRequest({
    ...base,
    permissions: {
      preset: 'full_access',
      delete_files: false,
      commit_changes: true,
      push_changes: false
    }
  });
  assert.equal(custom.permissions.delete_files, false);
  assert.equal(custom.canCommitAndPush, false);
  assert.ok(custom.tools.some(tool => tool.function.name === 'propose_repository_changes'));
  assert.ok(!custom.tools.some(tool => tool.function.name === 'commit_repository_changes'));
});

test('task-level prohibition still disables file writing even with a write preset', () => {
  const request = buildGitHubPusherRequest({
    model: 'qwen/qwen3.8-27b',
    githubToken: 'github-user-token',
    repoFullName: 'owner/repo',
    branch: 'main',
    task: 'Inspect the repository. Do not modify, commit, or push anything.',
    permissions: { preset: 'full_access' }
  });
  assert.equal(request.canCommitAndPush, false);
  assert.equal(request.permissions.edit_files, false);
  assert.equal(request.permissions.commit_changes, false);
  assert.deepEqual(request.tools.map(tool => tool.function.name), [
    'list_repository_files', 'read_repository_file', 'run_repository_checks'
  ]);
});

test('agent tools reject operations disabled by individual permissions', async () => {
  const github = async () => { throw new Error('GitHub should not be called for a denied operation.'); };
  const denied = [
    ['propose_repository_changes', { preset: 'read_only' }],
    ['commit_repository_changes', { preset: 'assisted' }],
    ['create_repository_branch', { preset: 'read_only' }],
    ['run_repository_checks', { preset: 'write_access' }]
  ];
  for (const [name, permissions] of denied) {
    await assert.rejects(
      executeGitHubPusherTool({
        name,
        args: {},
        repoFullName: 'owner/repo',
        branch: 'main',
        permissions,
        github
      }),
      { code: 'GITHUB_AGENT_PERMISSION_DENIED' }
    );
  }
});

test('the agent refuses direct pushes to main before making GitHub requests', async () => {
  let githubCalls = 0;
  await assert.rejects(executeGitHubPusherTool({
    name: 'commit_repository_changes',
    args: {},
    repoFullName: 'owner/repo',
    branch: 'Main',
    permissions: { preset: 'write_access' },
    github: async () => { githubCalls++; throw new Error('must not run'); }
  }), {
    code: 'MAIN_BRANCH_PUSH_DENIED',
    message: "permission denied : the app dosen't have the permission to push directly to the main branch for more information contact the developer of the website ."
  });
  assert.equal(githubCalls, 0);
});
