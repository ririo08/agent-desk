# Agent Desk

> [!NOTE]
> Agent Desk's fork-specific changes are vibe-coded with AI assistance.

Agent Desk is an unofficial, MIT-licensed fork of [T3 Code](https://github.com/pingdotgg/t3code) for
running coding agents on your own machine. It is unaffiliated with T3 Tools.

Use one interface for local coding agents, project history, terminals, diffs, and Git worktrees.
Connect from another device with a direct LAN or Tailscale pairing link.

## Memory (experimental)

Agent Desk adds optional local memory powered by [CPersona](https://github.com/Cloto-dev/CPersona).
Share relevant context across coding agents in the same environment, with global, project, and thread
scopes, automatic recall and opt-in storage, and optional local semantic search using CEmbedding
and BGE-M3. Memory is off by default and can be managed in **Settings → Tools → Memory**.

See [Agent Desk Memory](./docs/user/agent-desk-memory.md) for setup and privacy details.

## Install

- **Windows x64** — Get the setup EXE from [Agent Desk releases](https://github.com/ririo08/agent-desk/releases).
  The preview is unsigned and includes a backend for WSL.
- Open Agent Desk, set up a local provider such as Codex or Claude, and open a project.

See [Install Agent Desk](./docs/user/install.md) for setup instructions.

## Documentation

- [User guide](./docs/user/README.md) · [Remote access](./docs/user/remote-access.md)
- [Privacy and diagnostics](./docs/user/telemetry.md) · [Manual updates](./docs/user/updating.md)

## Working on the fork

- Report Agent Desk bugs in [this repository's issues](https://github.com/ririo08/agent-desk/issues).
- See [development and local builds](./docs/operations/00_development.md) and the
  [Agent Desk release workflow](./docs/operations/03_release.md#agent-desk-fork).

## License and attribution

The source code is available under the [MIT License](./LICENSE). See the upstream
[trademark policy](./TRADEMARK.md) for its branding and official distribution channels.
