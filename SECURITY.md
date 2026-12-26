# Security Policy

GitHub Pusher Studio handles GitHub OAuth credentials and user project
archives, so security reports are taken seriously. This is a small,
solo-maintained open-source project — the process below is deliberately
simple and realistic about response times.

## Supported versions

| Version | Supported |
|---|---|
| 3.1.x (latest) | ✅ Security fixes |
| Older versions | ❌ Please update first |

Only the latest release on the `master` branch receives security fixes.
If you self-host, deploy from current `master` before reporting an issue
that may already be fixed.

## Reporting a vulnerability

**Please do not open a public issue, pull request, or discussion for a
security vulnerability**, and do not include exploit details, tokens, or
other people's data in any public place.

Instead, report privately:

1. Use GitHub's private vulnerability reporting for this repository
   (**Security → Report a vulnerability**, or
   <https://github.com/Abhijit251109/GitHub_Pusher-WebApplication/security/advisories/new>)
   if it is available.
2. If that option is not available, contact the maintainer privately
   through their GitHub profile and ask for a private channel before
   sharing details.

A useful report includes:

- What the issue is and which part of the app it affects
  (web/PWA, backend, desktop, or Android build)
- Steps to reproduce, ideally against your own account/repository
- The impact you believe it has (for example, access to another user's
  projects or tokens)
- Any suggested fix, if you have one

### What to expect

This project is maintained by one student in their spare time, so there
is **no guaranteed response time or fix SLA**. Reports will be read and
acknowledged as soon as reasonably possible, investigated in good faith,
and fixed in a public commit once understood — with credit to the
reporter if they want it. Please allow reasonable time for a fix before
disclosing publicly, and understand that school commitments can delay
responses.

There is no bug-bounty program and no payment for reports.

## Scope

In scope:

- Authentication and session handling (GitHub OAuth flow, session tokens)
- Authorization flaws (accessing another user's projects, snapshots, or
  repositories)
- Exposure of GitHub tokens, Supabase keys, or other server secrets
- Archive/upload handling that escapes its limits or the project sandbox
- Coding-agent permission bypasses (acting beyond the per-run permissions
  the user granted)
- Git operations that escape the selected repository/branch or run
  attacker-controlled config/hooks

Out of scope:

- Vulnerabilities in GitHub, Supabase, Render, or other third-party
  services themselves — report those to the respective provider
- Issues that require a compromised GitHub account, a leaked secret the
  user committed themselves, or physical access to the user's device
- Self-hosted deployments running outdated code or with secrets committed
  to a repository
- Denial of service against a free-tier deployment simply by exhausting
  its quotas, and rate-limit findings with no security impact
- Social engineering, spam, and missing security headers with no
  demonstrated impact

## How the app protects data

### Sensitive values

Never commit these; they belong only in the backend environment:

- `GITHUB_CLIENT_SECRET`
- `SUPABASE_SECRET_KEY` / `SUPABASE_SERVICE_ROLE_KEY`
- `SESSION_SECRET`
- `TOKEN_ENCRYPTION_KEY`
- `GROQ_API_KEY` (optional coding agent)

The backend may load a local `.env` file during development. That file is
ignored by Git and must never be committed. The GitHub Pages frontend
must only ever use publishable/public keys — never a Supabase secret key.

### Authentication

GitHub OAuth uses a server-generated `state` value and PKCE S256, and
the OAuth attempt is bound to the initiating browser with a short-lived
HttpOnly cookie. The OAuth code is exchanged on the backend. For GitHub
Pages, the callback returns a short-lived one-time login code to the
static frontend, which exchanges it for an application session token.
Only an HMAC hash of the session token is stored in Postgres.

### GitHub scopes

By default the app requests the `public_repo` scope. It requests the
broader `repo` scope only after the user explicitly chooses to enable
private-repository access in the app. OAuth scope selection is enforced
by the server and is not configured through Render or `.env`.

Private repositories are hidden and blocked server-side until the user
requests private access and completes GitHub authorization with the
`repo` scope. The app does not request `delete_repo`. A token previously
authorized with broader repository access may retain that grant until the
user revokes the app under GitHub **Settings → Applications →
Authorized OAuth Apps** and authorizes again.

### Token and storage protection

- GitHub access and refresh tokens are encrypted with AES-256-GCM before
  database storage. The encryption key is never exposed to the browser.
- Project working trees and snapshots are stored in a private Supabase
  Storage bucket, accessed server-side with the secret/service-role key.
  The browser receives no Storage secret.
- Every project lookup is checked against the authenticated numeric
  GitHub user ID. An optional allowlist can prevent any account other
  than the configured GitHub IDs from signing in.

### Upload and archive safety

Uploads are bounded by configurable limits (defaults in `.env.example`:
20,000 files, 100 MB per file, 200 MB total, 200 MB per archive;
deployments may set lower values, and the server default for total
upload differs — see `docs/DEPLOYMENT.md`). Project archives also
enforce maximum entry count, expanded size, decompression ratio, and
directory depth. Symbolic links, hardlinks, device nodes, sockets, and
FIFOs are rejected.

Uploaded `.git` metadata is retained for history, but repository-local
config and hooks are sanitized before Git commands run. Git
global/system config is disabled for application Git operations, hooks
are disabled, and terminal prompts are off.

### Coding agent permissions

The coding agent receives an explicit per-run permission object from the
authenticated user interface. The backend builds its tool list from
those settings and rechecks each operation server-side. File creation,
editing, deletion, branch creation, GitHub Actions workflow dispatch,
and commit/push are independently gated. The commit/push tool is
unavailable unless both commit and push permissions are enabled and at
least one file-authoring permission is enabled. Assisted proposals are
validated against the selected branch tree and do not write to GitHub.
The agent remains scoped to the authenticated user's selected repository
and branch; force-push and history rewriting are not exposed.

### Abuse limits

The API uses Helmet security headers and per-area rate limits
(auth, push, fetch, editor, upload, agent), with over-limit requests
rejected with HTTP 429. Only the configured frontend and public-base
origins may call the API with credentials.

## Backups

Free-tier Supabase does not include automatic database backups. Keep
independent exports of important projects and consider reducing snapshot
retention for storage efficiency.

## Related docs

- [Architecture](docs/ARCHITECTURE.md)
- [Deployment](docs/DEPLOYMENT.md)
- [User guide](docs/USER_GUIDE.md)
