# Development

## Project structure

```
src/
  core/      the rules: policy, tiers, queue, memory, the yard store
  jobs/      intake, shape, build, review, revise, learn, relearn
  worker/    the Claude Agent SDK worker, the sandbox, a fake for tests
  host/      GitHub: branches, pull requests, checks
  server/    HTTP API, tokens, flow metrics
  mcp/       MCP tools for agents
web/         the web app (React, Mantine)
docs/        specification and contract
test/        unit tests
```

## Commands

```bash
npm test            # unit tests; no agent calls
npm run typecheck
npm run dev         # server with reload
npm run web:dev     # web app with reload, proxying /api to the server
npm run docs:screenshots  # retake the pictures of docs/first-project.md from mock data; needs a browser
```

CI runs `npm run typecheck`, `npm test` and `npm run web:build` on Node 22 and 26 for every pull request.

Two opt-in test runs make real agent calls:

- `SHIPYARD_SMOKE=1 npm test` runs one small call (a few cents).
- `SHIPYARD_SANDBOX_SMOKE=1 npx vitest run test/worker.test.ts` runs real commands in the real sandbox, through an agent and through the runner for setup and check commands. It needs bubblewrap and socat.
