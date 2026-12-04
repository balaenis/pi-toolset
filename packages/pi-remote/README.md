# @balaenis/pi-remote

Pi extension that adds remote tools to a session over SSH.

When SSH mode is active, the extension registers `remote-read`, `remote-write`, `remote-edit`, `remote-bash`, `remote-grep`, `remote-find`, and `remote-ls` next to the built-in tools. The built-in tools are never replaced: they keep behaving as usual on the local machine, so the extension is safe to always load and both tool sets stay available.

The system prompt lists the active remote tools and the remote working directory, and tells the model that local tools act on this machine while `remote-*` tools act on the SSH host.

## Requirements

- SSH key-based auth to the remote host (password and interactive prompts are rejected immediately via `BatchMode=yes` — they would freeze the TUI)
- Unknown host keys are accepted on first connect (`StrictHostKeyChecking=accept-new`); changed keys still fail
- `bash` on the remote
- `rg` (ripgrep) on the remote (for `remote-grep` and `remote-find`)
- `fd` on the remote (for interactive `@` file completion; same tool local Pi uses). `/ssh:cwd` prefers `fd` but falls back to standard `find`.
- `file` on the remote (only for image mime-type detection; degrades gracefully)

## Usage

```bash
# Run in the current project with SSH mode enabled
pi -e ./src/index.ts --ssh user@host

# Target a specific remote directory (paths are remapped from local cwd)
pi -e ./src/index.ts --ssh user@host:/remote/path
```

Without a path, the remote working directory is resolved via `pwd` over SSH. The connection is established during `session_start`; once it succeeds, the `remote-*` tools are registered and activated for the rest of the session.

### Tool set

| Remote tool    | Built-in counterpart | Runs on  |
| -------------- | -------------------- | -------- |
| `remote-read`  | `read`               | SSH host |
| `remote-write` | `write`              | SSH host |
| `remote-edit`  | `edit`               | SSH host |
| `remote-bash`  | `bash`               | SSH host |
| `remote-grep`  | `grep`               | SSH host |
| `remote-find`  | `find`               | SSH host |
| `remote-ls`    | `ls`                 | SSH host |

The remote tools keep the built-in parameter schema, result formatting, truncation rules, and renderers; only their names, descriptions, and prompt entries differ. Models should use `remote-*` for the SSH host and the plain tool names for the local machine.

## Interactive connection (`/ssh`)

While running in the TUI, connect at any time with the `/ssh` command:

```
/ssh                          # pick a host from ~/.ssh/config
/ssh user@host                # manual target
/ssh user@host:/remote/path   # manual target with a remote path
/ssh user@host -p 2222        # manual target with a custom port
```

- With no arguments, the hosts listed in `~/.ssh/config` are offered for selection. A single host connects directly; multiple hosts open a picker; no hosts shows a warning.
- Manual targets accept an optional `:/path` suffix and `-p PORT` (also `-pPORT`, `-p=PORT`, or `--port PORT`).
- A successful connect registers (or re-registers) the `remote-*` tools for the new host.
- Reconnecting switches the active connection; a failed reconnect keeps the previous working connection and its tools, and shows the failure reason as an error notification.
- The same remote tool set, `@` autocomplete, `!commands`, and status indicator are wired as for `--ssh`.

## Leaving remote mode (`/ssh:off`)

```
/ssh:off
```

- Deactivates the `remote-*` tools first, then closes the SSH connection, so no call can reach a closing connection.
- Pi cannot unregister a tool, so the extension withdraws the definitions by re-registering them with `exposure: "hidden"`. They disappear from the model's tool list and from the system prompt.
- The local tools were never touched and stay active. `/ssh` switches remote mode back on and registers the tools again.
- `/ssh:off` without an active connection only reports that SSH mode is not active.

## How it works

- Tools are additive: `registerPiRemote` never registers the plain `read`/`write`/`edit`/`bash`/`grep`/`find`/`ls` names, so the built-in local tools remain unchanged. Remote registration happens only after a successful connect.
- Path remapping: local absolute paths are rewritten from the local cwd to the remote cwd.
- `remote-bash` runs as `cd <remote-cwd> && <command>` on the remote; timeout and abort signals are forwarded to the SSH child process.
- `remote-grep` runs `rg` over SSH with `--json`, streaming matches and context lines; limits, line truncation, and notices mirror the built-in grep tool.
- `remote-find` delegates to remote `rg --files` via the tool's `FindOperations` (globs match like fd `--full-path`); relative paths are produced by running inside the remote cwd.
- `remote-ls` delegates to the tool's `LsOperations`: remote `test` stats and `ls -1A` directory listings.
- `remote-ls` and `remote-find` treat only a remote `test -e` exit status of `1` as a missing path and report `Path not found`. Every other SSH failure (any other nonzero status) and every local process error propagates unchanged from the registered tool; no exit status is classified as a transport failure.
- `!commands` (user bash) also execute remotely while SSH mode is active.
- The system prompt block lists the active `remote-*` tool names next to the remote working directory, and states that the local tools act on this machine only.
- When `--ssh` cannot reach the remote at session start, no remote tool is registered: the error notification and the failed status bar entry show the cleaned reason, `!commands` fail with `SSH mode unavailable`, and the local tools keep working on this machine. Run `/ssh` to retry.
- A failed reconnect keeps the previous connection and its `remote-*` tools fully functional; the error notification names the reason.
- `/ssh:cwd` changes the remote working directory for every later `remote-*` call, `!command`, `@` completion request, and prompt block. Operations already in flight keep the cwd captured when they started.

