# pi-toolset

A monorepo of [Pi](https://github.com/earendil-works/pi) extension packages. `pi-remote` is independently versioned and released; the other packages are deprecated.

## Packages

| Package                            | Status     | Description                                                                    |
| ---------------------------------- | ---------- | ------------------------------------------------------------------------------ |
| [`pi-remote`](packages/pi-remote/) | Released   | Run file/bash tools on a remote machine via SSH (`--ssh user@host`)            |
| [`pi-lsp`](packages/pi-lsp/)       | Deprecated | LSP support for Pi (language-server lifecycle, diagnostics, tools, statusline) |
| [`pi-format`](packages/pi-format/) | Deprecated | Format files via tool, `/format` command, and automatic post-write/edit hook   |
| [`pi-agents`](packages/pi-agents/) | Deprecated | Delegate tasks to specialized subagents with isolated context windows          |

### Deprecated packages

`pi-lsp`, `pi-format`, and `pi-agents` are deprecated: they are no longer maintained, no longer versioned by release-please, and cannot be published (their `package.json` files set `"private": true`). The source stays in the repository and can still be loaded locally with `pi -e ./packages/<name>/dist/index.js`, but it receives no fixes and is not guaranteed to keep working with new Pi releases.

`pi-remote` is the released package; it targets the npm name `@balaenis/pi-remote`. Until a new version is published, load it from a local build with `pi -e` (see its README).

See each package's `README.md` and `docs/` for usage and configuration.

## Repository layout

```
packages/<name>/          # independently released packages
release-please-config.json        # manifest-mode release config
.release-please-manifest.json     # per-package version tracker
.mise/tasks/              # parameterized tasks (build/test/typecheck/publish take --package)
```

## Getting started

Use Pi 1.5.0 or later in the 1.x release line. Schemas use `@earendil-works/pi-schema`. These packages no longer declare TypeBox as a direct dependency. Schema users declare `pi-schema` as a runtime dependency and keep it external via `pi.external`; Pi 1.5.0 does not provide a loader alias for it.

This repo uses [`mise`](https://mise.jdx.dev) for tooling and [`bun`](https://bun.sh) as the package manager (bun workspaces).

```sh
mise run setup                                        # install workspace deps + hk
mise run build --package packages/pi-lsp              # build a package
pi -e ./packages/pi-lsp/dist/index.js                 # load it into Pi
```

Node CLI tools (`eslint`, `prettier`, `tsgo`) are invoked via `bunx`, so the workspace does not put `node_modules/.bin` on PATH (avoids the pinned Pi CLI shadowing your shell's).

## Development

Per-package tasks take `--package`. Type checking runs on the TS7 native compiler (`tsgo` from `@typescript/native-preview`); TypeScript 6 stays installed for the ESLint toolchain.

```sh
mise run typecheck --package packages/pi-lsp   # tsgo --noEmit
mise run test --package packages/pi-lsp
mise run build --package packages/pi-lsp       # bun build bundling + postbuild gates
mise run check                                 # hk check (eslint + prettier, repo-wide)
```

## Releasing

Releases are automated via release-please manifest mode + NPM Trusted Publishing. Only `pi-remote` is listed in `release-please-config.json`, so it is the only package with `latest` (stable) and `next` (prerelease) channels. See [RELEASE.md](RELEASE.md) for the full process, including first-release setup per package.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).
