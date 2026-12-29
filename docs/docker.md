# Running with Docker

The Docker image is a quick way to try the shipyard with projects whose setup and check commands need only Node and npm. For any other project, and for regular use, [install on the host](../README.md#quick-start), where the project's tools already are.

On top of the official `node:22` image, which may hold more, the `Dockerfile` adds only git, gh, ripgrep, socat, bubblewrap, curl and ca-certificates; `node:22` itself brings Node 22 with npm. A project that needs another toolchain fails at its setup or check command with "command not found".

To add tools, build the image from this repository with `docker build -t <name> .`, extend it with your own `Dockerfile`, and set your extended image as `image:` in `compose.yaml`:

```dockerfile
FROM <image built from this repository>
USER root
RUN apt-get update && apt-get install -y --no-install-recommends <your tools> && rm -rf /var/lib/apt/lists/*
USER shipyard
```

One image carries the tools of every project on that shipyard.

```bash
docker compose up --build
```

This starts the shipyard with the free `fake` worker and no other setup. Set `SHIPYARD_WORKER=claude` in your shell or in a `.env` file to use real agents. The image is built and tested for linux/amd64 only.

- **The yard lives on a volume.** `compose.yaml` mounts the named volume `shipyard-data` on `/data`, which holds the yard (`/data/yard`), its owner and agent tokens (`/data/yard/.state/tokens.json`) and the project clones (`/data/checkouts`). The yard is never part of the image. `docker compose down` keeps the volume, so the same yard and owner token come back on the next `up`. `docker compose down -v` deletes them. With plain `docker run`, always pass `-v shipyard-data:/data`, or the yard is lost with the container.
- **Bind address.** Inside the container the server listens on `0.0.0.0`, because a server on `127.0.0.1` there cannot be reached from the host at all. Compose publishes the port on `127.0.0.1:4780` only, so it is reachable from your machine and not from your network: the shipyard speaks plain HTTP and the tokens are its only protection.
- **Logging in to Claude and GitHub: use tokens.** Uncomment the lines in `compose.yaml`:
  - `CLAUDE_CODE_OAUTH_TOKEN`, a token made on the host with `claude setup-token`, uses your Claude subscription.
  - `ANTHROPIC_API_KEY` uses an API key, billed per use.
  - `GH_TOKEN` logs in to GitHub, for example with the value of `gh auth token`.

  The mounts of `~/.claude` (read-only, on `/home/shipyard/.claude`) and `~/.config/gh` log the container in only on a Linux host that stores its logins in those folders. On macOS the logins are in the Keychain, so the mounts do not log the container in. These token logins reach Claude Code only for projects whose sandbox is off, which in Docker it must be anyway (see below). Git pushes need credentials too: the yard backup to its `origin` and the project branches the shipyard pushes. With a GitHub login, run `docker compose exec shipyard gh auth setup-git` once so git pushes over HTTPS through `gh`. Otherwise set `SHIPYARD_YARD_PUSH=off` and `SHIPYARD_GITHUB_WRITE=off`.
- **Skills** are read from `~/.claude` in the container (its `skills/` folder and installed plugins). Mounting `~/.claude` is the way to bring them in, on any host. Without the mount the skills list is empty.
- **No screenshots.** The image has no browser, so agents cannot take screenshots ("Browser for screenshots" shows as missing).
- **Local repositories.** A project registered with a local `repo.path` needs that path mounted in the container at the same location, for example `- /home/me/code/app:/home/me/code/app`. Otherwise register it with a remote, so it is cloned into the volume.
- **Leave each project's sandbox off.** The sandbox does not start in a container run with Docker's default settings. The "Sandbox tools" setup check then shows an error like `bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.` With the sandbox off, the container is the only protection:

  | What | Protected? |
  |---|---|
  | The host's files and programs | Yes, by the container |
  | The GitHub and Claude logins given to the container | No: agents' commands run as the same user and can read them |
  | The yard's owner and agent tokens on the volume | No |
  | Which hosts a command may reach | Not limited |

  Use a GitHub token limited to the repositories you try the shipyard with, and use this setup only to try the shipyard, not on code or credentials that matter.
- **The printed link.** Until the owner-link issue is done, the link the server prints shows the container's own address, which your browser cannot open. Open `http://localhost:4780/?token=…` instead, with the token from the printed link (`docker compose logs shipyard`).
- <a id="docker-tried"></a>**Tried** on macOS with Docker Desktop, on 2026-12-29: an image built from this repository's `Dockerfile`, started with plain `docker run` (not `docker compose`), with `-e GH_TOKEN`, `-e CLAUDE_CODE_OAUTH_TOKEN` and `SHIPYARD_WORKER=claude`, and `gh auth setup-git` run in the container. One small public Node project (setup `npm ci`, check `npm test`), sandbox off, act mode, went end to end: registering by its `https://github.com/…` address, the clone, the map pass, shaping, a build, the checks, the push, the pull request and the agent review, and its own CI on GitHub passed. Not tried: the sandbox on, a merge by the shipyard, screenshots, projects that are not Node, a Linux host, and `docker compose` with the same settings.