## Connection multiplexing

SSH connections are reused automatically; no new flag is required. Each session owns one OpenSSH multiplexed connection created with `ControlMaster=auto` and a fixed `ControlPersist=10m`. The control socket is stored in a process- and session-unique private directory under the XDG runtime directory (when safe) or a private temporary subdirectory, so parallel Pi sessions never collide. On Windows, Unix owner and mode bits are not available: an absolute XDG runtime directory is accepted, and `chmod 0700` is best-effort. Remote paths always use POSIX separators.

Native Windows OpenSSH cannot multiplex: it accepts `ControlPath` but fails every session with `getsockname failed: Not a socket`. On `win32` the extension therefore omits `ControlMaster`, `ControlPersist`, and `ControlPath`, creates no control directory, and opens one connection per command. Everything else below applies on Linux and macOS only.

- Every normal SSH child runs in a separate process session with fixed internal bounds: `ServerAliveInterval=15`, `ServerAliveCountMax=3`, `ConnectTimeout=15`, `ConnectionAttempts=2`, `BatchMode=yes`, and `StrictHostKeyChecking=accept-new`. The separate session prevents `ProxyJump` and `ProxyCommand` children from opening Pi's controlling terminal. Failures return through stderr instead of showing interactive prompts.
- A failed in-flight operation is never automatically replayed. A later invocation starts another SSH attempt on the same session-owned connection and control path: `ControlMaster=auto` reuses a live master or opens a new transport. This is a new attempt, not a retry of the failed command.
- `bash`, `write`, and `edit` can have partial or uncertain remote side effects after a failure. Inspect the remote state before manually repeating them.
- `session_shutdown` sends a best-effort `ssh -O exit` to the master. The finite 10-minute persist bounds a master left by a hard Pi crash; such a crash can also leave an inert private directory for normal runtime/temp cleanup.
- Explicit-path startup stays lazy. The first tool call pays the connection handshake; pathless startup pays it during remote `pwd` resolution.
- Abort and timeout still kill the current SSH client/channel. The multiplexing master remains available for later commands.

## Remote `@` autocomplete

While SSH mode is active, the interactive editor's `@` completion lists remote files under the remote working directory instead of local project files. Selected items insert `@path` text only (no file-body injection), matching local Pi behavior — the model can use `remote-read` for contents.

- Typing `@` or `@query` fuzzy-searches under the remote cwd; `@dir/` searches inside that directory; `@dir/query` combines both. Absolute prefixes map from the local cwd to the remote cwd (`@/home/u/proj/src/` → `@/root/proj/src/`); pure remote-absolute prefixes (`@/etc/`) pass through.
- Directory candidates end with `/` so you can drill down (`@src/` → children). Results are capped at 20, and the listing honors the editor's abort signal (each keystroke cancels the in-flight SSH `fd`).
- Remote listing uses `fd` over SSH (aligned with local pi-tui `@` completion): `--type d` + `--type f`, `--hidden`, `--follow`, `.git` excludes, optional `--full-path` + path query, `--max-results 100`. Fuzzy/path matching is done by `fd` on the remote; the client re-scores and keeps the top 20.
- Errors, timeouts, and empty directories return an empty popup — never an error into the editor.
- Scope v1: only unquoted `@` tokens are remote. Slash commands (`/…`), bare path Tab completion, and quoted `@"…` tokens keep the local provider.
- The provider is registered only when SSH resolves successfully in `session_start`; without `--ssh` (or on failure) local `@` completion is untouched. After `/ssh:off`, the provider stays registered but delegates every request to the local provider because no SSH context is active.
- Latency note: each keystroke on `@` still starts one remote listing command (two `fd` passes: dirs then files), but after the first command it reuses the authenticated multiplexed transport instead of performing a new SSH handshake (Linux and macOS; native Windows opens a new connection per listing).

## Remote working directory (`/ssh:cwd`)

Change the active remote working directory at any time:

```
/ssh:cwd                  # pick a directory under the current remote cwd
/ssh:cwd packages/app     # relative path under the current remote cwd
/ssh:cwd /srv/app         # absolute path
/ssh:cwd ~                # remote home directory
/ssh:cwd ~/src/app        # directory under the remote home directory
```

- With no arguments, a picker lists directory candidates under the current remote cwd. Candidates include hidden directories, follow symlinks, and exclude `.git`. The list always includes `..`, even at the filesystem root.
- Inline argument completion fuzzy-ranks candidates case-insensitively: exact basename, basename prefix, basename substring, path substring, then ordered subsequence. Selecting a candidate inserts an executable `/ssh:cwd <path>` argument.
- The picker and inline completion each show at most 100 items total: `..` plus at most 99 descendants.
- Remote `fd` is preferred for directory listing; standard `find` is the automatic fallback. `fd` is not required for `/ssh:cwd`.
- The switch affects all later `remote-*` tools, `!commands`, remote `@` completion, the status bar, and the prompt context. Operations already in flight keep the cwd captured when they started.
- The switch lasts only for the active SSH connection. A failed or cancelled switch leaves the previous cwd active; failures report the cleaned remote reason.

## Install

```bash
pi install ./packages/pi-remote
```

The extension is based on the official Pi example [`examples/extensions/ssh.ts`](https://github.com/earendil-works/pi-coding-agent/blob/main/examples/extensions/ssh.ts).
