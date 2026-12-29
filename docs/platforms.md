# Platforms: what has been tried

The shipyard is a proof of concept, and this page says plainly where it has been run. Anything not listed as tried has not been tried: do not count on it.

| Platform | The shipyard | The sandbox |
|---|---|---|
| Linux x64 | Tried | Tried |
| macOS | Tried | Tried with one Flutter project and one Node project. Chrome cannot start in it: see the [known limit](sandbox.md#macos-chrome) |
| Docker | Tried on macOS with Docker Desktop, one Node project ([details](docker.md#docker-tried)) | Does not start with Docker's default settings: [leave it off](docker.md) |
| Linux ARM64 | Expected to work, not tried | Not tried |
| Windows | Not supported | Not supported |

## In detail

Tried so far, on Linux: Node and npm, git, and the scratch home and an extra folder with plain commands. On macOS: the shipyard itself (install, `npm start`, the setup checks, registering a project, shaping, build, review and pull request), one Flutter project with the sandbox on, where `flutter pub get` and `flutter test` passed and a change went to a pull request, and one plain Node project with the sandbox on and "Allow local ports" on (setup `npm ci`, check `npm test`), which also went to a pull request. [In Docker on macOS (sandbox off)](docker.md#docker-tried): one Node project through to a reviewed pull request. Not tried: Rust, Go, Python, Android or iOS builds, and Linux ARM64: do not count on them.

The settings the Flutter project needed are in [`sandbox.md`](sandbox.md#worked-example-a-flutter-project-on-macos).

## Prerequisites in full

- [Node.js](https://nodejs.org) 22 or later
- Linux x64 and macOS (tried). Linux ARM64 is expected to work but has not been tried. Windows is not supported.
- A working [Claude Code](https://claude.com/claude-code) login (the worker uses the Claude Agent SDK)
- The [GitHub CLI](https://cli.github.com) (`gh`), logged in, to read issues and open pull requests
- For the sandbox, on Linux: `sudo apt install bubblewrap socat ripgrep`
- For screenshots: a `chromium`, `chromium-browser` or `google-chrome` on the path, or on macOS Google Chrome, Chromium or Microsoft Edge in `/Applications` (or `~/Applications`), or the path set in `SHIPYARD_BROWSER`. On macOS the shipyard finds the browser, but the browser cannot start inside the macOS sandbox for agents' commands, so there are no screenshots on macOS yet (see the [known limit](sandbox.md#macos-chrome)). A browser under the home folder is found but cannot run in the sandbox, which hides the home folder
