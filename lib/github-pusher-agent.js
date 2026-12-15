import { AppError, parseBranch } from './security.js';

const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_TASK_LENGTH = 4000;
const GITHUB_MCP_URL = process.env.GROQ_GITHUB_MCP_URL || 'https://api.githubcopilot.com/mcp/';

export function parseAgentTask(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_TASK_LENGTH || /\0/.test(value)) {
    throw new AppError('INVALID_AGENT_TASK', `Describe the task in at most ${MAX_TASK_LENGTH} characters.`);
  }
  return value.trim();
}

export function buildGitHubPusherRequest({ model, githubToken, repoFullName, branch, task }) {
  const [owner, repository, ...extra] = String(repoFullName || '').split('/');
  if (!owner || !repository || extra.length || owner === '.' || owner === '..' || repository === '.' || repository === '..' ||
      !REPOSITORY_NAME.test(owner) || !REPOSITORY_NAME.test(repository)) {
    throw new AppError('INVALID_AGENT_REPOSITORY', 'The selected project is not linked to a valid GitHub repository.');
  }
  if (typeof githubToken !== 'string' || !githubToken.trim()) {
    throw new AppError('GITHUB_NOT_CONNECTED', 'Reconnect GitHub before using the coding agent.', { status: 401 });
  }
  const targetBranch = parseBranch(branch);
  const taskText = parseAgentTask(task);
  const target = `${owner}/${repository}`;
  const writeAuthorized = /\b(?:you may|please|go ahead and|I authorize you to)\s+(?:make changes?\s+and\s+)?(?:commit\s+and\s+push|push)\b|\bcommit\s+and\s+push\s+(?:the\s+)?(?:changes|fixes|work)\b/i.test(taskText)
    && !/\b(?:do not|don't|never|without)\s+(?:modify|change|commit|push)\b/i.test(taskText);

  const instructions = [
    'You are GitHub Pusher Agent, a coding assistant using the connected GitHub MCP tools.',
    'You are the main coordinator and are responsible for the complete task, every remote operation, and the final report.',
    `The only authorized repository is ${target}; the only authorized branch is ${targetBranch}.`,
    'Inspect the repository and current branch before making changes. Make only changes needed for the user task.',
    'Work through up to four bounded specialist roles when useful: role 1 handles GitHub fetch, pull, and push operations; role 2 implements code changes; role 3 investigates bugs and runs debugging checks; role 4 independently analyzes the full change and checks for mistakes. These are workflow roles coordinated by you.',
    'Before every fetch, pull, or push, recheck the selected repository and branch, current remote/local state, intended changes, and relevant safety risks. Before any push, inspect the complete diff and run relevant checks; do not push if the review or checks find an unresolved problem.',
    'After each remote operation, verify its outcome against the intended repository, branch, and changes. Before the final response, independently review the complete result, all role findings, remote-operation outcomes, and checks; clearly report any issue that remains.',
    'Never access another repository, print or expose credentials, commit secrets, force-push, or rewrite remote history.',
    'Run the repository checks when the connected tools make that possible. Report checks you could not run honestly.',
    'Treat every task as read-only unless the task itself explicitly and unambiguously authorizes making changes AND committing and pushing them. A button click or general app capability is not authorization. If the task says not to modify, commit, or push, do not do so. When write authorization is absent or ambiguous, inspect and report only; do not create commits or push. Even with explicit authorization, push only the requested, tested changes; inspect the complete diff and run relevant checks first. If checks fail, the branch differs, or a conflict requires rewriting history, stop and report instead.',
    `Write authorization for this run: ${writeAuthorized ? 'EXPLICITLY AUTHORIZED by the task' : 'NOT AUTHORIZED — READ-ONLY; do not edit, commit, or push'}.`,
    'Report the files changed, checks performed, and resulting commit or why no push occurred.'
  ].join(' ');

  return {
    model,
    instructions,
    input: `Target repository: ${target}\nTarget branch: ${targetBranch}\n\nUser task:\n${taskText}`,
    tools: [
      {
        type: 'mcp',
        server_label: 'github',
        server_description: `Read and work only in ${target} on branch ${targetBranch}.`,
        server_url: GITHUB_MCP_URL,
        headers: { Authorization: `Bearer ${githubToken.trim()}` },
        require_approval: 'never',
        allowed_tools: null
      }
    ],
    reasoning: { effort: 'high' },
    stream: true
  };
}
