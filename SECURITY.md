# Security

What the shipyard protects, what it does not, and how to report a problem. Each statement below was checked against the code; the file it was checked against is named in brackets. Where something could not be confirmed, it says so.

## 1. Status

The shipyard is a proof of concept for one owner on one machine. It is not hardened for several users or for an untrusted network.

## 2. Reporting a problem

Use GitHub's private vulnerability reporting on this repository: **Report a vulnerability** on the **Security** tab. No email address is given for reports. There is no promised response time.

## 3. What the shipyard trusts

- The owner: whoever holds the owner token.
- The machine it runs on, and the operating-system user who starts it.
- The `gh` login and the Claude login of that user. The shipyard acts on GitHub and runs agents with them.
- The yard folder. It holds the memory, the policy, the tokens and the project secrets, and its content is taken as true.

## 4. The two tokens

- **Owner token.** Accepted only on the web API (`/api`). Every request with it acts as the owner, who can decide anything, including tier 3 items. [`src/server/app.ts`]
- **Agent token.** Accepted only on `/mcp`, never on `/api`; the owner token is never accepted on `/mcp`. It gives the memory tools for the projects it lists and, when `manage` is true, the management tools (create projects, start jobs, read the queue, decide items an agent may decide). It cannot decide tier 3 items. [`src/server/app.ts`, `src/server/tokens.ts`, `docs/contract.md`]
- **Where they are stored.** Both are in `<yard>/.state/tokens.json`, created on first start with random values and file mode 0600. A malformed file stops the server; it is never replaced. [`src/server/tokens.ts`]
- **The owner link.** At start the server prints the web link with the owner token in it (`/?token=…`), and a `claude mcp add` command with each agent token. Anyone who sees that output has the tokens. [`src/server/main.ts`]
- **Plain HTTP.** The server speaks plain HTTP. Anyone who can read the link or the traffic can act as the owner. It listens on `127.0.0.1` unless `SHIPYARD_HOST` says otherwise; the Docker image sets `0.0.0.0` and the compose file publishes the port on `127.0.0.1` only. Keep it on the local address, or put it behind a proxy with HTTPS. [`src/server/main.ts`, `Dockerfile`, `compose.yaml`]

## 5. What the sandbox does

The sandbox is a project setting. With it on, it confines the shell commands of build and revise agents, and the project's setup and check commands in build, revise, merge and adopt jobs. [`src/worker/claude.ts`, `src/jobs/implement.ts`, `src/jobs/pipeline.ts`, `src/jobs/runner.ts`]

- **Writes:** only in the job's working copy and in `/tmp`, and not in the working copy's `.git`. [`src/worker/sandbox.ts`]
- **Home folder:** hidden, except the working copy and the Node installation when they are inside it. [`src/worker/sandbox.ts`]
- **Network:** only the hosts on the shipyard's list plus the project's list. Other hosts are refused without asking. [`src/worker/sandbox.ts`, `src/core/core.ts`]
- **Environment:** variables whose names suggest a secret (token, secret, password, credential, key, auth, cookie), every `SHIPYARD_`, `GH_` and `GITHUB_` variable, and variables that point at host sockets are removed. Build and revise agents' commands then get the project's secrets (section 7); setup and check commands never do. [`src/worker/sandbox.ts`, `src/worker/claude.ts`, `src/jobs/runner.ts`]
- **No escape:** an agent cannot ask to run a command outside the sandbox. If the sandbox cannot start, the job fails and nothing runs on the host instead. [`src/worker/claude.ts`, `src/worker/sandbox.ts`, `src/jobs/implement.ts`]
- **Docker:** bubblewrap often cannot start inside a container, so with the sandbox on, jobs there may fail rather than run. [`README.md`]

## 6. What the sandbox does not do

