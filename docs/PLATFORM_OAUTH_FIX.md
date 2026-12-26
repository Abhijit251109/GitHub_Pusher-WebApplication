# Cross-platform GitHub OAuth fix

## Scope

> [!NOTE]
> This is a source-level description of the native OAuth handoff. End users only need **Connect GitHub** — see the [User Guide](USER_GUIDE.md#connect-github).

This patch keeps the ordinary browser flow unchanged and adds a native callback flow for Android and Electron desktop builds (Windows, macOS, Linux). It contains source changes only; it does not build an APK, MSI, DMG, or AppImage.

## Flow by platform

| Platform | How the callback returns to the app |
| --- | --- |
| Web / GitHub Pages | Existing callback validates OAuth state, PKCE, and the browser-binding cookie |
| Android | Capacitor project registers `com.githubprojectpusher.app://auth/callback` and forwards the one-time login code into the hosted login page |
| Windows | Electron registers the custom URI protocol at startup, opens OAuth in the system browser, receives the callback, resumes at `login.html` with the one-time code |
| macOS | DMG declares the custom URI scheme in the app bundle; the early `open-url` listener receives callbacks |
| Linux | AppImage desktop entry declares `x-scheme-handler/com.githubprojectpusher.app`; the desktop environment must integrate the AppImage/desktop entry for URI routing to work |

For native clients, the backend still creates a server-side OAuth attempt with a random `state` and PKCE verifier. The callback only skips the browser-cookie comparison when the stored return target is the fixed app URI with a valid nonce; normal web attempts still require the cookie. The native callback code is one-time and short-lived.

## Render and GitHub OAuth settings

No new Render environment variables are required. Keep the GitHub OAuth App's authorization callback set to the backend HTTPS route, for example:

`https://YOUR-RENDER-SERVICE.onrender.com/auth/github/callback`

Do not configure the custom `com.githubprojectpusher.app://` URI as the GitHub OAuth callback. It is only the final handoff from the backend to an installed native app.

## Source checks performed

- Node.js syntax checks for the backend, login scripts, Electron launcher and Android build scripts.
- JSON, YAML and Android manifest XML parsing.
- Static checks that native client detection, nonce validation, desktop system-browser interception, and desktop protocol declarations are present.

These checks do not replace actual install-and-login testing on Windows, macOS, Linux, or Android. The native builds were intentionally not generated as part of this source patch.

## Related docs

- [Architecture](ARCHITECTURE.md) · [Deployment](DEPLOYMENT.md) · [All docs](README.md)
