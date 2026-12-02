# Contributing to Behemoth

Thanks for helping. Behemoth runs with a lot of power over a server, so
changes are reviewed with safety first.

## Before you start

- **Security flaws:** don't open an issue — see [SECURITY.md](SECURITY.md).
- **Bugs and ideas:** open an issue first for anything bigger than a small
  fix, so we can agree on the approach before you spend time on it.

## Set up

You need Node.js 26, Go (the version in `agent-go/go.mod`) and either
MongoDB (`mongod`) or Docker. Then:

```bash
./behemoth.sh          # the development menu — option 1 runs everything
```

The first run makes `server/.env` with development settings and fresh
secrets. The GUI is at http://localhost:5174.

## Before every pull request

```bash
./behemoth.sh check
```

It runs the private-term scrub, a syntax check, the Go agent's gofmt / vet /
parity tests, the package tests, the server tests (a throwaway MongoDB on
port 27099; tests that need Docker skip themselves without it), the client
build, `npm audit` and shellcheck. CI runs the same checks on every push.

The scrub needs a local deny-list (`scripts/.denylist`, git-ignored). If you
don't have one, make an empty-ish one with a single pattern that never
matches, e.g. `^this-never-matches$`.

## How the code is written

- **Plain words** in the UI and the docs: say what happens, not how it's built.
- **Least power.** Behemoth's own user is unprivileged. Anything that needs
  root goes through a helper (`files-helper/`, `ops-helper/`,
  `docker-helper/`) or the agent, on an allow-list, and risky actions need the
  server code. New root paths need a clear reason in the pull request.
- **Secrets** are sealed (`server/src/utils/secretBox.js`), never sent back to
  the browser and never logged.
- **Keep the JavaScript and Go sides identical** where they share rules
  (`docker-helper/rules.js` ↔ `agent-go/docker_rules.go`); `agent-go/parity_test.go`
  checks it.
- **Tests** for new behaviour: `server/test/*.test.js` (`node --test`),
  `packages/*/test`, or `agent-go/*_test.go`.
- No new dependencies without a reason; the agents and helpers use none.

## Licence

Behemoth is licensed under the [GNU AGPL v3.0](LICENSE) (`AGPL-3.0-only`). By
sending a pull request you agree that your contribution is licensed the same way.
