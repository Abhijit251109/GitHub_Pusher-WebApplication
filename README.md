<div align="center">

<img src="public/icons/icon-512.png" width="120" alt="GitHub Pusher Studio icon" />

# 🚀 GitHub Pusher Studio

### Browse. Edit. Fetch. Push. — your GitHub projects, from anywhere.

An installable project workspace for browsing and editing files, fetching GitHub
changes, and pushing projects with optional custom commit messages.

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-3.1.0-brightgreen.svg)](application/RELEASE_NOTES.md)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%7C%20Web-purple.svg)](#-downloads)
[![PWA](https://img.shields.io/badge/PWA-installable-orange.svg)](#-downloads)
[![Node](https://img.shields.io/badge/Node-%3E%3D%20see%20.nvmrc-339933.svg?logo=node.js&logoColor=white)](.nvmrc)
[![Supabase](https://img.shields.io/badge/backend-Supabase-3ECF8E.svg?logo=supabase&logoColor=white)](supabase/schema.sql)

**[🌐 Live site](https://abhijit251109.github.io/GitHub_Pusher-WebApplication/)** ·
**[📸 Screenshots](#-screenshots)** ·
**[⬇️ Downloads](#-downloads)** ·
**[📖 User guide](docs/USER_GUIDE.md)** ·
**[🏗️ Architecture](docs/ARCHITECTURE.md)** ·
**[🚀 Deployment](docs/DEPLOYMENT.md)**

</div>

---

## ✨ Features

| | Feature | What it does |
|---|---|---|
| 📂 | **Project workspace** | Add a project folder or files, browse folders, open and edit text files with a line-number gutter (UTF-8, up to 2 MiB) |
| 🔄 | **Fetch & sync** | Fetch GitHub updates without losing saved edits; periodic sync checks all active branches |
| ⬆️ | **Push with control** | Review repository + branch, optional custom commit message, identical content creates no new commit |
| 🌿 | **Branch catalog** | Clone one branch or **all branches**; switch branches after a safety snapshot |
| 🛡️ | **Conflict checks** | Local edits are preserved and remote updates are reported as conflicts — never silently overwritten |
| 📸 | **Safety snapshots** | A snapshot of each branch is saved before remote changes are applied |
| 🔐 | **GitHub sign-in** | Public repositories by default; private repos only after explicitly granting the extra `repo` authorization |
| 🤖 | **Optional coding agent** | Per-run permission presets — Read Only, Assisted, Write Access, Full Access — plus individual capability switches |
| 🎨 | **Themes** | Responsive dashboard with dark / light / system themes |
| 📱 | **Installable everywhere** | PWA plus native Windows, macOS, Linux and Android builds |

> 💡 **Saving ≠ pushing.** The editor saves to your account's app workspace — it does
> not modify the original folder on your device, and saving never commits to GitHub.

---

## 📸 Screenshots

<div align="center">

<img src="docs/screenshots/landing.jpg" width="900" alt="GitHub Pusher Studio landing page" />

<br />
<sub><b>Landing</b> — GitHub Pusher Studio home</sub>

</div>

<details>
<summary><b>📸 View all screenshots</b></summary>

<br />

<div align="center">

<img src="docs/screenshots/explorer.jpg" width="400" alt="File explorer" />
<img src="docs/screenshots/editor.jpg" width="400" alt="Code editor" />

<sub><b>Explorer</b> — browse project folders and files · <b>Editor</b> — edit text files with a line-number gutter</sub>

<br /><br />

<img src="docs/screenshots/workspace.jpg" width="400" alt="Workspace" />
<img src="docs/screenshots/projects.jpg" width="400" alt="My GitHub Projects" />

<sub><b>Workspace</b> — your project workspace at a glance · <b>Projects</b> — your GitHub repositories in the side panel</sub>

<br /><br />

<img src="docs/screenshots/add-project.jpg" width="400" alt="Add a project" />
<img src="docs/screenshots/oauth.jpg" width="400" alt="GitHub OAuth sign-in" />

<sub><b>Add project</b> — add a folder or files to get started · <b>GitHub sign-in</b> — OAuth, public repos by default</sub>

<br /><br />

<img src="docs/screenshots/permissions.jpg" width="400" alt="Agent permissions" />
<img src="docs/screenshots/push.jpg" width="400" alt="Push selected" />

<sub><b>Permissions</b> — per-run coding-agent permission presets · <b>Push</b> — review repository, branch and commit message</sub>

<br /><br />

<img src="docs/screenshots/push-pr.jpg" width="400" alt="Push / pull request" />
<img src="docs/screenshots/run-agent.jpg" width="400" alt="Run coding agent" />

<sub><b>Push &amp; PR</b> — push to a branch or open a pull request · <b>Coding agent</b> — optional agent, run with your chosen permissions</sub>

<br /><br />

<img src="docs/screenshots/success.jpg" width="400" alt="Push success" />

<sub><b>Success</b> — pushed, with confirmation</sub>

</div>

</details>

---

## ⬇️ Downloads

All four builds live in [`application/`](application/) (large desktop builds via Git LFS):

| Platform | Build | Size | Get it |
|---|---|---|---|
| 🪟 Windows | `github_pusher.msi` | 121.3 MB | [Download](https://github.com/Abhijit251109/GitHub_Pusher-WebApplication/raw/master/application/windows/github_pusher.msi) |
| 🍎 macOS (Apple Silicon) | `GitHub Pusher Studio-3.1.0-arm64.dmg` | 122.6 MB | [Download](https://github.com/Abhijit251109/GitHub_Pusher-WebApplication/raw/master/application/macos/GitHub%20Pusher%20Studio-3.1.0-arm64.dmg) |
| 🐧 Linux | `GitHub Pusher Studio-3.1.0.AppImage` | 121.0 MB | [Download](https://github.com/Abhijit251109/GitHub_Pusher-WebApplication/raw/master/application/linux/GitHub%20Pusher%20Studio-3.1.0.AppImage) |
| 🤖 Android | `github_pusher-android.apk` | 4.0 MB | [Download](https://github.com/Abhijit251109/GitHub_Pusher-WebApplication/raw/master/application/android/github_pusher-android.apk) |
| 🌐 Web / PWA | Installable from the browser | — | [Open the live site](https://abhijit251109.github.io/GitHub_Pusher-WebApplication/) |

See [release notes](application/RELEASE_NOTES.md) for what's in the current build.

---

## 🧭 How it works

1. **Add** a project folder or files and select the project.
2. **Open Selected** to browse folders and open an existing text file.
3. **Edit**, then **Save file** (`Ctrl/⌘ + S`).
4. **Fetch Changes** to check GitHub updates — saved edits are preserved, conflicts reported.
5. **Push Selected**, review repository and branch, optionally enter a commit message.
   Blank input uses `Sync from GitHub Pusher Studio [timestamp]` (or the configured `APP_NAME`).

<details>
<summary><b>🔍 Sync, conflicts &amp; the coding agent — the fine print</b></summary>

Periodic sync checks all active GitHub branches: new branches are imported into the
project branch catalog without changing the active branch, and updated branches are
pulled only when their saved workspace has no local edits. A snapshot of each branch
is saved before remote changes are applied. If local edits are present, they are
preserved and the remote update is reported as a conflict.

An optional GitHub Pusher coding agent is available when configured. Its per-run
permission manager offers Read Only, Assisted, Write Access, and Full Access presets
plus individual capability switches for listing and reading files,
editing/creating/deleting files, running GitHub Actions checks, creating branches,
committing, and pushing. Assisted mode returns validated change proposals without
modifying GitHub. File commits are performed only when the relevant file permissions
and both commit and push permissions are enabled. Permission preferences are saved
in the current browser.

Binary files, symbolic links, Git internals and excluded generated folders cannot be
edited. A stale file version is rejected rather than overwriting newer edits from
another tab or device. Unsaved drafts are protected when changing projects or
leaving the page.

</details>

<details>
<summary><b>🌿 Branches &amp; private repositories</b></summary>

The **My GitHub Projects** side panel lists public repositories by default. Select a
repository that is not in the app to open **Select Branch**. Clone its default
branch or another active branch, or choose **Clone all branches** to import and store
every active branch so the editor can switch between them. For projects already in
the app, the editor can switch to any existing repository branch after saving a
safety snapshot. **Push Selected** defaults to the repository's default branch and
also offers existing branches or a new branch.

Private repositories are only listed and cloned after explicitly requesting the
additional GitHub `repo` authorization. The database migration in
`supabase/schema.sql` adds the per-account consent flag and per-branch archive
catalog; apply the updated schema before deploying. If an account previously granted
this app broader repository access, revoke the app in
[GitHub authorized applications](https://github.com/settings/applications) before
signing in again with public-only access.

</details>

---

## 🛠️ Tech stack

| Layer | Tech |
|---|---|
| Backend | Node.js · Express 5 · Helmet · express-rate-limit |
| Data & storage | Supabase (Postgres + private Storage) |
| Auth | GitHub OAuth |
| Frontend | Vanilla JS PWA — responsive, dark/light/system themes |
| Desktop | Electron + electron-builder (Windows MSI · macOS DMG · Linux AppImage) |
| Android | Capacitor |

---

## ▶️ Quick start (run locally)

Use the Node version in [`.nvmrc`](.nvmrc) and Git on PATH. Copy `.env.example` to
`.env` and configure your GitHub OAuth app, session/encryption secrets and Supabase
connection. See [deployment setup](docs/DEPLOYMENT.md) and
[security settings](SECURITY.md).

```sh
npm ci
npm start
```

> ⚠️ Production requires persistent Supabase database and private Storage, using the
> [schema](supabase/schema.sql). **Never put the server's secret key in the public frontend.**

### ✅ Validation

```sh
npm run test:syntax
npm test
node scripts/verify-project.mjs
git diff --check
```

Tests cover real Git push/pull behavior with local remotes, authenticated HTTP routes
against mocked persistence, file editing and ownership, stale versions, binary/large
files, upload failure recovery, and exact custom commit messages.

The [user guide](docs/USER_GUIDE.md) describes snapshots and conflict handling. Native
desktop/Android packaging and the PWA use the GitHub Pusher Studio name; existing app
IDs, OAuth callback schemes, repository URLs and installer filenames are preserved
for compatibility.

For startup, editor caching and background-sync optimizations, see
[PERFORMANCE_FIXES.md](PERFORMANCE_FIXES.md). These improve responses while Render is
awake; they cannot prevent Free-plan cold starts.

---

## 📄 License

Licensed under the [Apache License, Version 2.0](LICENSE). You may use, modify, and
distribute the project in accordance with its terms.

## © Copyright and contributors

The original project is copyright © 2026 Abhijit Singh. Code contributions are
acknowledged in [CONTRIBUTORS.md](CONTRIBUTORS.md). Each contributor retains copyright
in their own contributions; contributions are made available under the project's
Apache-2.0 terms as described in [LICENSE](LICENSE).

<div align="center">

**Made with ☕ by [Abhijit Singh](https://github.com/Abhijit251109)** · ⭐ Star the repo if it helps you push faster!

</div>