- **It is optional, and off for a new project.** With it off, build and revise agents get no shell, but the project's setup and check commands run on the host with your rights, and they run code an agent wrote before you have reviewed it. [`src/core/core.ts`, `src/worker/claude.ts`, `src/jobs/implement.ts`]
- **Which jobs use it.** Build and revise (the agent's shell, setup and checks), merge and adopt (setup and checks). The agents of every other job (intake, shape, review, learn, relearn, chat and the rest) have no shell at all: they read the working copy, and some may fetch pages from allowed hosts. [`src/jobs/build.ts`, `src/jobs/revise.ts`, `src/jobs/pipeline.ts`, `src/jobs/common.ts`]
- **It limits commands, not the shipyard's own tools.** An agent's file edits, deletions and page fetches, its output (proposals, the change's text), and anything an agent asks for over MCP with an agent token are checked by the shipyard's own rules and tiers, not by the sandbox. An agent outside the shipyard using an agent token is not sandboxed at all. [`src/worker/claude.ts`, `src/mcp/`]
- **The owner token can be read by an agent in several cases.** This is the main known gap in the tier 3 rule: whoever reads `tokens.json` can act as the owner.
  - Any program running as the same operating-system user, outside the sandbox, can read it: for example an agent you run yourself with a shell. [`src/server/tokens.ts`]
  - With the project's sandbox off, the setup and check commands run on the host as you, so code an agent wrote can read it. [`src/jobs/implement.ts`]
  - With the sandbox on and the yard inside the home folder (the default, `~/.shipyard/yard`), sandboxed commands cannot read it: the home folder is hidden and only the working copy is added back. [`src/worker/sandbox.ts`]
  - With the sandbox on and the yard outside the home folder (the Docker image's `/data/yard`, or any `SHIPYARD_YARD` elsewhere), sandboxed commands **can** read it, and `secrets.json` next to it: only the home folder is hidden. [`src/worker/sandbox.ts`]
  - With local sockets on, the sandbox allows nested user namespaces, which the Claude Agent SDK documents as able to bypass its read and write limits. Whether a hostile command could then read the token is unknown; assume it can. [`src/worker/sandbox.ts`]
- **Allowed hosts are names, not a data guard.** A command may send anything it can read, secrets included, to any allowed host. [`src/worker/sandbox.ts`]

## 7. Project secrets

- **Storage:** `<yard>/.state/secrets.json`, file mode 0600, never committed to the yard. Only the owner can set or remove them, from the web app, and only while the project's sandbox is on. Responses and the activity log carry a secret's name, never its value. [`src/core/core.ts`]
- **Who gets them:** only the sandboxed shell commands of build and revise agents, as environment variables. Setup and check commands, other jobs, and projects with the sandbox off never get them. [`src/core/core.ts`, `src/jobs/build.ts`, `src/jobs/runner.ts`, `src/jobs/implement.ts`]
- **Hiding:** each value is replaced with `[secret NAME]` in job logs, transcripts, the job's result, the change's text that becomes the pull request description, and screenshot captions and comments posted on GitHub. [`src/core/types.ts`, `src/core/core.ts`]
- **Push guard:** before anything is pushed, every commit of a build or revise is read; if an added line contains a value, the job fails, naming the secret and the file but not the value. If the commits cannot be read, the job also fails. [`src/jobs/implement.ts`]
- **Exact values only.** Hiding and the push guard match the exact value. A transformed value (encoded, split, reversed) is not hidden or caught, and screenshots are not checked. [`src/core/types.ts`, `src/jobs/implement.ts`]

## 8. What leaves the machine

- **To Claude:** prompts, and the code and memory the agents read, through the Claude login. [`src/worker/claude.ts`]
- **To GitHub**, for a project with a GitHub repository, with `gh` and git: pushed `shipyard/` branches, pull requests, comments, screenshots posted in comments, merges, and comments on and closing of issues. `SHIPYARD_GITHUB_WRITE=off` turns writing off; issues and guides are still read. [`src/host/github.ts`, `src/server/main.ts`, `docs/contract.md`]
- **To allowed hosts:** page fetches by agents that may fetch, and whatever sandboxed commands send. With the sandbox off, setup and check commands can reach any host. [`src/worker/fetch.ts`, `src/worker/sandbox.ts`, `src/jobs/implement.ts`]

The shipyard itself sends nothing else.

## 9. Untrusted input

Issue text, issue images, fetched pages and repository content are read by agents, and any of them can carry instructions. The protections are: agents are told to treat that text as material, not instructions; tiers decide who accepts a change in each code area; an agent reviews every change; and tier 2 and tier 3 changes wait for a person, tier 3 for the owner in the web app. None of these makes a hostile repository or a public issue tracker safe.

## 10. Advice

- Keep the yard private: it holds the tokens, the secrets and the memory.
- Turn the sandbox on for every project, and keep the yard inside the home folder when you do.
- Do not expose the port to the internet. Keep it on `127.0.0.1`, or behind HTTPS.
- Use a GitHub login with only the access the projects need.
- For secrets, use test accounts and keys with a spending limit.
