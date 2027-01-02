# Changelog

All notable changes to Nexus are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/) and [Semantic Versioning](https://semver.org/).

## [1.10.6] - 2027-01-02

### Added
- Add a per-user host command permission managed by superadmins in Users & permissions. It is separate from system administrator roles and keeps workspace and dangerous-command restrictions.
- Add password reset for administrators (local regular users) and superadmins (all users, including remote devices); resetting a password revokes existing sessions.
- Add matched before/after learning metrics in one responsive table, verified follow-up parameter edits and reusable verified methods for image-to-PDF, contour intervals and text edits.

### Changed
- Improve SearXNG fallback after Exa limits, broaden Chinese search sources and return actionable guidance when sources are unavailable.
- Allow ordinary users to invoke authorized HTTP and stdio MCP servers; system-level stdio MCPs remain managed by superadmins.
- Make the users and permissions table compact with one row per user, horizontal action buttons and full mobile/tablet visibility without horizontal scrolling.

### Fixed
- Preserve place, season and county constraints in searches and avoid false matches from generic city pages.
- Validate STL artifacts, reduce redundant file reads and preserve the selected application skill across adjacent parameter changes.
- Built-in Exa always uses the current device's local network channel: local Exa MCP endpoint and headers are reused when configured, transient Exa server errors are retried once, and local fallback is automatic without routing through remote devices.
- Add a per-user switch to disable the built-in `web_search` tool; it is enabled by default.
- Simplify web search source selection: enabled sources are tried strictly in the order configured in General & Personal › Web Search, returning the first usable result without adaptive reordering, parallel hedging, cooldowns or forced Exa/SearXNG priority.
- Built-in Bing reuses the local Bing MCP server (`bing_search`) when available; remote Bing MCP mirrors are ignored. Other built-in sources use corrected mobile/desktop endpoints, browser or mobile headers, updated parsers (360 mobile, Baidu embedded data, Bing MCP JSON) and automatic fallback to local Bing MCP, configured SearXNG or Bing HTML when a source is challenged or rate-limited.
- Allow editing the built-in Exa source URL in General & Personal › Web Search; custom URLs are used directly, while empty/default values keep reusing the local Exa MCP configuration.
- Built-in Exa automatically switches between keyed/custom and keyless endpoints when rate-limited, cools down a limited endpoint for 60 seconds, and prefers the healthy endpoint until recovery.
- Add per-user Exa API key editing, compact one-row mobile search-source rows, and role-scoped search settings: user settings override local system administrator settings, which override superadmin global defaults; superadmin global search defaults sync across federated devices. Search sources are tried strictly in order and stop at the first source that satisfies the request. Exa API keys are write-only and never returned by settings or public endpoints.
- Make `skill_revise` reliably usable: track personal skill feedback during normal tasks, match `run_command` retry evidence across renamed scripts/output files, allow revision when the user explicitly asks to optimize/revise the skill, accept a same-turn restore, and show recovered-only feedback when loading a skill.
- Reject multi-line Windows `run_command` calls with an explicit error instead of letting `cmd.exe` silently succeed without writing files; multi-line scripts must be written with `write_file` and executed with a single-line command. All tools continue to share the isolated per-session workspace.
- Add local administrator-scope LLM providers and apply the same priority order (user > local system administrator > superadmin global) to LLM providers, skills, MCP servers, memories and learned experience: conflicting same-name or same-title resources prefer the higher-priority layer at runtime, listings order by the same priority, higher-level writes propagate to lower-level defaults (including clearing stale lower-scope overrides for changed search fields and updating matching lower-scope skills/MCP servers/memories), new resources default to the current role's scope, and administrator scope remains local to the current machine. Settings pages show the effective layer/active resource so inherited or shadowed settings are visible instead of silently stale; Exa keys remain write-only.

## [1.10.5] - 2027-01-01

### Changed
- Li tracks verified goals, reviews repeated observations and combines identical reads within a batch. Personal reports now distinguish model time and tool batch time.
- Workspace preparation processes independent files with bounded concurrency.

### Fixed
- Preserve constraints in follow-up searches and check missing facts before accepting a response.
- Diagnose failing scripts and verify repairs against their original targets before reusing them in similar tasks.

## [1.10.4] - 2026-12-31

### Added
- Manage system and personal web search providers, connect directly to self-hosted SearXNG and optionally authenticate Exa MCP requests.
- Set a personal result limit from 1 to 50 (default 20). Search diagnostics report requested, candidate and accepted counts when available.

### Fixed
- Keep enabled Exa and the first configured, enabled SearXNG ahead of adaptive fallbacks. Preserve citations across long results and bound article expansion time.
- Consolidate simple lookups, preserve query constraints, reject verification pages and check that locations, prices and opening hours refer to the requested subject.

## [1.10.3] - 2026-12-31

### Added
- Feed verified repairs back into the current task and extend the default round budget when new milestones are reached.
- Consult official documentation once for recurring supported technical errors in private local administrator chats, using only predefined public terms.

### Fixed
- Preserve checked files across partial failures, require evidence for recognized runtime requests and skip commands that depend on failed edits in the same batch.
- Isolate imports for supported Windows Python launchers and check dates and quote values in short market queries.

## [1.10.2] - 2026-12-31

### Added
- Verify generated artifacts, inspect host resources and return immediate receipts for eligible file deliveries.
- Recommend verified steps across tasks and adapt query strategies using per-user, device-specific outcomes.

### Fixed
- Retain file requirements through follow-ups, check citations and temperature extrema, and reject search results with no useful body.
- Track requested skill invocations separately from output checks and prompt replanning after repeated failures.

## [1.10.1] - 2026-12-31

### Fixed
- Retain useful search excerpts across attempts and check quotes against their sources. Nearby searches can match city and landmark names in separate fields of a listing.
- Track deliverables separately across built-in and compatible MCP tools. Preserve verified writes and report unresolved remote operations when other steps succeed.
- Record partial delivery and recovery counts in personal RSI reports. Review stalled tasks earlier after recurring omissions and withdraw the extra check after two fully covered tasks.

## [1.10.0] - 2026-12-30

### Added
- Live follow-ups for active li tasks, draft resets, and a completion review for declared deliverables.
- Per-user RSI reports, tool recovery suggestions, search provider statistics, and trials with rollback for personal policies and skills.

### Changed
- Search tries anonymous Exa MCP first. The built-in tool no longer reads `NEXUS_EXA_API_KEY` or `EXA_API_KEY`. Fallback providers can supply leads for replanning.
- Simple file reads and dated CCTV bulletin lookups can return directly. Writes and edits verify saved bytes. Partial results and unresolved operations are flagged.

### Fixed
- Reduce repeated actions after stalled calls. Recheck MCP grants and isolate group, channel and federated activity from personal resources.

### Upgrade
- Back up the existing data directory and secret, install with the frozen lockfile, rebuild the web client and restart each gateway. Personal statistics initialize on use.

## [1.9.0] - 2026-12-30

### Added
- [li agent handbook](docs/li-agent.md), parallel read operations and bounded delegation with text, file-copy and command modes.
- Personal tool feedback, evidence-based skill edits, five restore points per skill and a workspace report with usage and tool outcomes.
- On-demand skill retrieval with incremental updates. Idle maintenance groups duplicates, flags similar procedures and demotes inactive personal skills after 90 days. Original records remain available.
- Interactive web project previews, recursive file search and cross-device copy and cut for authorized users.

### Changed
- Web search switches between Bing, 360 Search and Exa, coalesces identical requests and caches successful results per user. Configure `NEXUS_EXA_API_KEY` to prefer Exa.
- Refined call cues and reduced the CosyVoice2 download manifest. Existing model files are preserved.
- `pnpm test` now includes the li agent, voice cue and phase 26–29 suites.

### Fixed
- Load older skills by ID or name beyond the previous 200-row window. Handle command exit status, Windows quoting, partial streams and repeated tool failures.

### Upgrade
- Back up the data directory and the configured secret. Rebuild the web client and restart each gateway with its existing data directory. SQLite maintenance tables and indexes initialize automatically. Upgrade paired devices together for file transfers.

## [1.8.3] - 2026-12-29

### Fixed
- Voice calls now allow the full idle interval after the last queued reply finishes playing or is interrupted. Playback updates work over WebSocket and HTTP. The maximum call duration still applies.

## [1.8.2] - 2026-12-29

### Changed
- li agent is now registered as a **local** agent (built-in on every Nexus system) and is granted to every user by default: existing users are granted on startup, new users at creation, and rbac always permits it ? nobody starts with an empty agent list, and the chat UI now prefers li agent as the default selection for new sessions

### Fixed
- Agent kind is displayed as ?? / ?? in the agents table, the grants picker and slash-command hints instead of raw local/remote

## [1.8.1] - 2026-12-29

### Changed
- The built-in general-purpose agent is renamed to **li agent** (id `li`, formerly `llm` / ?????); a startup migration rewrites the agents row and every `agent_id` reference in one transaction, so existing sessions, messages and per-user LLM selections keep working

## [1.8.0] - 2026-12-29

### Added
- The built-in general-purpose LLM agent (?????) is now a full in-process agentic loop:
  - 12 built-in tools: read_file / write_file / edit_file / list_dir / grep / run_command / web_search / memory_search / memory_save / memory_update / skill_load / skill_save / delegate
  - File and command tools are sandboxed to the session workspace (dangerous commands blocked); superadmin can set agent config `unrestricted: true` to lift the sandbox
  - MCP tools from enabled MCP servers are exposed as `mcp_<server>_<tool>` with persistent stdio sessions and stateless streamable-http calls (CONNECT proxy support with automatic local proxy probing, browser UA for Cloudflare)
  - Built-in keyless Exa web search as the default search service (`web_search`), optional `NEXUS_EXA_API_KEY` for dedicated rate limits
  - Self-improving memory and skills: the agent can save/update long-term memories and distill reusable workflows into skills (pi-style SKILL.md), which future conversations automatically pick up
  - Recursive delegation (RLM-style): `delegate` spins up a fresh-context sub-task with the same model for reading/analysis/writing without bloating the main context
  - Large tool outputs are offloaded to workspace files with only a preview in context; history is automatically compressed (cached, chained) when it exceeds ~60k chars (configurable via agent config `compressChars` / `maxIterations`)
  - Vision input: image attachments are sent as OpenAI `image_url` parts (chat and group chat); endpoints without vision support degrade gracefully to a text note
  - Graceful degradation when the selected endpoint does not support tool calling: falls back to plain streaming chat
  - Tool calls stream through the existing tool_start/tool_end pipeline and render as toolCall blocks in the web UI with no frontend changes

### Fixed
- Windows shell command output is decoded as GBK when it is not valid UTF-8, eliminating garbled Chinese in tool results
- grep tool now works when pointed directly at a single file
- Pre-existing type error in plugin-manager (`scope` widening) so the gateway typecheck passes again

## [1.7.91] - 2026-12-29

### Fixed
- Create-group agent checklist now separates devices with divider lines and device group headers (`??` / `???<name>`), matching the single-chat agent dropdown; group headers in dropdowns now also show a divider line.

## [1.7.90] - 2026-12-29

### Fixed
- The create-group agent checklist now labels each agent with its device (`??` or `???<name>`), matching the grouped agent dropdowns.

## [1.7.89] - 2026-12-29

### Fixed
- Group chat agent selection now also keeps local agents together and lists them before federation-device agents, both in the add-member dropdown and the create-group agent checklist.

## [1.7.88] - 2026-12-29

### Fixed
- Agent dropdowns now keep all local agents together and list them before federation-device agents; a newly installed local agent no longer appears in a separate trailing "??" group after remote devices.

## [1.7.87] - 2026-12-28

### Fixed
- Speed up local CosyVoice2 on CPU/Android by running the shipped flow decoder estimator with ONNX Runtime and using 5 flow steps by default; also cap PyTorch threads for the CosyVoice worker to reduce contention and heat.

## [1.7.86] - 2026-12-28

### Added
- Bundled CosyVoice2 inference code (with minimal pure-Python Qwen2/tokenizer/audio helpers and bundled reference voice prompts) so local CosyVoice works without cloning the upstream repo or installing Rust-only tokenizer dependencies; CosyVoice voices are listed again once the runtime probe succeeds.
- Android/Termux installs the additional pure-Python CosyVoice dependencies and `diffusers` without its native optional dependencies.

## [1.7.85] - 2026-12-28

### Fixed
- The realtime call voice dropdown now treats the default voice configured in Voice Models as its default option (labelled with that voice) and selects it when the call is using the configured default; picking the default option resolves back to the user's configured default voice.

## [1.7.84] - 2026-12-28

### Fixed
- Realtime call voice selection now takes effect immediately and applies to the next spoken reply: voices that cannot run (CosyVoice without its Python runtime) are no longer listed, stale/invalid provider-voice pairs are normalized to a valid voice, the personal voice picker filters by the selected provider, and the call dropdown updates optimistically while the server persists the new voice.

## [1.7.83] - 2026-12-28

### Fixed
- Local SenseVoice recognition on Android/Termux: install the FunASR/librosa engines with `--no-deps` plus their Android-compatible runtime dependencies, add a pure-Python SentencePiece fallback (`sentencepiece_fallback.py`) so SenseVoice decodes with the model's `tokens.json`, and stop requesting remote model code during local loading.

## [1.7.82] - 2026-12-28

### Fixed
- Pi and Codex agents now use the selected Nexus LLM provider/model even when the host CLI has its own global provider config: Pi runs with an isolated agent dir (`models.json`/`settings.json`) advertising the Nexus provider, and Codex runs with an isolated `CODEX_HOME` whose `config.toml` points at the Nexus provider via the Responses API.

## [1.7.81] - 2026-12-28

### Changed
- Voice local runtime dependencies are now selected per operating system (`requirements-windows/linux/macos/android.txt`): Windows/Linux/macOS use the desktop requirements via the domestic Tsinghua PyPI mirror; Android/Termux installs native packages (numpy, scipy, torch, torchaudio, ctranslate2, onnxruntime, cryptography) from the domestic Tsinghua Termux mirror and only Android-compatible pip packages.
- Voice model downloads now use direct domestic mirrors (ModelScope primary, hf-mirror fallback) via Python stdlib HTTP, independent of inference dependencies, so model downloads work on every OS including Android/Termux; progress is reported in the job status.
- Termux apt sources are automatically switched to the domestic Tsinghua mirror when needed.

## [1.7.80] - 2026-12-27

### Added
- Voice settings (???? ? ????): added ?????????????????? below ???????, default 3 minutes (0 disables); stored per user (`realtimeIdleMinutes`) and used by realtime call idle timeout checks.

## [1.7.79] - 2026-12-27

### Changed
- Workspace file manager: added a separator line between the ??? toolbar (breadcrumb + 4 buttons) and the file list, centered in the gap with balanced spacing above and below.

## [1.7.78] - 2026-12-27

### Changed
- Workspace file manager: increased the spacing between the ??? toolbar (breadcrumb + 4 buttons) and the file list below so it is less cramped.

## [1.7.77] - 2026-12-27

### Fixed
- File manager: reduced the excessive vertical gap between the three tabs (????? / ???? / ????) and the content below.

## [1.7.76] - 2026-12-27

### Changed
- ???? and ???? now reuse the exact workspace file layout and edit/preview panel code (`files-layout` / `files-list-card` / `FileContentPanel`): panel hidden with no reserved space until a file is clicked, half-height panel on desktop, close icon, and full-width list when closed.

## [1.7.75] - 2026-12-27

### Fixed
- File manager: when no file is selected the workspace list now fills the full available width and height on both desktop and mobile (no space reserved for the hidden edit/preview panel).

## [1.7.74] - 2026-12-27

### Changed
- File manager: the edit/preview panel is hidden by default and only appears after clicking a file; added a close (?) icon to the right of the file name in the panel header to close the panel and reclaim the space (workspace, local and device files).

## [1.7.73] - 2026-12-27

### Changed
- Workspace file manager: the ??? breadcrumb and the four toolbar buttons (???? / ????? / ?? / ??) are now on the same line.

## [1.7.72] - 2026-12-27

### Changed
- Workspace file manager: the edit/preview panel height is reduced to half of its previous height on desktop (fullscreen still covers the whole viewport).

## [1.7.71] - 2026-12-27

### Changed
- File manager: the file edit/preview panel is now hidden until a file is clicked in workspace, local and device views; the file list expands to full width while nothing is selected.

## [1.7.70] - 2026-12-27

### Changed
- Extracted the workspace file viewing/editing panel into a shared `FileContentPanel` and reused it for ???? and ????: preview (web pages), share link, download, save, fullscreen and text/non-text previews now behave consistently.
- Added share support for local host files (`POST /api/v1/fs/share`, `GET /api/v1/share/host-file/:token`) and remote device files (`POST /api/v1/federation/devices/:id/fs/share`, `GET /api/v1/share/remote-file/:token`), both served with sandbox CSP for HTML.

## [1.7.69] - 2026-12-27

### Fixed
- File manager local vs remote views: keyed HostFilesView by mode and rewrote device/root loading so ???? always shows the local filesystem and ???? always shows the selected remote device (no state leaking between tabs).
- Workspace file listing is now complete: directories previously hidden (e.g. `.venv_map`, `node_modules`, `.git`, `.nexus`) are shown in workspace file management.

## [1.7.68] - 2026-12-27

### Changed
- File manager rows now show the file/folder date as small text under the name on mobile, and use compact icon buttons (download / rename / delete) instead of text buttons.

## [1.7.67] - 2026-12-27

### Changed
- Workspace file manager rows now include a Rename button (?? / ??? / ??).
- Mobile file manager rows keep the file/folder name and the three action buttons (download, rename, delete) on a single line.

## [1.7.66] - 2026-12-27

### Added
- File manager list rows now have a Download button to the left of Delete (workspace, local host and remote device files). Folders are packaged and downloaded as ZIP archives.
- Download endpoints: `GET /api/v1/files/download` (workspace), `GET /api/v1/fs/download` (local host), `GET /api/v1/peer/fs/archive` + `/api/v1/federation/devices/:id/fs/archive` (remote device), with in-memory ZIP writer and size limits.

## [1.7.65] - 2026-12-27

### Added
- File manager content panel now has a Fullscreen button (and Esc to exit), available for workspace files and local/device files.

### Fixed
- Mobile file manager: the content preview/editor panel and the ???? / ???? pages can scroll vertically again.

## [1.7.64] - 2026-12-27

### Fixed
- File manager top tabs now show proper labels (????? / ???? / ????) instead of question marks.
- Workspace web files (`.html`/`.htm`/`.xhtml`): clicking one now provides Preview and Share buttons; Preview renders the page in a sandboxed iframe, Share generates an anonymous read-only link (copied to clipboard) served with a sandbox CSP header. Sharing can be revoked via DELETE `/api/v1/files/share`.

### Added
- Workspace file share API (`POST/DELETE /api/v1/files/share`, anonymous `GET /api/v1/share/file/:token`) and integration test coverage in `phase29`.

## [1.7.63] - 2026-12-27

### Fixed
- Realtime calls: while an agent is replying (active turn, streaming, TTS playback, or an active agent run on the call's chat/group), the time no longer counts toward the idle timeout; the call's last-activity timestamp is refreshed during the reply.

## [1.7.62] - 2026-12-27

### Changed
- Chat session list: the blue blinking running indicator now appears to the left of the agent name instead of beside the session title.

## [1.7.61] - 2026-12-27

### Changed
- Appended messages in single chat and group chat no longer abort the running task: the current task finishes and keeps its reply, then the appended message(s) run immediately with the completed conversation as context, so both the previous task and the appended task complete in order. Applies to all adapters (legacy `steer` config no longer aborts) and external group messages.
- Updated the appended-message indicator to ?????????????????? in chat and group chat.

### Added
- Updated `phase2` and `phase29` integration tests to assert both tasks complete in order with no cancelled/aborted replies.

## [1.7.60] - 2026-12-27

### Fixed
- Chat and group steering now merges the appended message with the previously sent message(s) as combined context and shows only the combined reply: the superseded partial assistant reply is hidden (not left as an aborted/cancelled bubble), while both user messages stay visible and are answered together.

## [1.7.59] - 2026-12-27

### Changed
- Single chat and group chat now steer a running agent instead of queueing new messages: sending while a run is active aborts the current run and immediately restarts with the new message merged into the context, so the agent answers both together. This applies to all agent adapters (ignoring legacy `steer: false`) and to external group messages.
- Group chat keeps the earlier unfinished message in the prompt when shared context is disabled, and superseded realtime/steered runs no longer drain legacy queues or race with the replacement run.
- Realtime calls keep interrupting the active turn and starting a separate new turn for each utterance (no stream-appending of messages within the same turn).

### Added
- Integration test `tests/phase29.integration.test.mjs` for single-chat and group-chat steering with combined context.

## [1.7.58] - 2026-12-27

### Fixed
- Chat/group TTS playback no longer fails with "play() can only be initiated by a user gesture": the audio context is now unlocked synchronously in the speaker click handler, and synthesized audio is decoded and played through Web Audio after synthesis, keeping pause/resume behavior.

## [1.7.57] - 2026-12-27

### Changed
- Chat session list: archived sessions are now shown at the end of the same list as all other sessions (with the archived tag and unarchive action) instead of a separate archived view.

## [1.7.56] - 2026-12-27

### Fixed
- Voice settings: the personal default voice/sound selector is now a real grouped dropdown (Edge TTS / OpenAI-compatible / CosyVoice) instead of a datalist input that required clearing the current value before picking another voice.

## [1.7.55] - 2026-12-27

### Added
- Three-tier access model (`system` / `admin` / `user`): system administrator (`superadmin`), administrator (`admin`) and user (`user`); admins can now manage admin-level modules (agents, channels, voice/TTS config, plugins) while superadmin retains system settings, users/roles, system plugins and global providers.
- Full Skills, MCP Servers and Memory modules: CRUD APIs, scope/owner visibility with per-user grants, SKILL.md files under `data/skills`, encrypted MCP env/headers with masked reads, MCP stdio/HTTP connection test + tool listing, and runtime prompt injection of visible skills/memories/MCP catalog into agent runs.
- Plugin tiers: built-in catalog classified as system/admin, external plugins carry `scope` (admin-installable, superadmin system), per-user plugin preferences (`/api/v1/plugins/mine`), admin audit log view excludes superadmin actions.
- Host filesystem access: admins can browse/read/write/upload/move/delete all local files except the protected Nexus installation directory; superadmins can access all local files and all paired Federation devices' files via authenticated peer FS routes (`/api/v1/peer/fs/*`), with audit logging and a new Files page (工作区文件 / 本机文件 / 设备文件) plus Settings tabs for Skills, MCP and Memory.
- Integration test `tests/phase28.integration.test.mjs` covering scopes, grants, MCP test, runtime injection, plugin scopes, host FS protection and audit visibility.

## [1.7.54] - 2026-12-26

### Added
- Server 8 public endpoint `https://82.157.11.229:8098/` now also uses the trusted Let's Encrypt IP certificate (SAN `IP:82.157.11.229`), so both HTTP and HTTPS open in WeChat/browsers. `scripts/renew-public-tls.py` now deploys renewed certificates to both the local gateway (8090) and server 8 (8098), normalizes server 8's gateway loop to one instance, and restarts it only when the certificate changed.

## [1.7.53] - 2026-12-26

### Added
- `scripts/renew-public-tls.py`: renews the Let's Encrypt IP certificate (`shortlived` profile) for the public endpoint `https://82.157.11.229:8090` via HTTP-01 on server 1 (10.144.144.1) over SSH key auth, deploys it to `data/tls/le-*.pem`, and restarts the local gateway only when the certificate changes. Scheduled daily as Windows task `NexusTlsRenew` (03:30).
- Public endpoint now serves a trusted Let's Encrypt certificate with SAN `IP:82.157.11.229`, so both `http://82.157.11.229:8090/` and `https://82.157.11.229:8090/` work in browsers/WeChat (previously HTTPS used a self-signed certificate rejected by WeChat).

## [1.7.52] - 2026-12-26

### Changed
- Workspace file management and `#` file pickers now sort files by modification time, newest first, so newly generated/modified files appear at the top. Directory entries are also ordered by newest mtime (with name tie-breaker).

## [1.7.51] - 2026-12-26

### Changed
- Chat/group response speed optimizations:
  - Single-chat and group-chat stream deltas are batched server-side (50 ms / 256 chars) and client-side (50 ms flush), dramatically reducing SQLite `chat_events` writes and SSE frames; single chat now emits batched `text_delta`/`thinking_delta` instead of one DB insert per token.
  - Pre-run workspace snapshots now run concurrently with the agent instead of blocking first token (single chat), and group runs share one pre-run snapshot across all agents instead of serializing a snapshot per agent.
  - Context trimming: single-chat history loads only the latest messages with a 16k-char total budget (4k per message, max 24), file context is capped at 16k chars, and group shared history/file context is capped at 8k/12k chars and correctly loads the latest 50 messages.
  - Frontend: live streaming updates are throttled; message rows are memoized so old messages are not re-rendered per token; `run_end` no longer refetches session detail, rollbacks, workspace files and session list every run (chat/group rely on SSE `message` events and merge generated files locally; group reconnects reload detail to catch up).

## [1.7.50] - 2026-12-26

### Fixed
- WeChat media rendering for generated files: fixed native voice-message sending (`uploadvoice` response parses `BaseResponse` from field 10; failed audio now falls back to a file message), raised the bridge `/send-file` body limit from 1 MB to 45 MB and Nexus forwarding limit to 20 MB so larger images/videos/audio are not dropped, and Markdown links/images in replies now forward referenced workspace files (e.g. reused `sine.png`) to WeChat even when the file was not modified in that run.

## [1.7.49] - 2026-12-26

### Fixed
- Private WeChat messages never trigger Nexus agents or auto-replies under the "direct" binding — including the user's own outgoing messages sent from the phone (File Transfer Helper / friend chats). They are only recorded in the bound Nexus group. Agents reply only in bound WeChat group chats. (Supersedes the partial fix in v1.7.48.)

## [1.7.48] - 2026-12-26

### Fixed
- Private WeChat messages sent by other people to the logged-in account no longer trigger Nexus agents or auto-replies under the "direct" binding; they are only recorded in the bound Nexus group. Bound group chats still reply normally (including @-mentions), and the user's own outgoing private messages (e.g. File Transfer Helper) still work as direct input.

## [1.7.47] - 2026-12-26

### Fixed
- Single-chat speaker button returned `internal server error` when the user's TTS provider was set to `cosyvoice` but CosyVoice was not installed/downloaded. Synthesis now falls back to edge-tts (with Baidu fallback) when the local CosyVoice engine is unavailable, and unexpected TTS errors are returned as structured JSON errors instead of a generic 500.

## [1.7.46] - 2026-12-26

### Fixed
- Prime Agent stuck on "等待智能体响应" in group chats when its model context overflows (e.g. the 32k local `deepseek-v4-pro-4b` model): group shared history is now capped (8k chars, newest first) instead of up to 100k chars, Prime Agent's failed overflow-compaction process is stopped instead of hanging, and Nexus retries once with a fresh native session (clearing the stale overflowing session id).

## [1.7.45] - 2026-12-26

### Fixed
- WeChat bridge official-account filter: `gh_*` accounts were mistakenly treated as normal contacts, so their broadcasts still entered the Nexus group; `gh_` prefix and `verify_flag & 8` are now both filtered. Group-announcement echo messages also no longer trigger agents.

### Added
- Files and images sent into a bound WeChat group are downloaded by the bridge (`attachment`) and saved into the group owner's workspace as message file blocks, so Nexus agents can detect and read their contents. Files sent from the user's phone in the WeChat group trigger the group's agents like text messages.

## [1.7.44] - 2026-12-26

### Added
- WeChat group member roster: binding/entering a WeChat group now posts a member list (Nexus agents and user members) and pins it as the WeChat group announcement (群公告). Adding or removing an agent/user member in Nexus refreshes the announcement and posts an update in the WeChat group.
- `@成员名` selection works for both agents and Nexus user members in WeChat: `@智能体名` runs only that agent, `@用户名` addresses that user without triggering agents, and no `@` triggers all agents per the Nexus group mode.
- Messages sent by Nexus user members in the group are now mirrored to the bound WeChat group with a `[用户名] ` prefix (agent replies keep `[智能体名] `).

## [1.7.43] - 2026-12-26

### Fixed
- Personal WeChat direct binding no longer forwards official-account / service-account broadcasts (e.g. 人民日报, 央视新闻, 人民网, 河北交通广播, 沈阳故宫博物院) into the Nexus group. Official accounts are detected by `verify_flag & 8` or the `gh_` prefix, so they are not added as Nexus group members; existing stray official-account contacts/members and placeholder messages were cleaned from the bound group.

## [1.7.42] - 2026-12-26

### Added
- WeChat group ↔ Nexus group interaction improvements: agent replies always carry an `[智能体名] ` prefix so members are identifiable in WeChat; binding/entering a same-name WeChat group posts a welcome message listing the group's agents and how to `@智能体名` to address a specific agent.
- Generated files from Nexus agents are forwarded to WeChat (as WeChat file messages), and image files are uploaded as native WeChat image messages (CGI `uploadmsgimg`) so they render inline in the chat.

## [1.7.41] - 2026-12-26

### Added
- "进入同名微信群" in the personal WeChat channel: pick a Nexus group and the bridge automatically finds or creates a WeChat group with the same name (face-to-face group creation + rename) and binds it to the Nexus group. Messages sent in that WeChat group from the user's phone (outgoing, including a self-only group) or from other members (@ the account) trigger the Nexus group's agents and replies are posted back into the same WeChat group.
- WeChat group list (`rooms` command) now lists recent groups with their names (from contacts/getcontact) and groups created by Nexus first.

## [1.7.40] - 2026-12-26

### Added
- Personal WeChat channel can bind directly to a Nexus group chat without selecting a WeChat group ("直接进入 Nexus 群"): private WeChat conversations (文件传输助手 or any friend chat, including messages sent from the user's phone) are routed into the bound Nexus group and agent replies go back to the same WeChat conversation.
- WeChat bridge switched from WeChatFerry/WeChat 3.9 (rejected by WeChat servers as too old) to the native tablet/iPad protocol via `kevmo314/wechat-cli` (QR login, group/private message sync, send text); `directory` command added to list contacts and group names.

## [1.7.39] - 2026-12-26

### Fixed
- WeChat QR login image in channel settings was clipped on the right/bottom on displays with DPI scaling (e.g. 150%): the bridge's login-window capture is now DPI-aware and captures the full window in physical pixels (420×570 at 150% instead of a clipped 280×380).

## [1.7.38] - 2026-12-26

### Added
- Channel settings: personal WeChat (`wechat`) channel type with QR-code login, login status, logout, WeChat group list and binding to Nexus group chats. A Windows bridge process (`tools/wechat-bridge/`, WeChatFerry + WeChat 3.9.12.51) runs on the local machine and is shared by local and 8号 Nexus.
- WeChat group → Nexus group: messages appear as `channel_contact` members. Native @ of the logged-in WeChat account triggers all agents per group mode; plain-text `@agent` mentions trigger only that agent; other messages are recorded without a reply. Non-text messages are recorded as placeholders (`[图片]` etc.) without triggering.
- Nexus → WeChat: only completed agent text replies are forwarded (Markdown stripped to plain text, `[agent name] ` prefix when the group has multiple agents, replies split into ~1500-character chunks). Human Nexus messages, errors and files are not forwarded.
- Channel settings improvements: enable/disable, edit name/config, remove bindings, copyable webhook URL, auto-generated webhook token for WeChat channels.

## [1.7.37] - 2026-12-26

### Fixed
- Gateway crash during realtime calls when a local speech recognition / synthesis worker exited while a request was being sent to it (`write EPIPE` raised as an unhandled `error` event, taking the whole gateway down). A broken worker pipe now fails only that request, stops the unusable worker and starts a fresh one for the next request. Covered by a new regression test.

## [1.7.36] - 2026-12-25

### Added
- Group calls support two or more people without an agent. Online members can accept an invitation from any page. Live microphone audio and timestamped camera frames share the call WebSocket. Human-only calls skip transcription and agent processing.

## [1.7.35] - 2026-12-25

### Fixed
- Noise-triggered false recognition and false barge-in during continuous single/group calls:
  - Barge-in while the agent is speaking now only ducks playback; audio is cut only after ASR confirms real speech (new turn starts). Rejected noise resumes playback at full volume. The client no longer sends an immediate server-side barge.
  - Utterances with too few voiced (periodic) frames are dropped client-side as noise bursts and raise the adaptive noise floor; ASR-rejected noise (`noise_ignored`) also raises the noise floor.
  - Higher noise-relative threshold and one extra confirmation frame for barge-in while replying.
  - Server rejects filler-only / single repeated syllable / common hallucination transcripts (e.g. `嗯`, `啊啊`, `hmm`, `you`) and single characters outside a short command whitelist.

## [1.7.34] - 2026-12-25

### Added
- Distinct completion cue after each agent voice reply ends (single chat and each group agent reply): a two-note descending triangle chime (`dong-da`), clearly different from the existing single high recognition-finished `ding`; plays once per reply after its audio playback completes naturally, and is skipped on barge-in/stop/cancel.

## [1.7.33] - 2026-12-25

### Fixed
- Prime Agent error "No session found matching '…'" (missing native session id left by a failed run or deleted session): recovery now also detects missing sessions and retries with a fresh session in the current workspace, persisting the new id; cleared the current group's stale Prime Agent session config.
- Call hangup now releases the microphone immediately and closes the call UI right away without waiting for the network end/leave request; the request is sent fire-and-forget with `keepalive` (applies to group and single calls).

## [1.7.32] - 2026-12-25

### Added
- Call header hint left of the hangup button now shows the agent currently speaking (`正在语音回复：AgentName`).
- The reply bubble of the currently speaking agent shows a small animated speaker icon next to the agent name; applies to group calls and single-chat voice calls.

## [1.7.31] - 2026-12-25

### Fixed
- Prime Agent in group chat failed with "session ... belongs to a different project" when the stored native session was created in another workspace (e.g. copied from direct chat); Prime Agent now detects this error and retries with a fresh session in the current project, persisting the new session id.

## [1.7.30] - 2026-12-25

### Added
- Group realtime voice/video calls now run all group member agents in the group's configured mode (sequential or parallel) instead of requiring one selected agent; group call UI starts directly without an agent picker.
- Group calls speak TTS in the actual reply order (member order for sequential, completion order for parallel), show each agent's reply separately in the call transcript, and support barge-in interruption of all active agents like single chat.
- Multi-user group calls: other group members can join the same call with their own microphone/camera, their speech becomes a group turn with speaker names, and participant voice audio and camera frames are relayed to other participants.

### Fixed
- Realtime per-user utterance sequence and pending camera frame keys so multiple participants do not drop each other's voice inputs or mix up frames.

## [1.7.29] - 2026-12-25

### Fixed
- Continuous call stutter: adaptive longer later TTS chunks, client parallel pre-decoding of audio chunks, playback end fallback timeout.
- Placeholder flash without reply: no early interrupt while agent is thinking; server no longer interrupts before ASR; error bubbles retained; noise_ignored restores stage.
- Longer silence thresholds (260/380/520ms); seq latest-wins test added.

## [1.7.28] - 2026-12-24

### Changed
- Consecutive voice inputs: utterance seq tracking (latest wins, stale ASR dropped), immediate interrupt on newer utterance arrival, AbortSignal cancellation of in-flight TTS (edge-tts child/HTTP).

## [1.7.27] - 2026-12-24

### Changed
- Realtime call transcript uses the same RichText markdown renderer as chat for user/assistant bubbles.

## [1.7.26] - 2026-12-24

### Added
- Per-user voice recognition sensitivity slider (0-100, default 50) persisted as `voiceSensitivity` and applied to VAD thresholds, periodicity/spectral gates, probe/onset confirmation frames and audibility threshold during calls; default 50 matches previous behavior.

## [1.7.25] - 2026-12-24

### Fixed
- Remote TTS without internet/DNS: LAN Clash proxy forwarder script + guard, server 8 Edge TTS proxy configured to local LAN forwarder; verified synthesis.

## [1.7.24] - 2026-12-24

### Fixed
- Remote agents stuck on "等待智能体响应": default agents now use reachable provider/model; local agents switched off slow free model; generic LLM agent provider configured.
- Reply speed: earlier TTS clause splitting, 4-way TTS concurrency, shorter silence thresholds.

## [1.7.23] - 2026-12-24

### Fixed
- Hangup now releases microphone immediately (stop mic tracks/disconnect source before cleanup/network) and cleanup disconnects mic/recording nodes and closes AudioContext.
- Barge-in sensitivity: lower periodicity/spectral thresholds, capped echo gate with bounded echo-factor learning, decaying onset frame counter, 300ms probe, 6-frame echo calibration, capped/faster-decaying noise floor.

## [1.7.22] - 2026-12-24

### Added
- Short "ding" Web Audio cue (~0.13s, C6) when a new turn starts (human voice recognized, agent begins working), non-blocking so TTS reply starts immediately.

## [1.7.21] - 2026-12-24

### Added
- Screen Wake Lock during calls (auto acquire/reacquire on visibility, release on end), screen-awake control button and unsupported/failed notices.
- WebSocket 20s heartbeat + auto reconnect with turn resync; resume AudioContext and reconnect on visibility; mobile pagehide no longer ends calls.
- Browser physical screen-off limit documented: native app required for true locked-screen background operation.

## [1.7.20] - 2026-12-24

### Fixed
- Ambient-noise false barge-in on mobile: added pitch autocorrelation periodicity check for onset detection, probe confirmation requires >=2 periodic voiced frames and rejects persistent aperiodic noise (raising noise floor), tightened reply-time spectral gate, and locked utterance audibility baseline at onset.

## [1.7.19] - 2026-12-24

### Fixed
- Mobile echo-tail handling: 6-frame onset confirmation while playback tail is active, and silent-probe confirmation is used on mobile even before calibration completes.

## [1.7.18] - 2026-12-24

### Fixed
- Mobile self-interruption: rolling-max output reference for echo gate (covers latency/pauses/tail), mobile-only silent duck probe to confirm human voice vs echo before barging, echo coefficient update on false probe, and 0.7s pre-roll.

## [1.7.17] - 2026-12-24

### Fixed
- Tool agents (OpenCode etc.) speaking chain-of-thought: OpenCode CLI now uses `--thinking` to keep reasoning in separate events; realtime tool-agent speech strips leaked English meta-reasoning paragraphs and `<think>` blocks before TTS.

## [1.7.16] - 2026-12-24

### Fixed
- Mobile self-interruption during assistant TTS: added output-analyser echo gating that calibrates mic/output echo ratio and raises the reply-time onset threshold to expected echo × 1.35, while keeping low thresholds when AEC cancels echo; fallback getUserMedia constraints retain echoCancellation/noiseSuppression/autoGainControl.

## [1.7.15] - 2026-12-23

### Fixed
- Unhandled `ECONNRESET` on aborted client connections (TLS multiplexer raw socket lacking an `error` listener, plus HTTP/HTTPS clientError and request/response stream error handling) that crashed the gateway and made login impossible.

## [1.7.14] - 2026-12-23

### Fixed
- Edge TTS connectivity resets on servers: added Baidu Translate TTS HTTPS fallback (chunked for long text, MP3 output) when all Edge TTS attempts fail; voice replies no longer fail during network resets.
- Skip EMPTY_SPEECH fragments silently in realtime TTS and skip punctuation-only trailing buffers instead of showing TTS_FAILED warnings.

## [1.7.13] - 2026-12-23

### Fixed
- More reliable barge-in: lower adaptive threshold and relaxed spectral gate during replies; audible/silence detection aligned with onset sensitivity so quiet speech is not cut off; `audioPlayingRef` no longer clears between queued chunks; `turn_end`/`status idle` keep stage `speaking` while audio remains; barge marks all active/playing/queued turn ids ignored.
- Model directories with a non-empty `._____temp`/`.nexus-download` temp folder are reported as not downloaded.

## [1.7.12] - 2026-12-23

### Changed
- Realtime barge-in: client VAD polls every 50ms with lower spectral smoothing, freezes noise-floor adaptation while the assistant is replying (no inflated threshold), and triggers on strong human voice in 1 frame (~50ms); old playback is stopped/discarded and `barge` is sent immediately.
- `interruptActiveTurn` now finalizes the aborted turn immediately (cancel TTS, mark aborted) instead of waiting up to 10s for the old agent process; `chat.sendRealtimeMessage` / `groups.sendRealtimeMessage` abort and supersede the previous run so the next utterance starts without `RUN_IN_PROGRESS`.
- Stale events from aborted runs are filtered by runId in realtime; group chat events now include `runId`; runTurn checks aborted state after async ASR/vision steps.
- Silence thresholds shortened to ~300ms during replies, 320ms voice mode, 500ms with camera.
- Extended phase25 integration test for barge → immediate new turn with old turn aborted and isolated.

## [1.7.11] - 2026-12-23

### Fixed
- Edge TTS now ignores unreachable configured proxies (direct fallback), resolves the executable from the managed venv or `python -m edge_tts` when missing from PATH, and retries direct if a proxied attempt fails; non-Windows hosts no longer default to a Windows-only local proxy.
- Model downloads skip unreachable proxies, auto-provision the managed Python venv before downloading, and hidden temp folders (`._____temp`) no longer count as a downloaded model.
- Local voice runtime auto-installs requirements on first download/transcription/synthesis (selecting a base Python that already ships torch/modelscope when available) and includes `edge-tts` in requirements.
- Settings UI displays runtime readiness/Python path; TTS preview shows busy state and parsed error messages; STT test shows clearer runtime/model errors.

## [1.7.10] - 2026-12-23

### Fixed
- Edge TTS `IncompleteAudio`/WebSocket close 1006 errors: each synthesis attempt set is retried in two rounds with backoff and fallback voices (including symbol-stripped retry).
- Immediate barge-in during an active reply: spectral human-voice onset stops local playback and sends `barge` after 2 frames (~120ms), VAD polling 60ms; silence thresholds shortened to 250ms during replies (350ms voice mode, 600ms video mode).

## [1.7.9] - 2026-12-23

### Changed
- Local ASR workers are pre-warmed in the background at gateway startup, after model download completion and when saving ASR preferences, eliminating cold-start delays (SenseVoice first load can take tens of seconds otherwise).
- Local ASR preference defaults to downloaded SenseVoice when available, else Faster Whisper; voice-mode silence threshold reduced to ~400ms (650ms with camera) and VAD onset requires 3 frames instead of 4 for faster utterance submission.
- During an active reply, high-confidence human-voice onset sends an early `barge` signal over WebSocket (or HTTP fallback) so old TTS playback is cancelled and the old Agent run aborted during user speech, before ASR finishes; silence threshold during replies drops to ~300ms and pre-roll is 0.35s.
- Realtime TTS concurrency increased to 3 parallel synthesis jobs with ordered playback.

## [1.7.8] - 2026-12-23

### Fixed
- Selecting SenseVoice while `localAsrModel` still pointed at a faster-whisper model no longer spawns the SenseVoice worker against the wrong directory: local model ids are validated against the selected engine and fallback to `sensevoice-small` / `faster-whisper-small`; missing local ASR models auto-start downloading; SenseVoice worker explicitly runs with `device="cpu"` and `kaldi-native-fbank` is included in the Python requirements so FunASR feature extraction works.
- Voice settings STT test now uses the current form selections (provider, local engine/model, language) via query params without saving first, shows recording state/timer, supports stopping or uploading an audio file, and reports provider/model/latency/errors clearly.
- Realtime calls start with camera off by default (audio-only permission) and only request/enable the camera when the user clicks "开启摄像头".

## [1.7.7] - 2026-12-23

### Changed
- Realtime VAD now rejects non-human noise using spectral voice-band (100–4000Hz) energy ratio, spectral flatness, adaptive background noise floor and sustained-frame confirmation; microphone capture uses a 1024-point FFT.
- Utterance handling now transcribes first and only interrupts the active Agent run when the ASR text is meaningful human speech; empty/noise/hallucination outputs emit `noise_ignored`, leave the current reply running, and restore ducked playback volume.
- When speech is detected during agent playback, local output is ducked to 15% instead of immediately aborting; confirmed speech cancels old audio and starts a new turn.

## [1.7.6] - 2026-12-23

### Changed
- Removed the `.call-entry-bar` top info row from ChatView and GroupView (realtime voice/video status/enter-call row).
- The call action now sits to the right of Send in both direct chat and group chat, labeled "通话"; it starts a call, opens an active call, or opens the group agent picker as appropriate.

## [1.7.5] - 2026-12-23

### Changed
- Realtime call transcript panel auto-scrolls to the bottom whenever turns, streaming assistant deltas, warnings, status or layout change so the latest subtitle content is always visible.
- Clicking Hang Up stops media immediately, ends the call in the background and closes the call panel, returning directly to the main chat/group view instead of showing an ended dialog.

## [1.7.4] - 2026-12-23

### Fixed
- Intermittent `edge-tts` `NoAudioReceived`/empty-audio errors: edge-tts input normalization (℃/℉/units), retry with fallback voice, symbol-stripped retry, and rejection of symbol-only chunks; `<think>`/`<thinking>` blocks are stripped from spoken text.
- Tool-using agents (OpenCode, WorkBuddy, Claude, Codex, etc.) reading process narration aloud: pre-tool text is buffered/discarded, tool start cancels pending TTS (`audio_cancel`), and only text after tool completion (or the whole answer when no tool is used) is spoken.
- Traditional Chinese ASR output from faster-whisper/SenseVoice is converted to Simplified Chinese with `zhconv` (added to Python requirements) and a Simplified Chinese initial prompt.
- First word of speech being lost: realtime client now captures continuous mic PCM via ScriptProcessorNode with ~0.5s pre-roll, resamples to 16k mono WAV at utterance end, and sends the complete utterance including pre-speech audio.

## [1.7.3] - 2026-12-23

### Changed
- Realtime call TTS now runs up to two sentence chunks in parallel and emits audio in sequence, reducing total voice latency for multi-sentence replies while preserving playback order; interrupted turns discard pending audio.

## [1.7.2] - 2026-12-23

### Fixed
- TTS 404 (`OpenAI TTS HTTP 404: {"detail":"Not Found"}`) when a provider Base URL already included `/audio/speech`: Base URLs are now normalized when read/saved and before `/audio/speech` or `/audio/transcriptions` requests. Auto TTS selection now respects `defaultProvider` (Edge TTS by default) instead of letting an enabled global OpenAI TTS override it, and realtime calls fall back to Edge TTS if the selected TTS provider fails.
- Faster voice responses: realtime TTS chunks at commas/short phrases so the first audio starts earlier, and non-streaming agent replies are split into short chunks before synthesis. Turning the camera off enters Voice Mode: video capture/frame uploads/vision calls stop, VAD silence threshold drops to ~550ms, and the call panel switches to a compact voice layout.
- Added a "切换摄像头" (Switch Camera) button to the realtime call controls for front/rear camera switching on mobile and cycling multiple cameras on desktop; front camera preview is mirrored and rear preview is not.

## [1.7.1] - 2026-12-23

### Fixed
- Microphone/camera unavailable over plain HTTP (`当前环境无法使用麦克风和摄像头（需要 HTTPS 或 localhost）`): gateway now multiplexes HTTP and HTTPS on the same `NEXUS_PORT` using an auto-generated self-signed certificate stored in `<data>/tls` (SAN includes localhost, hostname, 127.0.0.1, ::1 and all current non-internal machine IPs). Both `http://host:port` and `https://host:port` work simultaneously; `NEXUS_TLS_CERT`/`NEXUS_TLS_KEY` can provide a real certificate, `NEXUS_TLS_HOSTS` adds extra SANs, and `NEXUS_TLS_DISABLED=1` disables HTTPS.
- Realtime call panel detects insecure contexts and shows an explanation with an "打开 HTTPS 地址" link (same host/port with `https://`); WebSocket automatically upgrades to `wss://` over HTTPS, and HTTPS works through TCP port forwarding or an HTTPS reverse proxy without hardcoded addresses.
- Existing HTTP health checks, API tests, browser UI and WebSocket fallback continue to work unchanged on the same port.

## [1.7.0] - 2026-12-23

### Added
- Built-in `@nexus/plugin-realtime` plugin: realtime voice/video calls between browser users and Nexus agents in direct chats and groups (one selected agent per group call). Session/group locking, transcript/artifact persistence, 30-minute call limit and 3-minute idle timeout (admin configurable).
- Same-origin WebSocket transport with HTTP NDJSON streaming fallback; gateway `HttpServer` now supports plugin-registered WebSocket/HTTP upgrades; no WebRTC/TURN dependency; all client URLs use relative paths/current origin so HTTPS reverse proxies and mobile browsers work without hardcoded addresses.
- Browser call panel: VAD hands-free listening, barge-in interruption (aborts agent run and keeps partial text), local camera preview, per-utterance frame upload and "look now", live assistant text + sentence-chunked TTS playback, temporary voice switching, mic/camera/speak controls, call timer/status, recording indicator and private recording downloads.
- Vision understanding follows the called agent's effective Nexus LLM config (user override or provider default), injects frame understanding + workspace frame path into the agent prompt, and degrades with a warning when the model cannot view images.
- Voice Models settings page now visible to all users: personal TTS/STT API configuration (OpenAI-compatible, encrypted keys, personal > admin global > built-in priority), TTS provider/voice, recording toggle, default mic/camera; admin section for global TTS/STT APIs, realtime limits/policy, model directory/proxy/Python path/CosyVoice repo dir.
- Local voice runtime: managed Python venv dependency install, model download/delete for Faster Whisper base/small/medium, SenseVoice and CosyVoice2 via ModelScope with HuggingFace fallback and proxy, persistent local workers, ASR/TTS test endpoints, and per-call adaptive WebM/MP4 recording (camera + mixed mic/TTS audio, private to initiator, default off).
- Integration test `tests/phase25.integration.test.mjs` covering personal STT/TTS APIs, HTTP fallback, WebSocket, vision injection, recording, session lock, group calls and barge-in interruption.

## [1.6.12] - 2026-12-23

### Changed
- LLM provider settings list is now more compact: desktop table rows tightened from ~45px to ~37px, action buttons stay on one line with smaller padding, long Base URLs are truncated with an ellipsis (full URL in tooltip), and row status is compact.
- On narrow screens (<=1240px, including tablets and phones) the provider list automatically becomes compact cards without horizontal scrolling, keeping name, scope/Key, Base URL, default model, model count, and actions readable.

## [1.6.11] - 2026-12-23

### Fixed
- OpenCode adapter: when an agent selects a Nexus LLM provider, spawn `opencode --standalone` with an isolated `OPENCODE_CONFIG_DIR` so `OPENCODE_CONFIG_CONTENT` is honored even when a shared background OpenCode service is running (fixes `Model unavailable: nexus/<model>`).
- WorkBuddy / CodeBuddy adapter: inject `<session cwd>/.codebuddy/models.json` declaring the selected Nexus provider/model as an OpenAI-compatible custom model (`url = <baseUrl>/chat/completions`, `apiKey = ${NEXUS_LLM_API_KEY}`, `supportsToolCall: true`), fixing CodeBuddy rejecting external model IDs.
- Provider connection test now validates both `/models` and a minimal `chat/completions` call against the provider's default/selected model, returning the actual error when the model is unavailable.

## [1.6.10] - 2026-12-23

### Fixed
- Slow/long-waiting agent replies: removed the per-user whole-run workspace lock. Chat sessions and groups now execute in isolated per-session workspaces (mirroring the shared workspace, with virtualenv dirs linked), detect generated files locally, and merge changes back to the user workspace under a short lock. A hung or slow session can no longer block other sessions.
- Remote federation agent calls now use a per-session workspace id instead of sharing one workspace per source device, removing device-wide serialization and cross-session file contamination.
- Snapshot creation, restore and file scans now skip Python virtualenvs (detected by `pyvenv.cfg` or `.venv*`/`venv*` naming), `node_modules`, `.git`, caches and dependency dirs; file hashes are cached by path/size/mtime and generated-file detection uses lightweight metadata scans, cutting per-turn workspace overhead dramatically.
- Startup marks leftover `streaming` chat/group messages as interrupted errors instead of leaving them pending forever.
- Added `phase24` integration test covering fast replies in a virtualenv-heavy workspace and a hung session not blocking another session.

## [1.6.9] - 2026-12-23

### Fixed
- Concurrent sessions sharing a user's workspace no longer cross-attribute generated images/files. `FilesService.withWorkspaceLock` serializes chat runs, group runs, and chat/group rollback/restore per user workspace; `FederationService` serializes remote agent runs per target device so the shared remote federation workspace is not contaminated by overlapping runs.
- Added `phase23` integration test covering overlapping chat sessions and overlapping group/chat runs.

### Changed
- Removed development-stage identifiers from the product: sidebar/login/header Phase labels, plugin list stage column, plugin manifest/health/meta `phase` fields, `NEXUS_PHASE`, and `SettingsPhase2` file name (now `SettingsSections.tsx`).

## [1.6.8] - 2026-12-23

### Added
- Cross-device user management for superadmin: `GET /api/v1/federation/users` aggregates local and connected-device users; remote create/update/delete/agent-grant routes proxy to new peer user endpoints (`/api/v1/peer/users`, `/api/v1/peer/users/:id`, `/api/v1/peer/users/:id/agents`, `/api/v1/peer/all-agents`).
- The user list now shows a leading "设备名称" column and supports choosing the target device when creating a user.

### Fixed
- Agent permission assignment modal: long remote agent IDs no longer shrink the checkbox out of view; checkbox size is fixed, text/IDs wrap, and the row layout stays usable on narrow mobile screens.
- Added integration assertions that superadmin can directly assign federation remote proxy agents to normal users, that admin-level users can see and assign manually added remote agents to normal users, and that superadmin can list/create/update/grant/delete users on a connected remote device.

## [1.6.7] - 2026-12-23

### Fixed
- Device federation list accumulated stale offline devices: embedded relay now expires devices after 120s without heartbeat (configurable via `NEXUS_RELAY_DEVICE_TTL_MS`), and local sync uses the relay's `lastSeen` then deletes expired relay devices and their proxy agents/providers instead of keeping them offline forever.
- Integration tests now set `NEXUS_RELAY_URL: ""` so test gateways do not register to the production relay and add ghost devices.
- Added `phase22` test covering relay TTL expiry and local stale-device removal.

## [1.6.6] - 2026-12-22

### Fixed
- Claude Code adapter: when a Nexus LLM provider is configured and the CLI produces no text (some restored/wrapped Claude builds ignore the custom Anthropic base URL), fall back to a direct OpenAI-compatible call through that Nexus provider instead of returning an empty message.

## [1.6.5] - 2026-12-22

### Fixed
- Claude Code adapter: when an agent has a Nexus LLM provider selected, spawn with `ANTHROPIC_BASE_URL` pointed at a local Nexus Anthropic-compatible bridge (`POST /api/v1/agent-llm/anthropic/v1/messages`) keyed by a per-run token; bridge translates to OpenAI chat completions (stream + non-stream), so remote CLI account/model issues no longer block replies.
- OpenCode adapter: when an agent has a Nexus LLM provider selected, inject `OPENCODE_CONFIG_CONTENT` with a temporary `nexus` OpenAI-compatible provider and pass `--model nexus/<model>`.
- OpenCode/Claude adapters now parse runtime error events/results into explicit errors instead of blank/exit-code replies.
- Added `phase21` integration test with fake Claude/OpenCode CLIs and mock OpenAI server.

## [1.6.4] - 2026-12-22

### Added
- Federation syncs device-owned global (`scope='system'`, non-federated) LLM providers with decrypted API keys via trusted peer endpoint `GET /api/v1/peer/global-providers`; mirrors stored in local `llm_providers` with `federation_device_id` (new migration) and re-encrypted with each device's master key.
- Provider updates (models/base URL/API key/enabled) and deletions propagate; removed devices drop mirrored providers; `LlmModelSelect` labels mirrored providers with source device.
- Phase20 now runs a real cross-device agent through a synced global provider (mock OpenAI-compatible server + API key auth), verifies disable/delete sync.

## [1.6.3] - 2026-12-22

### Fixed
- `CompactSelect` global scroll listener no longer closes the open menu when the scroll target is the menu itself; added `-webkit-overflow-scrolling: touch` and `touch-action: pan-y` so mobile users can scroll through long agent lists.

## [1.6.2] - 2026-12-22

### Added
- Built-in relay endpoints in the federation plugin (`/health`, `/relay/health`, `/api/register`, `/api/heartbeat`, `/api/devices`, `/api/forward`, `/api/inbox`) so any Nexus instance can serve as a relay hub (in-memory, no persistence), including deployments behind a public reverse proxy/NAT.
- Automatic cleanup of inactive LAN-discovered devices older than 60s.

### Changed
- Default relay URL changed to `http://82.157.11.229:8090/`.

## [1.6.1] - 2026-12-22

### Fixed
- Federation LAN discovery prefers 10.x/172.16-31 addresses over 192.168 and no longer overwrites manually/relay-registered device addresses.
- Remote run workspace sync only uploads files referenced by the trigger message (`AgentRunInput.syncFiles`) and chunks/batches uploads under 4MB; fixed real cross-machine timeout caused by syncing whole workspaces.
- `peerFsPush` supports append chunks; direct peer calls use a 20s timeout and surface the real direct error when relay fallback also fails.

## [1.6.0] - 2026-12-22

### Added
- `apps/relay`: in-memory WebSocket + HTTP relay (device register/heartbeat/discovery, encrypted envelope forwarding); default configurable relay URL.
- `@nexus/plugin-federation`: device identity/keypair/token, relay discovery, LAN UDP discovery, direct HTTP P2P fallback, encrypted/signed relay envelopes, remote agent proxy sync and management, streaming remote runs, federation workspaces with bidirectional file sync and conflict copies, manual device add/reset token, cross-device friend requests/invites/agent binding.
- Three-tier roles: `admin` added to contracts/DB/auth-users/RBAC; admin manages local agents and can grant usable agents to normal users; superadmin manages all devices/agents.
- UI: Device Federation settings tab, AgentsTab device selector + remote agent management, grouped agent selectors, cross-device Friends UI, admin-limited user grant UI.
- Phase20 integration test.

### Fixed
- Reload/migration rebuilds users table to allow `admin` role while preserving foreign keys.

## [1.5.5] - 2026-12-22

### Added
- Group chat header shows the blue blinking `running-dot` next to the group title while the group is running, matching direct chat; hidden when idle.

## [1.5.4] - 2026-12-22

### Changed
- Replaced the group mode native `<select>` with `CompactSelect` (`group-mode-compact`), matching the compact "选择成员" dropdown menu; trigger size/font aligned with the adjacent "＋成员" button on desktop and mobile.

## [1.5.3] - 2026-12-22

### Changed
- Group mode select font-size aligned with the adjacent "＋成员" button on desktop and mobile.
- Group chat trigger: if any agents are @mentioned (by name/display name/alias/id), only those agents reply; if no agent is mentioned, all agent members reply using the group's sequential or parallel mode. Phase15 test updated accordingly.

## [1.5.2] - 2026-12-22

### Added
- Navigation icons for "聊天" and "群聊" blink while any direct chat session or group is running, driven by lightweight 1.5s polling of sessions/groups running state; animation stops when no runs are active.

## [1.5.1] - 2026-12-22

### Fixed
- Shared conversation payload now includes `file` blocks (attachments and workspace context files), and `/share/chat/<token>` renders them with the same `FilePreview` component as direct chat (image/audio/video/PDF/HTML/text/download).
- Added anonymous `GET /api/v1/share/chat/:token/file?path=...` endpoint restricted to files referenced by active messages in the shared session; revoking sharing or deleting the session invalidates it.
- Phase19 test covers shared image bytes, download header, unreferenced-file denial and revoke behavior.

## [1.5.0] - 2026-12-22

### Added
- Direct-chat session actions menu on each history item: pin/unpin, share, rename, archive/unarchive, delete.
- Archived sessions toggle in the session list; pinned sessions sort first.
- Anonymous read-only share links (`POST/DELETE /api/v1/chat/sessions/:id/share`, `GET /api/v1/share/chat/:token`) with a public share page at `/share/chat/<token>`; revoking or deleting invalidates the link.
- SQLite migration adds `pinned`, `archived`, `share_token` columns to `chat_sessions`; integration test `phase19`.

## [1.4.9] - 2026-12-22

### Added
- User preferences `promptSuggestionsEnabled` (default `true`) and `promptSuggestionsCount` (default `1`, range 1–5) with Settings › 常规与个人 controls.
- Direct chat hides/skips prompt suggestions when disabled, and slices displayed suggestions to the configured count. Chat suggestions endpoint now generates up to 5 suggestions.

## [1.4.8] - 2026-12-22

### Changed
- Agents management table: removed the "别名" operation button; added an inline "别名" column after "名称" that saves on blur/Enter (admin-only alias panel removed, normal users keep "个人设置" for custom instructions).
- Admin `/api/v1/admin/agents` now includes the current admin's alias; grant list displays alias when set. Aliases remain the preferred display name across chat/group/dropdown/@mention views.
- Compacted the Agent management table; on mobile (`≤760px`) it renders as per-agent cards using `data-label` columns so the full table is visible without horizontal scrolling.

## [1.4.7] - 2026-12-22

### Changed
- Group chat "成员已添加" (member added) success notice automatically closes after 5 seconds; manual close still works.

## [1.4.6] - 2026-12-22

### Changed
- Added `CompactSelect` custom dropdown component and replaced the native `<select>` dropdowns used to pick the direct-chat agent and group add-member type/member. Mobile native pickers rendered very tall OS dialogs; the custom popup uses ~28px rows, 13px text, rounded corners, internal scrolling, outside-click/Esc dismissal and automatic up/down placement.

## [1.4.5] - 2026-12-22

### Changed
- Rolled back to v1.4.2 feature set (reverts v1.4.3/v1.4.4 DeepSeek Harness plugin market).
- Compacted agent-selection dropdowns: `.chat-sessions-head select` (direct chat, 32px desktop / 34px mobile, smaller font/padding), `.group-add-member select` (group add member, 30px / 32px), and `.suggest-menu` / `.suggest-item` candidate lists for `/` and `@` agent selection (smaller padding/font/min-height on desktop and mobile).

## [1.4.2] - 2026-12-22

### Fixed
- Copy button (speaker row in direct/group chat) verified to copy only the current message's text blocks; improved `clipboard.ts` fallback for mobile/non-secure HTTP (fixed 1px transparent readonly textarea, explicit selection, `execCommand('copy')`).
- Removed unreliable discovery entries (GitHub Copilot CLI/Open Interpreter) and added `cleanupObsoleteBuiltins()` to delete/disable leftover rows discovered by v1.4.0.
- Smoke-tested every remaining local agent via live gateway: Echo, Prime Agent, Pi, Aider, DeepSeek Harness, OpenCode, Gemini CLI, Claude Code, WorkBuddy Code and Codex all returned `done` with text.

## [1.4.1] - 2026-12-22

### Fixed
- Aider adapter on Windows failed with `UnicodeEncodeError: 'gbk' codec can't encode character '\u25ba'`; now sets `PYTHONIOENCODING=utf-8`, `PYTHONUTF8=1`, `TERM=xterm-256color`, `COLUMNS=120`.
- Aider adapter sets `GIT_CEILING_DIRECTORIES` (parent of workspace cwd) and `AIDER_GIT=false`, and on Windows maps the workspace to a temporary `subst` drive root so GitPython cannot find the parent Nexus `.git`; history files use temp paths and are removed after the run.
- Aider output buffers and filters startup/working-dir notes, bullet/thinking blocks; extracts text after `ANSWER` when present. Live verification returned clean `AIDER_OK_NEXUS`.
- Copy buttons (next to the speaker in direct/group chat, code block copy and token copy) now use `apps/web/src/clipboard.ts` with a `textarea` + `document.execCommand('copy')` fallback when `navigator.clipboard` is unavailable or fails (non-secure HTTP LAN/mobile); CopyButton shows ✅ on success and ❌ + failure tooltip otherwise. Added `.aider*` to `.gitignore`.

## [1.4.0] - 2026-12-22

### Added
- Per-user agent alias stored in `user_agent_settings.alias` (new schema migration) and editable from the agent settings panel for both regular users and superadmins. Aliases are resolved by `GET /api/v1/agents` and shown in direct-chat agent selector/session list/`/agent` suggestions/message headers and group member chips/`@` completion/agent message headers; other users keep their own alias or the original name.
- Group chat `@mention` matching now accepts the triggering user's alias for an agent.
- Superadmin project name: Settings → System label clarified as 项目名称（默认 Nexus）; project name is reflected in the top bar, login page and `document.title`.
- Added `tests/phase16.integration.test.mjs`.
- Agent auto-discovery: new Pi adapter (`pi --mode json --offline --print`) and Aider adapter (`aider --no-git ... --message`), common-bin search directories in `resolveBin`, 30-second periodic rescan, `POST /api/v1/admin/agents/discover` and a "扫描本机智能体" button in the agent list; catalog covers Pi, Aider, Qwen Code, Crush, Cursor Agent, Copilot CLI and Open Interpreter in addition to existing CLIs. Added `tests/phase17.integration.test.mjs`.

## [1.3.9] - 2026-12-22

### Changed
- Group chat only runs agents that are `@mentioned` in the trigger message (`isAgentMentioned` matches display name, whitespace-stripped display name, agent name or agent id with word boundaries). Messages without an agent mention end the run with no agent replies; mentioning several agents runs only those agents.
- Group composer placeholder now hints that `@` is required for an agent to reply.
- Updated existing group-chat integration tests to mention their target agents and added `tests/phase15.integration.test.mjs` for no-mention / single-mention / stripped-name / multi-mention behavior.

## [1.3.8] - 2026-12-22

### Changed
- Direct-chat prompt suggestions: the suggestion text is now a button that fills the composer for editing; the right `→` arrow sends the suggestion directly (`send(text)`) without waiting in the input box. Still shown only while the composer is focused.
- Direct and group chat message actions: fork `⑂` and rollback `↩` icons moved to the user input message row (below the bubble), and a copy button was added for user messages; assistant/agent rows keep TTS + copy.
- Rollback backend accepts user messages (chat and group): hides the user message and all following messages, uses the next assistant/agent pre-run snapshot to restore workspace files, and remains restorable.
- Added `tests/phase14.integration.test.mjs` covering user-message rollback and restore in both chat and group chat.

## [1.3.7] - 2026-12-22

### Changed
- Direct-chat prompt suggestions are only rendered while the composer textarea has focus (`composerFocused`), and hide when the input loses focus. Focus state resets when switching sessions.

## [1.3.6] - 2026-12-22

### Fixed
- Direct-chat prompt suggestion arrow (`→`) only fills the composer input and never sends automatically: added `preventDefault`/`stopPropagation` on the arrow click, `onMouseDown` preventDefault, and a 600ms Enter guard right after insertion to avoid accidental sends from a mobile keyboard.

## [1.3.5] - 2026-12-22

### Changed
- TTS playback streams long replies by sentence chunks: the first short chunk starts playing as soon as it is synthesized while following chunks are prefetched (live benchmark: 28-char chunk ~2.1s vs 735-char full text ~19.7s wait).
- Spoken text is stripped of Markdown/rich formatting symbols (`#`, `*`, backticks, `>`, `|`, `~`, `$`, `[]()`, list markers, table separators, fenced code blocks, link URLs, LaTeX commands, emoji/arrows) on the client (`speech-text.ts`) and server (`plugins/tts`), and TTS cache/provider inputs use the sanitized text.
- Pause/resume and stop behavior preserved across prefetched chunks.

### Added
- `apps/web/src/speech-text.ts` exports `cleanSpeechText` and `splitSpeechChunks`.
- `tests/phase13.integration.test.mjs` covers markdown cleaning, chunk sizing, server-side sanitization and cache reuse.

## [1.3.4] - 2026-12-22

### Added
- Superadmin system update management in Settings → 系统设置:
  - `GET /api/v1/admin/system/update` fetches tags and reports current/latest version, commit info, release URL and recent changes.
  - `POST /api/v1/admin/system/upgrade` fast-forwards to the latest semver tag, runs `pnpm install --frozen-lockfile` when manifests changed, builds the web frontend (with backup/rollback on build failure), audits the update and restarts automatically.
  - `POST /api/v1/admin/system/restart` restarts the gateway via detached `scripts/restart-nexus.mjs` and `scripts/run-nexus.ps1`.
  - New `SystemUpdatePanel` in the admin System tab with "检查更新", "升级到 vX", release link/changelog and "重启系统" actions, polling `/api/v1/health` while the service restarts.
- Integration test `tests/phase12.integration.test.mjs` (fake bare Git remote, dirty-tree guard, upgrade pull/build, admin-only permissions, restart response).

## [1.3.3] - 2026-12-22

### Added
- Direct chat suggests 3 possible follow-up questions based on conversation context (via configured LLM provider, with a local heuristic fallback) above the composer. Each suggestion has a `→` arrow button that fills the input box (does not auto-send); typing manually works as before.
- New endpoint `GET /api/v1/chat/sessions/:id/suggestions` and integration test `tests/phase11.integration.test.mjs`.

### Changed
- Reduced direct-chat composer textarea and placeholder font size on desktop and mobile.
- Mobile direct-chat composer textarea and send/stop/attach buttons share a consistent 38px height (textarea still auto-grows for multiline input).
- Mobile top session strip compacted: agent select, 新会话 button and session title cards are all 38px high.

## [1.3.2] - 2026-12-22

### Changed
- Direct-chat notice banner (including the "switched agent, history and context kept" message) now auto-closes 10 seconds after appearing; manual close still works.

## [1.3.1] - 2026-12-22

### Fixed
- Agent adapters no longer default to a 600-second timeout (`nexus timeout`); long-running tasks can continue indefinitely. `config.timeoutSeconds` can still be set explicitly (unset/0 = unlimited).
- Session list running indicator changed from "运行中" text to a blue blinking dot beside the title (chat and group).
- Mobile bottom navigation buttons made more compact.
- Group member chips on mobile no longer clip the remove `×` button; agent/member names ellipsize inside the chip while the `×` stays visible and tappable.

## [1.3.0] - 2026-12-22

### Added
- Shared agent management for administrators and regular users (same UI `AgentsTab` + unified APIs `GET/POST /api/v1/agents/manage`, `PATCH/DELETE /api/v1/agents/manage/:id`), with behavior differing only by permissions.
- Regular users can create local and remote personal agents (remote selects a friend and an agent the friend can use), edit name/description/kind/default LLM/enabled/config, and delete their own agents.
- User-created remote agents work in direct chat and group chat.
- Personal agent deletion now removes dependent sessions, agent state and group memberships (self-managed agents) inside a transaction; shared system agents in use return `409 AGENT_IN_USE`.

### Changed
- Regular-user agent settings page now uses the same component and API as the admin page; shared agent personal overrides and custom instructions remain user-scoped.
- Frontend shared `AgentsTab` component extracted to `apps/web/src/AgentsTab.tsx`; removed the separate `UserAgentsTab`.

### Tests
- Added `tests/phase10.integration.test.mjs` covering admin/user shared manage API permissions, provider ownership checks, elevated field rejection, user local/remote agent creation, single/group chat usage and deletion.

## [1.2.0] - 2026-12-22

### Added
- Per-user agent settings for regular users: Settings › Agents lists only agents granted to the current user and lets them configure a personal default LLM (system or personal provider/model) and a custom instruction (max 2000 chars) per agent.
- New `user_agent_settings` table (storage migration v6) and APIs `GET /api/v1/agents/settings`, `PUT /api/v1/agents/settings/:agentId`, `DELETE /api/v1/agents/settings/:agentId`.
- Runtime application in direct and group chat: the user's LLM override takes precedence over the agent default; custom instructions are appended to the OpenAI-compatible system prompt or the CLI/Prime/generic prompt.
- Frontend `UserAgentsTab` in Settings for non-admin users; shared `LlmModelSelect` component.
- Integration test `tests/phase9.integration.test.mjs` (per-user settings, provider ownership validation, direct/group runtime isolation).

### Security
- Settings APIs validate agent grants and reject other users' personal providers; responses expose only safe agent metadata, not internal agent config.

## [1.1.1] - 2026-12-22

### Fixed
- Direct chat switching agents (top dropdown or `/` menu) now keeps the current session and carries prior user/assistant conversation turns into the new agent as context; previously user messages were excluded from history and stateful CLI adapters had no context after switching.
- Prime Agent lease conflicts (`This session is currently open in another Rust build … holds the file's runtime lease`): Prime Agent `sessions` and `session-leases` are now isolated per provider env dir instead of junctioning to `~/.prime/agent`; existing session files are migrated once. Orphan Nexus Prime Agent workers (`--provider nexus`) are terminated on gateway startup and before resuming their session, and a lease error is retried once after killing the Nexus holder.

### Added
- Integration test `tests/phase8.integration.test.mjs` covering agent switching and context carryover.

## [1.1.0] - 2026-12-22

### Added
- Responsive web UI overhaul for phones, tablets, and short landscape screens:
  - bottom tab bar with icons and safe-area insets
  - single-row horizontally scrollable session strips
  - compact group header with an always-visible `顺序发言 / 并行回答` mode dropdown (editable by any member, effective immediately) and a collapsible `＋成员` manager
  - auto-growing composer, touch-sized action buttons, mobile card-style file table, stacked mobile forms without overflow, landscape-phone layout
- Rich message rendering in direct and group chat:
  - Markdown/GFM (tables, task lists, blockquotes, strikethrough, breaks)
  - syntax-highlighted code blocks with language label and copy button
  - KaTeX math (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`)
  - mhchem chemistry (`\ce{...}` / `\pu{...}`, bare or inside math)
  - lazy-loaded Mermaid diagrams (` ```mermaid `)
  - inline previews for images, audio, video, HTML (sandboxed iframe), PDF, CSV/TSV tables, pretty JSON, Markdown/code text, with download links
  - agent-generated/modified files automatically attached to assistant replies as `file` blocks
- Composer helpers:
  - group `@` member picker
  - direct/group `#` workspace-file context (`contextFiles`, server-side validation, prompt inlining, chips)
  - direct chat `/` menu listing agents (instant session agent switching) and commands (`/new`, `/stop`, `/clear`, `/help`)
- Message actions: 🔊 speaker toggle (play → stop/🔇 → resume/🔊), 📋 copy reply, ⑂ fork chat session / group chat from a message, ↩ rollback, and message timestamp at the far right
- LLM providers: dynamic model discovery (`POST /api/v1/providers/models`), default model per provider, inline refresh/edit/test with row-level feedback, `default_model` migration (schema v5)
- Agents: per-agent default provider/model selection (`llmProviderId` + `llmModel`), built-in `llm` OpenAI-compatible agent, provider connection injection for CLI/generic adapters, isolated Prime Agent provider config materialization (`PRIME_AGENT_CODING_AGENT_DIR`)
- Remote agents: bind a remote agent to a friend's usable agent via `GET /api/v1/friends/:userId/agents`; runtime delegates to the friend agent's configuration in direct and group chat
- Group generated-file sync: diff workspace before/after a group run, copy new/modified files to every user member's workspace, create snapshots in each workspace, and emit `files_synced`
- APIs: `POST /api/v1/chat/sessions/:id/fork`, `POST /api/v1/groups/:id/fork`, `GET /api/v1/files/all`, `GET /api/v1/groups/:id/files`, `GET /api/v1/groups/:id/files/raw`; `PATCH /api/v1/chat/sessions/:id` accepts `agentId`; `PATCH /api/v1/groups/:id` allows members to change `mode`
- Integration test `tests/phase7.integration.test.mjs` (8 test files total)

### Changed
- Project version bumped to `1.1.0` in root package, gateway, web, CLI, and `NEXUS_VERSION`.
- Group attachments and file previews are served from the group owner's workspace.
- Files page previews non-text files with the shared media preview component.
- README rewritten in full Chinese (`README.md`) and English (`README.en.md`); added `.env.example` and `CHANGELOG.md`.

### Fixed
- Prime Agent rejected Nexus provider model ids (`Model "…" not found`); provider/model is now materialized into an isolated coding-agent dir.
- Provider `测试`/`刷新模型` buttons now report results inline in the provider row and top banner.
- mhchem chemistry was not rendered due to duplicate KaTeX versions; pinned to `katex@0.16.47`.
- Mobile settings forms overflowed because grid tracks expanded to min-content; fixed with `minmax(0, 1fr)` and width constraints.
- Group mode dropdown was hard to reach/hidden on phones; now always visible and touch-sized.
- Text/markdown placeholder truncation and composer height on narrow screens.

## [1.0.0] - 2026-12-21

### Added
- Cordis gateway, SQLite WAL storage, auth/users (Argon2id, cookie sessions, API tokens), RBAC & per-user agent grants, settings, audit log, plugin manager, OpenAPI, base web UI
- Direct chat sessions/SSE streaming/attachments, per-user workspace files with snapshots, agent adapter runtime (`echo`, `prime-agent`, `dsh`, `opencode`, `gemini`, `claude`, `workbuddy`, `codex`, `openai`, `generic`)
- Friends & invites, group chat (agents/users/channel contacts, sequential/parallel, shared context, attachments), channels (generic webhook, QQ, WeCom), TTS (edge-tts + OpenAI-compatible), LLM providers with encrypted keys, steer/queue behavior, non-destructive chat/group rollback
- Third-party external Cordis plugin install (upload/local/url/npm), runtime enable/disable/uninstall, persistence across restarts, example `hello-nexus` plugin

[1.10.6]: https://github.com/lisheng76/nexus/releases/tag/v1.10.6
[1.10.5]: https://github.com/lisheng76/nexus/releases/tag/v1.10.5
[1.10.4]: https://github.com/lisheng76/nexus/releases/tag/v1.10.4
[1.10.3]: https://github.com/lisheng76/nexus/releases/tag/v1.10.3
[1.10.2]: https://github.com/lisheng76/nexus/releases/tag/v1.10.2
[1.10.1]: https://github.com/lisheng76/nexus/releases/tag/v1.10.1
[1.10.0]: https://github.com/lisheng76/nexus/releases/tag/v1.10.0
[1.9.0]: https://github.com/lisheng76/nexus/releases/tag/v1.9.0
[1.8.3]: https://github.com/lisheng76/nexus/releases/tag/v1.8.3
[1.8.2]: https://github.com/lisheng76/nexus/releases/tag/v1.8.2
[1.8.1]: https://github.com/lisheng76/nexus/releases/tag/v1.8.1
[1.8.0]: https://github.com/lisheng76/nexus/releases/tag/v1.8.0
[1.7.91]: https://github.com/lisheng76/nexus/releases/tag/v1.7.91
[1.7.90]: https://github.com/lisheng76/nexus/releases/tag/v1.7.90
[1.7.89]: https://github.com/lisheng76/nexus/releases/tag/v1.7.89
[1.7.88]: https://github.com/lisheng76/nexus/releases/tag/v1.7.88
[1.7.87]: https://github.com/lisheng76/nexus/releases/tag/v1.7.87
[1.7.86]: https://github.com/lisheng76/nexus/releases/tag/v1.7.86
[1.7.85]: https://github.com/lisheng76/nexus/releases/tag/v1.7.85
[1.7.84]: https://github.com/lisheng76/nexus/releases/tag/v1.7.84
[1.7.83]: https://github.com/lisheng76/nexus/releases/tag/v1.7.83
[1.7.82]: https://github.com/lisheng76/nexus/releases/tag/v1.7.82
[1.7.81]: https://github.com/lisheng76/nexus/releases/tag/v1.7.81
[1.7.80]: https://github.com/lisheng76/nexus/releases/tag/v1.7.80
[1.7.79]: https://github.com/lisheng76/nexus/releases/tag/v1.7.79
[1.7.78]: https://github.com/lisheng76/nexus/releases/tag/v1.7.78
[1.7.77]: https://github.com/lisheng76/nexus/releases/tag/v1.7.77
[1.7.76]: https://github.com/lisheng76/nexus/releases/tag/v1.7.76
[1.7.75]: https://github.com/lisheng76/nexus/releases/tag/v1.7.75
[1.7.74]: https://github.com/lisheng76/nexus/releases/tag/v1.7.74
[1.7.73]: https://github.com/lisheng76/nexus/releases/tag/v1.7.73
[1.7.72]: https://github.com/lisheng76/nexus/releases/tag/v1.7.72
[1.7.71]: https://github.com/lisheng76/nexus/releases/tag/v1.7.71
[1.7.70]: https://github.com/lisheng76/nexus/releases/tag/v1.7.70
[1.7.69]: https://github.com/lisheng76/nexus/releases/tag/v1.7.69
[1.7.68]: https://github.com/lisheng76/nexus/releases/tag/v1.7.68
[1.7.67]: https://github.com/lisheng76/nexus/releases/tag/v1.7.67
[1.7.66]: https://github.com/lisheng76/nexus/releases/tag/v1.7.66
[1.7.65]: https://github.com/lisheng76/nexus/releases/tag/v1.7.65
[1.7.64]: https://github.com/lisheng76/nexus/releases/tag/v1.7.64
[1.7.63]: https://github.com/lisheng76/nexus/releases/tag/v1.7.63
[1.7.62]: https://github.com/lisheng76/nexus/releases/tag/v1.7.62
[1.7.61]: https://github.com/lisheng76/nexus/releases/tag/v1.7.61
[1.7.60]: https://github.com/lisheng76/nexus/releases/tag/v1.7.60
[1.7.59]: https://github.com/lisheng76/nexus/releases/tag/v1.7.59
[1.7.58]: https://github.com/lisheng76/nexus/releases/tag/v1.7.58
[1.7.57]: https://github.com/lisheng76/nexus/releases/tag/v1.7.57
[1.7.56]: https://github.com/lisheng76/nexus/releases/tag/v1.7.56
[1.7.55]: https://github.com/lisheng76/nexus/releases/tag/v1.7.55
[1.7.54]: https://github.com/lisheng76/nexus/releases/tag/v1.7.54
[1.7.53]: https://github.com/lisheng76/nexus/releases/tag/v1.7.53
[1.7.52]: https://github.com/lisheng76/nexus/releases/tag/v1.7.52
[1.7.51]: https://github.com/lisheng76/nexus/releases/tag/v1.7.51
[1.7.50]: https://github.com/lisheng76/nexus/releases/tag/v1.7.50
[1.7.49]: https://github.com/lisheng76/nexus/releases/tag/v1.7.49
[1.7.48]: https://github.com/lisheng76/nexus/releases/tag/v1.7.48
[1.7.47]: https://github.com/lisheng76/nexus/releases/tag/v1.7.47
[1.7.46]: https://github.com/lisheng76/nexus/releases/tag/v1.7.46
[1.7.45]: https://github.com/lisheng76/nexus/releases/tag/v1.7.45
[1.7.44]: https://github.com/lisheng76/nexus/releases/tag/v1.7.44
[1.7.43]: https://github.com/lisheng76/nexus/releases/tag/v1.7.43
[1.7.42]: https://github.com/lisheng76/nexus/releases/tag/v1.7.42
[1.7.41]: https://github.com/lisheng76/nexus/releases/tag/v1.7.41
[1.7.40]: https://github.com/lisheng76/nexus/releases/tag/v1.7.40
[1.7.39]: https://github.com/lisheng76/nexus/releases/tag/v1.7.39
[1.7.38]: https://github.com/lisheng76/nexus/releases/tag/v1.7.38
[1.7.37]: https://github.com/lisheng76/nexus/releases/tag/v1.7.37
[1.7.36]: https://github.com/lisheng76/nexus/releases/tag/v1.7.36
[1.7.35]: https://github.com/lisheng76/nexus/releases/tag/v1.7.35
[1.7.34]: https://github.com/lisheng76/nexus/releases/tag/v1.7.34
[1.7.33]: https://github.com/lisheng76/nexus/releases/tag/v1.7.33
[1.7.32]: https://github.com/lisheng76/nexus/releases/tag/v1.7.32
[1.7.31]: https://github.com/lisheng76/nexus/releases/tag/v1.7.31
[1.7.30]: https://github.com/lisheng76/nexus/releases/tag/v1.7.30
[1.7.29]: https://github.com/lisheng76/nexus/releases/tag/v1.7.29
[1.7.28]: https://github.com/lisheng76/nexus/releases/tag/v1.7.28
[1.7.27]: https://github.com/lisheng76/nexus/releases/tag/v1.7.27
[1.7.26]: https://github.com/lisheng76/nexus/releases/tag/v1.7.26
[1.7.25]: https://github.com/lisheng76/nexus/releases/tag/v1.7.25
[1.7.24]: https://github.com/lisheng76/nexus/releases/tag/v1.7.24
[1.7.23]: https://github.com/lisheng76/nexus/releases/tag/v1.7.23
[1.7.22]: https://github.com/lisheng76/nexus/releases/tag/v1.7.22
[1.7.21]: https://github.com/lisheng76/nexus/releases/tag/v1.7.21
[1.7.20]: https://github.com/lisheng76/nexus/releases/tag/v1.7.20
[1.7.19]: https://github.com/lisheng76/nexus/releases/tag/v1.7.19
[1.7.18]: https://github.com/lisheng76/nexus/releases/tag/v1.7.18
[1.7.17]: https://github.com/lisheng76/nexus/releases/tag/v1.7.17
[1.7.16]: https://github.com/lisheng76/nexus/releases/tag/v1.7.16
[1.7.15]: https://github.com/lisheng76/nexus/releases/tag/v1.7.15
[1.7.14]: https://github.com/lisheng76/nexus/releases/tag/v1.7.14
[1.7.13]: https://github.com/lisheng76/nexus/releases/tag/v1.7.13
[1.7.12]: https://github.com/lisheng76/nexus/releases/tag/v1.7.12
[1.7.11]: https://github.com/lisheng76/nexus/releases/tag/v1.7.11
[1.7.10]: https://github.com/lisheng76/nexus/releases/tag/v1.7.10
[1.7.9]: https://github.com/lisheng76/nexus/releases/tag/v1.7.9
[1.7.8]: https://github.com/lisheng76/nexus/releases/tag/v1.7.8
[1.7.7]: https://github.com/lisheng76/nexus/releases/tag/v1.7.7
[1.7.6]: https://github.com/lisheng76/nexus/releases/tag/v1.7.6
[1.7.5]: https://github.com/lisheng76/nexus/releases/tag/v1.7.5
[1.7.4]: https://github.com/lisheng76/nexus/releases/tag/v1.7.4
[1.7.3]: https://github.com/lisheng76/nexus/releases/tag/v1.7.3
[1.7.2]: https://github.com/lisheng76/nexus/releases/tag/v1.7.2
[1.7.1]: https://github.com/lisheng76/nexus/releases/tag/v1.7.1
[1.7.0]: https://github.com/lisheng76/nexus/releases/tag/v1.7.0
[1.6.12]: https://github.com/lisheng76/nexus/releases/tag/v1.6.12
[1.6.11]: https://github.com/lisheng76/nexus/releases/tag/v1.6.11
[1.6.10]: https://github.com/lisheng76/nexus/releases/tag/v1.6.10
[1.6.9]: https://github.com/lisheng76/nexus/releases/tag/v1.6.9
[1.6.8]: https://github.com/lisheng76/nexus/releases/tag/v1.6.8
[1.6.7]: https://github.com/lisheng76/nexus/releases/tag/v1.6.7
[1.6.6]: https://github.com/lisheng76/nexus/releases/tag/v1.6.6
[1.6.5]: https://github.com/lisheng76/nexus/releases/tag/v1.6.5
[1.6.4]: https://github.com/lisheng76/nexus/releases/tag/v1.6.4
[1.6.3]: https://github.com/lisheng76/nexus/releases/tag/v1.6.3
[1.6.2]: https://github.com/lisheng76/nexus/releases/tag/v1.6.2
[1.6.1]: https://github.com/lisheng76/nexus/releases/tag/v1.6.1
[1.6.0]: https://github.com/lisheng76/nexus/releases/tag/v1.6.0
[1.5.5]: https://github.com/lisheng76/nexus/releases/tag/v1.5.5
[1.5.4]: https://github.com/lisheng76/nexus/releases/tag/v1.5.4
[1.5.3]: https://github.com/lisheng76/nexus/releases/tag/v1.5.3
[1.5.2]: https://github.com/lisheng76/nexus/releases/tag/v1.5.2
[1.5.1]: https://github.com/lisheng76/nexus/releases/tag/v1.5.1
[1.5.0]: https://github.com/lisheng76/nexus/releases/tag/v1.5.0
[1.4.9]: https://github.com/lisheng76/nexus/releases/tag/v1.4.9
[1.4.8]: https://github.com/lisheng76/nexus/releases/tag/v1.4.8
[1.4.7]: https://github.com/lisheng76/nexus/releases/tag/v1.4.7
[1.4.6]: https://github.com/lisheng76/nexus/releases/tag/v1.4.6
[1.4.5]: https://github.com/lisheng76/nexus/releases/tag/v1.4.5
[1.4.2]: https://github.com/lisheng76/nexus/releases/tag/v1.4.2
[1.4.1]: https://github.com/lisheng76/nexus/releases/tag/v1.4.1
[1.4.0]: https://github.com/lisheng76/nexus/releases/tag/v1.4.0
[1.3.9]: https://github.com/lisheng76/nexus/releases/tag/v1.3.9
[1.3.8]: https://github.com/lisheng76/nexus/releases/tag/v1.3.8
[1.3.7]: https://github.com/lisheng76/nexus/releases/tag/v1.3.7
[1.3.6]: https://github.com/lisheng76/nexus/releases/tag/v1.3.6
[1.3.5]: https://github.com/lisheng76/nexus/releases/tag/v1.3.5
[1.3.4]: https://github.com/lisheng76/nexus/releases/tag/v1.3.4
[1.3.3]: https://github.com/lisheng76/nexus/releases/tag/v1.3.3
[1.3.2]: https://github.com/lisheng76/nexus/releases/tag/v1.3.2
[1.3.1]: https://github.com/lisheng76/nexus/releases/tag/v1.3.1
[1.3.0]: https://github.com/lisheng76/nexus/releases/tag/v1.3.0
[1.2.0]: https://github.com/lisheng76/nexus/releases/tag/v1.2.0
[1.1.1]: https://github.com/lisheng76/nexus/releases/tag/v1.1.1
[1.1.0]: https://github.com/lisheng76/nexus/releases/tag/v1.1.0
[1.0.0]: https://github.com/lisheng76/nexus/releases/tag/v1.0.0
