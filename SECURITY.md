# Security

This note says what the shipyard protects, what it does not, and how to report a problem. It describes the code as it is today. Where something could not be confirmed, it says so.

## 1. Status

The shipyard is a proof of concept for one owner on one machine. It is not hardened for several users or for an untrusted network.

## 2. Reporting a problem

Use GitHub's private vulnerability reporting on this repository: open the **Security** tab and choose **Report a vulnerability**. Please do not open a public issue for a security problem.

There is no email address for reports, and no response time is promised.

## 3. What the shipyard trusts

- The owner: whoever holds the owner token.
- The machine it runs on, and the operating-system user that starts it.
- The `gh` and Claude logins of that user. The shipyard uses them as they are, with all the access they have.
- The yard folder (by default `~/.shipyard/yard`), including `<yard>/.state/`, where the tokens and secrets are kept.

## 4. The two tokens

- **Owner token.** Accepted only on `/api`, the web app's API, which can do everything the owner can: decide every tier, change settings, set secrets. It is never accepted on `/mcp`.
- **Agent tokens.** Accepted only on `/mcp`, never on `/api`. Each agent token gives the memory tools, plus the management tools when its `manage` flag is on, for the projects it lists (or all of them). On first start there is one agent token with management tools and all projects.
- **Where they are kept.** Both are in `<yard>/.state/tokens.json`, created with file mode 0600 (readable by its owner only). There is no screen or API for agent tokens; they are edited in that file.
- **The owner link.** At start the shipyard prints a link to the web app that carries the owner token (`/?token=...`), and the commands to add each agent token to Claude Code. Treat that output as a secret.
- **Plain HTTP.** The server speaks plain HTTP. Anyone who can read the link or the traffic can act as the owner. By default it listens on `127.0.0.1` only. `SHIPYARD_HOST` changes that, and the start message then warns that the server is reachable from the network over plain HTTP. The Docker image listens on every address inside its container; the provided `compose.yaml` publishes the port on `127.0.0.1` only. Keep it on the local address, or put it behind HTTPS.

## 5. What the sandbox does

When a project's sandbox is on, these commands run inside it: the shell commands of the building agent (build and revise jobs), and the project's setup and check commands (build, revise, merge and adopt jobs). Inside it:

- **Writing** is allowed only in the job's working copy, in `/tmp` and in the extra writable folders the owner lists (see below). The working copy's `.git` cannot be written, whatever is listed.
- **The home folder** cannot be read, except the working copy and the Node installation when they sit under it, and the extra folders the owner lists (see below).
- **`HOME` is a scratch folder.** Each job gets an empty folder, `/tmp/shipyard-home/<job id>`, as the `HOME` of its sandboxed commands, with `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME` and npm's cache under it, and `GIT_CONFIG_GLOBAL=/dev/null`. The commands of one job share it; it is removed when the job ends and never shared between jobs. Nothing from the real home is copied there: no git identity, no credentials, no tool settings. The agent's Claude Code process keeps the real `HOME` for its own login; the shipyard puts the scratch home's variables in front of each command the agent runs. A command could set `HOME` back by itself, but the real home stays unreadable either way.
- **Extra readable folders.** The owner, and only the owner in the web app, may list folders the commands may also read (`sandbox.readPaths`), for toolchains installed under the home folder. They are read-only. Everything in them becomes readable to commands that run code agents wrote, and can be sent to any allowed host, so list only folders that hold no keys, tokens or private files. Refused: the home folder itself and any folder above it, the yard (with its `.state` folder, tokens and secrets), and any folder that is, contains or sits inside `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.claude`, `~/.claude.json`, `~/.docker`, `~/.kube`, `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.local/share/keyrings`, `~/Library/Keychains`, or the browser profiles of Chrome, Chromium, Brave, Firefox and Safari (`~/.config/google-chrome`, `~/.config/chromium`, `~/.config/BraveSoftware`, `~/.mozilla`, `~/snap/chromium`, `~/snap/firefox`, and their places under `~/Library/Application Support` and `~/Library/Safari`). Links are followed and case is ignored. Other places can still hold secrets; the list is not complete.
- **Extra writable folders.** The owner, and only the owner in the web app, may list folders the commands may also write (`sandbox.writePaths`), for toolchains that write inside their own folder, such as Flutter's SDK (the SDK folder itself, as `<sdk>/bin/cache` alone is not enough). They are also readable. This is a real risk: the commands of any job of the project, running code agents wrote, can change everything in these folders; the change stays after the job, and other programs on the machine that use the folder see it. A toolchain changed inside the sandbox may later run outside it, on the host, with your full rights. List the narrowest folder that works. Refused, with the reason, on save and again when a job starts (a refused entry is then dropped): everything refused for the readable folders; `/` and the system folders `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/var`, `/private`, `/System`, `/Library`, `/boot`, `/proc`, `/sys` and everything below them except below `/usr/local`, and `/dev` itself; any folder that is, contains or sits inside the yard (with `.state/worktrees`), the checkouts folder or a project's checkout, the shipyard's own folder (the kit it runs from) or the Node installation it runs on; and a folder that does not exist. With local sockets on, nested namespaces can get round the `.git` write deny.
- **The network** reaches only the allowed hosts: the shipyard's list plus the project's. Any other host is refused, never asked about.
- **Environment variables** are removed when their name looks like a secret (it contains `TOKEN`, `SECRET`, `PASSW`, `CREDENTIAL`, `AUTH`, `COOKIE`, an API, private or access key), when it starts with `SHIPYARD_`, `GH_` or `GITHUB_`, or when it points at a host socket (`DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`, `DOCKER_HOST`).
- **If the sandbox cannot start** (on Linux, bubblewrap or socat is missing; any platform other than Linux or macOS), the job fails. Nothing falls back to running on the host.

