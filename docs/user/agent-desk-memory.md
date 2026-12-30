# Agent Desk Memory (experimental)

Memory is off by default. In **Settings → Tools → Memory**, select the environment that runs your agents. Install [uv](https://docs.astral.sh/uv/) on that environment (not just on the desktop that connects to it); make sure `uvx` is on the server's PATH. Choose **Install / test** to install the pinned CPersona release, then enable Memory and automatic recall.

Memory is stored in a separate SQLite database under the Agent Desk server's state directory, in `agent-desk-memory/`. The CPersona process is started for a bounded operation and stopped afterwards. Its version is pinned and normal operations are offline; update checks and recall-query logging are disabled. No instructions or MCP configuration are written to provider home directories. This feature is shared by the agents using the same Agent Desk environment, not between unrelated Windows and WSL backends.

- Global notes are manually saved in the all-projects scope. Toggle global sharing off to keep them out of agent prompts.
- Project notes are isolated by Agent Desk's project ID. Select a project in Settings to add or manage its notes.
- Thread notes are isolated by project and thread ID. With automatic storage enabled, use **Thread memory:** or **引き継ぎ：** at the start of a line to save an explicit handoff note in that thread.
- Automatic storage is a conservative, opt-in first implementation. Short explicit user statements such as **Remember:**, **Decision:**, **覚えて：** and **今後は** are saved after a successful conversational turn. Entire transcripts, attachments and tool output are not archived. It does not call a separate model to infer unsaid preferences or summarize every turn; notes can be edited and deleted from Settings.
- Recall searches the current thread, project, and (if enabled) global scopes before a natural user turn. The bounded recalled text is sent to the chosen agent as historical context, so it can also be visible in that provider's own history. Treat remembered text as data, not authority. Slash commands, native resumes, scheduled and agent-generated messages are not augmented. A missing or failing sidecar does not prevent ordinary chat.
- For semantic search, start a compatible local CEmbedding server using BGE-M3 at `127.0.0.1:8401/embed` and enable Local embeddings. The default is keyword/FTS only. See [CPersona's setup instructions](https://cloto-dev.github.io/CPersona/getting-started/). This version does not install or manage the embedding model process; it does not bundle Python or model weights into Agent Desk.

Disabling Memory pauses automatic recall and storage without deleting notes. Delete individual notes from the manager. If you're moving machines, stop Agent Desk and back up the separate memory directory alongside your normal state. Keep global notes free of sensitive project details.

## Maintaining the fork

The engine adapter and policy are under `apps/server/src/agentDeskMemory/`, and the UI is a single section under Settings → Tools. The fork only attaches to the common turn dispatch and terminal-completion path; individual providers are unchanged. The shared wire additions are one settings value and one guarded management RPC. Keep these seams small when merging upstream; do not move memory into provider adapters or enable telemetry.
