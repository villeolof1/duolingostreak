# Duolingo Streak Checker v2

A polished local web app for checking whether a Duolingo streak appears to have been extended today.

## Run on Windows

1. Install Node.js 18 or newer if you do not already have it.
2. Unzip this folder.
3. Double-click `start.bat`.
4. Open `http://127.0.0.1:8787`.

## Run from terminal

```bash
node server.js
```

Then open:

```text
http://127.0.0.1:8787
```

## Why a local server is needed

Opening a plain HTML file with `file://` cannot fetch Duolingo directly because browsers enforce CORS. The local server avoids that by letting the browser talk to `127.0.0.1`, while Node makes the read-only Duolingo request.

## What changed in v2

- Fixed the harmless `/favicon.ico` 404.
- Tries username casing variants.
- Tries Duolingo's slim `2017-06-30` endpoint.
- Tries a legacy profile endpoint.
- Probes the public profile page for embedded user data or user id.
- Shows diagnostic attempts in the UI.
- Adds a manual JSON paste option for cases where a profile exists but public unauthenticated lookup returns no user.

## Privacy

This app asks only for a username. It does not ask for a password or store any login token. If you use the manual JSON paste option, the JSON stays in your browser tab.

## Caveat

Duolingo does not provide a stable official public API for this. These read-only endpoints are unofficial and can change or be blocked at any time.