## 6. What the sandbox does not do

- **It is optional, and off for a new project.** Only the owner can turn it on. With it off, agents get no shell, but the project's setup and check commands run on the host, with the user's rights, on code an agent wrote and nobody has reviewed yet.
- **Which jobs use it.** Only build and revise agents get a shell, and only with the sandbox on. Setup and check commands run in build, revise, merge and adopt. Every other job (intake, shape, review, learn, relearn, chat) gets no shell at all: its agent has read tools only.
- **It limits commands, not the shipyard's own tools.** File writes and deletions by a building agent are checked by the shipyard, not by the sandbox. The shape agent's `fetch_url` tool makes its requests from the shipyard's own process, limited to the allowed hosts. An agent connected to `/mcp` can use everything its agent token allows, whatever sandbox its own shell has.
- **The owner token can be read by an agent on the same machine.** Any agent or process running as the same operating-system user can read `<yard>/.state/tokens.json` and act as the owner, unless something else stops it. A sandboxed command cannot read it only when the yard is under the home folder, as the default `~/.shipyard/yard` is. With the sandbox off, with a yard outside the home folder, or for any agent the shipyard does not start, the token can be read. This is the main known gap in the rule that only the owner decides tier 3.
- **Local sockets weaken it.** When a project lets commands create local sockets, the sandbox also allows nested user namespaces. The SDK's documentation warns that a hostile command can then get past the read and write limits, including the `.git` limit, the hidden home folder and the refusals of extra readable folders.
- **The macOS certificate service weakens it.** When a project turns on "Allow the macOS certificate service" (`sandbox.macosCertificateService`, owner only, off by default), the sandbox on macOS lets commands reach the system's certificate service (`com.apple.trustd.agent`, the runtime's `enableWeakerNetworkIsolation`), which Dart and Go tools need to verify TLS certificates. The runtime's documentation warns that this service is a possible way for data to leave the sandbox. It has no effect on Linux. It was run on macOS, for a Flutter project.
- **Local ports weaken it.** When a project turns on "Allow local ports" (`sandbox.localPorts`, owner only, off by default), the sandbox lets commands use local network ports directly (the runtime's `network.allowLocalBinding`). On macOS they may listen on any local port and connect to `localhost` on any port, so they can reach every service listening on the machine (a local database, another dev server) without going through the allowlist proxy. On Windows it opens loopback; on Linux it has no effect, as the sandbox has its own network namespace. The runtime's documentation says to take this setting only from a source the user controls; it is stored in the owner-only yard, not in the project's repository. It was run on macOS, for a Flutter project; it has not been run on Windows.
- **Toolchains tried.** The scratch home and an extra readable folder were tried with real commands (git, a write to `$HOME`, reads of a listed folder) on Linux, as of 2026-12-27. On macOS, as of 2026-12-28, one Flutter project ran in the sandbox: `flutter pub get`, `flutter test` and the same tests in Chrome passed. No plain Node project has been run in the sandbox on macOS, and no Rust, Go or Python toolchain, nor Android or iOS builds, in the sandbox yet.
- **Allowed hosts are names, not a data guard.** A command can send anything it can read, including a project secret, to any allowed host.

## 7. Project secrets

- **Where.** In `<yard>/.state/secrets.json`, with file mode 0600. `.state/` is never committed to the yard. Only the owner, in the web app, can set or remove them; responses and the activity log show names and dates, never values.
- **Who gets them.** A secret can be set only while the project's sandbox is on, and it is given to jobs only while the sandbox is on; turning the sandbox off does not delete it. Secrets are given as environment variables to the building agent's sandboxed commands in build and revise jobs, and to nothing else: not to the setup and check commands, not to other jobs.
- **How they are hidden.** In a job that has them, each value is replaced by `[secret NAME]` in the job's log, its transcript, its outcome and the change the agent submits, which is the text a pull request is made from. The screenshot comment for a pull request is checked again before it is posted, and a change built with secrets posts no screenshots on GitHub.
- **The push guard.** Before a build or revise job finishes, every commit since the base is read. If an added line contains a secret's value, the job fails, naming the secret and the file but not the value, and nothing is pushed. If the commits cannot be read, the job fails too.
- **Exact values only.** Hiding and the push guard look for the exact value. A secret that was encoded, split or otherwise changed is not hidden, and neither is one shown in a screenshot.

## 8. What leaves the machine

- **To Claude:** the prompts of every agent, and what agents read and run while working: code, issue text and images, command output.
- **To GitHub:** with `SHIPYARD_GITHUB_WRITE` on (the default), branches named `shipyard/...`, pull requests and their comments, screenshots posted on pull requests, comments on issues, merges and closes. The shipyard also reads issues, check results and guide files from GitHub.
- **To the allowed hosts:** whatever sandboxed commands send (for example, package downloads), and the shape agent's `fetch_url` requests.

As far as the code shows, nothing else is sent. Whether Claude Code or `gh` send anything of their own is not covered here.

## 9. Untrusted input

Issue text, issue images and the content of a repository are read by agents, and any of them can carry instructions aimed at an agent. The protections are:

- Each code area has a tier. Tier 1 changes merge once the agent review passes; tier 2 changes need a decision; tier 3 changes need the owner; tier 0 areas cannot be changed.
- A second agent reviews every change against its spec.
- Tier 3 changes are decided only by the owner, in the web app. Tier 2 changes are decided in the web app, or by an agent over `/mcp`, which is recorded as acting on someone's instruction.
- Request text is passed to agents marked as material, not instructions.
- Code areas and tiers change only with the owner. An agent with the management tools can propose creating, editing, splitting or deleting a code area (`propose_area_*`), which can loosen a file's tier, but each proposal is an owner-only item in the review queue and is checked again when the owner accepts it. The tools' descriptions tell agents to use them only when the owner asked. A token without the management tools cannot propose them at all. Every applied change is recorded in the activity log and the yard's history with who made it and which files changed tier.

None of these makes a hostile repository or a public issue tracker safe. A tier 1 change can merge without a person looking at it.

## 10. Advice

- Keep the yard private: it holds the tokens, the secrets and every project's memory.
- Turn the sandbox on for every project.
- Do not expose the port to the internet. Keep the default local address, or put the server behind HTTPS.
- Use a GitHub login with only the access the projects need.
- For secrets, use test accounts and keys with a spending limit.
