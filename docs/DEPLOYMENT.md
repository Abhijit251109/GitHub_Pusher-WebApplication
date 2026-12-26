# Free deployment: GitHub Pages + Render + Supabase

> [!IMPORTANT]
> Never commit secrets. The Supabase service-role/secret key, GitHub client secret, `SESSION_SECRET`, and `TOKEN_ENCRYPTION_KEY` belong only in Render's environment settings.

## Contents

1. [Create Supabase storage](#1-create-supabase-storage)
2. [Create the Render service](#2-create-the-render-service)
3. [Configure GitHub OAuth](#3-configure-github-oauth)
4. [Lock the app to your own GitHub account](#4-lock-the-app-to-your-own-github-account)
5. [Coding agent (optional)](#5-configure-the-github-pusher-coding-agent-optional)
6. [GitHub Pages deployment](#6-github-pages-deployment)
7. [What is persistent now?](#7-what-is-persistent-now)
8. [Free-tier storage guardrails](#8-free-tier-storage-guardrails)
9. [Security model](#9-security-model)

This project intentionally does **not** use the Render filesystem for persistent application data. Render's free web services have ephemeral filesystems: anything written there is lost on restart, spin-down, or redeploy. Instead, the app keeps metadata in Supabase Postgres and project/snapshot archives in a private Supabase Storage bucket. Render runs only the Node/Express API. GitHub Pages serves the static `public/` frontend.

Render currently offers free Node web services, but their filesystem is ephemeral. Supabase's Free plan currently includes 500 MB of database capacity and 1 GB of file storage; free projects may pause after inactivity. Treat the service as a hobby/personal deployment and keep an export/backup of important projects. See the linked official docs in the root README for the current quotas and limitations.

## 1. Create Supabase storage

1. Create a Supabase project on the Free plan.
2. Open **SQL Editor**.
3. Paste and run `supabase/schema.sql`.
4. In **Project Settings → API**, copy the project URL and the server-only **service role** key.
5. Keep the service-role key secret. Never put it in `public/`, GitHub Pages, or a client bundle.
6. The SQL creates a private bucket named `gpp-private` with a 200 MB object limit, matching the server's `MAX_ARCHIVE_MB=200` default. On Supabase Free, lower both limits as described in [§8](#8-free-tier-storage-guardrails) so archives stay under the Free plan's per-file upload ceiling.

## 2. Create the Render service

1. Push this repository to GitHub.
2. In Render, choose **New → Web Service** and connect the repository.
3. Render can use `render.yaml`, or you can enter the equivalent settings manually.
4. Choose the **Free** plan.
5. Set the secrets/environment values from `.env.example` and `render.yaml`.
6. Set `PUBLIC_BASE_URL` to the final Render URL, such as `https://YOUR-RENDER-SERVICE.onrender.com`.
7. Set `GITHUB_CALLBACK_URL` to `https://YOUR-RENDER-SERVICE.onrender.com/auth/github/callback`.
8. Set `FRONTEND_URL` to your GitHub Pages URL, such as `https://YOUR-USERNAME.github.io/YOUR-REPOSITORY`.

### Required secrets

Generate these locally, then paste them into Render's environment settings:

```bash
node -e "const c=require('crypto'); console.log(c.randomBytes(32).toString('hex'))"
node -e "const c=require('crypto'); console.log(c.randomBytes(32).toString('base64url'))"
```

Use the first output for `TOKEN_ENCRYPTION_KEY` and the second for `SESSION_SECRET` (or use another 32+ character random secret). Never commit either value.

## 3. Configure GitHub OAuth

Create or edit your GitHub OAuth App and set:

- **Homepage URL:** your GitHub Pages URL
- **Authorization callback URL:** your Render callback URL

The app requests `public_repo` by default. It requests the broader `repo` scope only after a user explicitly enables private-repository access. These scopes are selected by the app; do not set a `GITHUB_OAUTH_SCOPE` environment variable. If users previously authorized the app with broader access, they must revoke it under GitHub **Settings → Applications → Authorized OAuth Apps** and sign in again for GitHub's grant to change.

`GET /api/health` also checks, without any network call, that git on the server can be handed a GitHub token (`"git": "ready"`). If it reports `error`, every push would fail, so the health check returns 503.

GitHub's current OAuth documentation recommends the `state` parameter and PKCE (`S256`) for the web application flow. The backend implements both, and it exchanges the OAuth code server-side so the GitHub client secret never reaches the GitHub Pages frontend.

## 4. Lock the app to your own GitHub account

For a personal deployment, leave these settings enabled:

```env
REQUIRE_GITHUB_ALLOWLIST=true
ALLOWED_GITHUB_USER_IDS=YOUR_NUMERIC_GITHUB_USER_ID
```

Use the numeric GitHub user ID, not the username. The server denies every other GitHub account before issuing an application session.

## 5. Configure the GitHub Pusher coding agent (optional)

The Coding Agent action is available only to the configured app owner and only for a project linked to a GitHub repository. It uses the selected project's repository and branch, with GitHub access from the signed-in user's existing OAuth connection. The user must explicitly confirm before each run. Its changes are made to the GitHub remote; use **Fetch Changes** afterward to sync them into the project workspace.

1. Create a Groq API key and add it as `GROQ_API_KEY` in the server environment. The repository template uses `YOUR_GROQ_API_KEY` as a placeholder; replace it with the key before enabling the agent. Keep the key server-side and out of source control, frontend code, and logs.
2. Confirm `ALLOWED_GITHUB_USER_IDS` contains your numeric GitHub user ID. The app limits this shared agent feature to the allowlisted owner.
3. Optionally adjust `GROQ_AGENT_MODEL`, `GROQ_AGENT_TIMEOUT_MS`, and `RATE_LIMIT_AGENT_PER_15_MIN`. The default model is `openai/gpt-oss-120b`.

The agent uses Groq Chat Completions with local function tools. The signed-in user's GitHub OAuth token stays on the backend and is used by the app to read the selected repository and commit authorized changes through GitHub's REST API. The coordinator follows four specialist workflow roles for GitHub synchronization, implementation, debugging/checks, and independent review. These are roles in one agent workflow; Groq does not expose the previous OpenAI subagent-count control. No Supabase schema change is needed for this feature.

## 6. GitHub Pages deployment

The included `.github/workflows/pages.yml` publishes `public/` as a static Pages site. This does **not** run `server.js`, and it does not require Node on the Pages host.

In GitHub:

1. Open **Settings → Pages**.
2. Set **Source** to **GitHub Actions**.
3. Push to `master` or `main`.
4. The workflow publishes the frontend.

The frontend is built with relative asset URLs, so the app continues to work whether the Pages site is served at the repository root (`USERNAME.github.io`) or under a repository path (`USERNAME.github.io/REPOSITORY`).

The first time a GitHub Pages user opens the site, the login page asks for the Render API URL unless `public/config.js` has already been set to it. You can set:

```js
window.GPP_CONFIG = { API_BASE: 'https://YOUR-RENDER-SERVICE.onrender.com' };
```

The frontend never receives the GitHub OAuth client secret or the Supabase service-role key. The distributable ZIP also excludes `.env`; configure backend secrets in Render instead.

## 7. What is persistent now?

- User records and encrypted GitHub tokens: Supabase Postgres.
- Sessions, OAuth state, one-time login codes, and SSE tickets: Supabase Postgres.
- Project metadata: Supabase Postgres.
- Uploaded project working trees, including `.git` history: private Supabase Storage archive per project.
- Before/after snapshots: private Supabase Storage archives plus snapshot metadata in Postgres.
- Server temporary files: `/tmp`; these are disposable and are recreated as needed.

A Render restart, spin-down, or redeploy therefore does not delete the project's cloud copy. The free Render service may still sleep when idle, and Supabase Free projects may pause after inactivity, but the stored data remains in the remote datastore rather than the Render filesystem.

## 8. Free-tier storage guardrails

The application defaults to:

- `MAX_TOTAL_UPLOAD_MB=500` (server default; `.env.example` ships `200`)
- `MAX_ARCHIVE_MB=200` (the same as the `gpp-private` bucket's `file_size_limit` in `supabase/schema.sql`; keep the two equal)
- `MAX_SNAPSHOTS_PER_PROJECT=10`

On Supabase Free, which has a lower per-file upload ceiling, set `MAX_TOTAL_UPLOAD_MB=40` and `MAX_ARCHIVE_MB=45` so ordinary archives stay under it and storage use stays small. Supabase Free currently includes 1 GB of file storage and 500 MB of database size, so this is best suited to personal projects rather than a large multi-user platform.

## 9. Security model

- OAuth `state` and PKCE S256 protect the sign-in flow.
- GitHub tokens are encrypted with AES-256-GCM before they enter the database.
- The browser gets only an application session token; it never receives the GitHub token or service-role key.
- Session tokens are stored only as HMAC hashes in the database and expire automatically.
- Cross-origin GitHub Pages access uses a short-lived login code and a short-lived SSE ticket.
- CORS is restricted to the configured frontend and backend origins.
- Same-site browser requests still require the expected origin when cookie authentication is used.
- A personal GitHub allowlist can block all other GitHub accounts.
- Projects and snapshots are authorized by the authenticated numeric GitHub user ID.
- Storage is private; no project archive is made public.

For stronger recovery guarantees than the Free plans provide, periodically export important data. Supabase Free does not include automatic backups for the database.

## Related docs

- [Architecture](ARCHITECTURE.md) · [User Guide](USER_GUIDE.md) · [Cross-platform OAuth](PLATFORM_OAUTH_FIX.md) · [All docs](README.md)
