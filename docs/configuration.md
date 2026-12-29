# Running and configuring the shipyard

The README has the [commands to install and start](../README.md#quick-start). This page has the rest: what the server checks at start, how to update, and every setting.

## The setup check

On start the server prints the web app's address, which carries your owner token, and the MCP endpoint, with the command to add it to Claude Code.

Then it runs the setup check in the background and prints one line per check: Node, `git`, `gh` and its login, whether `gh` can upload pictures, the Claude login of the Claude Code the worker runs, the sandbox tools (a real `git --version` and a write to the scratch home inside the sandbox), a browser for screenshots and the built web app. Under each check that is not ok it says what to run, such as `gh auth login`. The **Setup** page of the web app shows the same list, with a **Check again** button and each project's GitHub read and push access, and every page shows a banner while a required check is missing. No check can stop the server from starting, and none prints or keeps an email address, a token or a key.

## Updating

```bash
git pull
npm run update
```

Then restart the shipyard and reload the page. `npm run update` runs `npm ci`, `npm --prefix web ci` and `npm run web:build` for the code that is checked out; it does not pull, restart or touch the yard.

`npm run web:build` records in `web/dist/build-info.json` the commit and a hash of the web app's sources. If you pull and forget `npm run update`, the setup check **Web app built** shows as missing: "The web app was built from an older version of the code", with both commits, and tells you to run `npm run update`. It never stops the server. Without git (as in the Docker image) or without that record, it says ok but that it could not tell how old the copy is.

## Environment variables

Environment variables, read when the server starts:

| Variable | Default | Meaning |
|---|---|---|
| `SHIPYARD_YARD` | `~/.shipyard/yard` | Where the private yard lives. When unset, the server refuses to start if this default is missing but the folder earlier versions used exists, and names the variable to set |
| `SHIPYARD_CHECKOUTS` | `~/.shipyard/checkouts` | Where projects are cloned, as `<folder>/<id>`. Must be outside the yard. Same refusal as `SHIPYARD_YARD` |
| `SHIPYARD_PORT` | `4780` | Port |
| `SHIPYARD_HOST` | `127.0.0.1` | Address to listen on |
| `SHIPYARD_PUBLIC_URL` | unset | http(s) base URL, such as `http://localhost:4780`, used for the web app link and MCP endpoint printed at startup. Use it when the listen address is not one your browser can open, for example inside a container. Unset, the links use this machine's address and the port |
| `SHIPYARD_YARD_PUSH` | on | Pushes the yard to its `origin` remote after each commit, as a backup. `off` disables it |
| `SHIPYARD_GITHUB_WRITE` | `on` | `off` stops all writes to GitHub; changes are then merged locally |
| `SHIPYARD_WORKER` | `claude` | `claude`, or `fake` for a free stand-in |
| `SHIPYARD_MODEL` | the Claude Code default | Model the worker uses |
| `SHIPYARD_BROWSER` | unset | Full path of the browser program agents use for screenshots, such as `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`. When set, it is the only browser tried; if it cannot be run, none is used. Unset, the shipyard looks on the path and, on macOS, in the Applications folders |

## Set in the web app

Everything else is set in the web app by the owner:

- **Per project:** check commands, the sandbox and its allowed hosts, secrets, automation switches, the number of jobs at a time and scheduled intake.
- **For the whole shipyard** (`shipyard.yaml` in the yard): hosts every sandbox may reach, and the skills agents get. `bugSignal` (`windowDays`, `threshold`, `quietDays`, defaults 30, 3 and 30) has no page in the web app: set it by hand in that file. See [Bug signal: Settings](contract.md#settings).

> [!WARNING]
> `SHIPYARD_HOST=0.0.0.0` makes the shipyard reachable from your network over plain HTTP, with only the tokens as protection. Put it behind a proxy with TLS, or keep it on `127.0.0.1`.
