# Simple AI Writer

[![CI](https://github.com/Joycai/simple-ai-writer/actions/workflows/ci.yml/badge.svg)](https://github.com/Joycai/simple-ai-writer/actions/workflows/ci.yml)
[![Release](https://github.com/Joycai/simple-ai-writer/actions/workflows/release.yml/badge.svg)](https://github.com/Joycai/simple-ai-writer/actions/workflows/release.yml)
[![Latest release](https://img.shields.io/github/v/release/Joycai/simple-ai-writer?sort=semver)](https://github.com/Joycai/simple-ai-writer/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#install)

[![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Rust](https://img.shields.io/badge/Rust-stable-000000?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)](https://vite.dev)

A local-first desktop writing workspace that combines a Markdown editor, a project knowledge base, and an approval-gated AI agent. It is designed for long-form writing and document work where source files, context, and generated results should remain under the author's control.

**Runs on macOS, Windows, and Linux.** The editor and project data are local. Network features use your configured AI and retrieval endpoints, optional MCP servers, the companion sync server, and on-demand font downloads.

---

## What it does

### Write in a real local workspace

- Edit Markdown, text, and HTML files directly inside any folder you choose.
- Use editor, preview, and split views with GFM, KaTeX, Mermaid, syntax highlighting, zoom, and linked scrolling.
- Organize files freely, or use the Library view for grouped long-form documents, rolling summaries, and cross-document continuity.
- Search documents, knowledge-base entries, and the current file from the command palette.
- Keep project metadata beside the work in `.ai-writer/`; there is no proprietary document container.

### Bring your own AI

- Connect official or compatible endpoints for four protocol families:
  - OpenAI Chat Completions
  - OpenAI Responses
  - Google Gemini
  - Anthropic Messages
- Use hosted providers, gateways, or local servers such as Ollama and LM Studio.
- Configure models by capability, including text, vision, PDF input, video input, image generation, translation, speech recognition, embeddings, and reranking. Available controls and reasoning levels follow the model and endpoint capabilities.
- Keep API keys in the operating system credential manager rather than in project files or SQLite.
- Configure shared fee groups and track usage in both project and installation-wide ledgers. Each recorded call keeps its price snapshot, so later pricing changes preserve historical costs.

### Use task workflows or the full agent

Built-in neutral tasks include Continue, Rewrite, Polish, Summarize, HTML Artifact, and Custom. Projects can add domain-specific tasks through capability packs.

The unified agent runtime can:

- search and read project files, HTML pages, slide decks, and knowledge-base entries;
- propose precise edits or full-document rewrites;
- create files and hand work to specialized subagents;
- load less-common tool groups — file organizing (rename, move, copy, delete) and image generation/editing — on demand through `search_tools`, keeping the default tool list small enough for local models;
- maintain notes, compact long conversations, rewind chats, and resume persisted long-running tasks;
- ask the author questions and pause at round limits instead of silently guessing;
- show approval cards before protected edits, conversions, exports, transcription, or command execution.

The task panel and conversational assistant share the same runtime and execution log. Multiple chat sessions can remain available at once. Failed chat runs offer expandable error details and a continuation retry that preserves completed tool results. Saved long outputs can be continued or generated in sections.

### Use chat shortcuts and external MCP tools

- Type `/help` for available shortcuts or `/mcp` to browse configured servers and load their tool catalogues without sending a conversational model request.
- Use `/imageGen` for the built-in image route or `/<server>:<tool>` for a discovered MCP tool, followed by your request. The assistant prepares the arguments through the existing approval flow.
- Enable **MCP servers (Beta)** in Settings → AI Configuration → Lab, add a service (including built-in presets such as Google Slides MCP) or import a standard `mcpServers` JSON configuration (`url` or `serverUrl`, with headers or `oauth`). This version supports Streamable HTTP and Desktop OAuth 2.0 (PKCE + loopback + RFC 9728/8414 discovery); stdio and form elicitation are not yet supported.
- Review remote calls individually or explicitly allow a server's discovered tools for the current session/task. Header credentials, OAuth client secrets, and refresh tokens stay in the OS keyring (access tokens remain in memory). External service charges are not included in the app's usage ledger.

See [MCP setup and boundaries](docs/feature/agent/mcp-support.md).

### Build a structured knowledge base

Knowledge-base entries live as Markdown under `.ai-writer/lore/<category>/<entry>/` and can include:

- aliases and frontmatter metadata;
- independently activated facets with keys, groups, priority, and injection modes;
- collections that narrow discovery without changing the underlying data;
- image galleries and per-category image slots;
- citations that navigate back to the source entry.

Context assembly combines the current task, document focus, relevant entries, recent material, rolling memory, and optional book-spine summaries. Name/alias matching works locally without an embedding service.

Optional **Semantic retrieval (Beta)** adds relevant entries using separately configured embedding and/or rerank models. Enable it per project in Lab; its model selections are local to this device. Index preparation and reuse reduce repeated embedding requests. Retrieval sends scoped entry descriptions to the selected endpoint and reports failures while preserving ordinary matching.

A separate opt-in retrieves background passages from the current document for writing tasks, using the current editor snapshot and cached chunks. It bounds background context; the full selected text still goes to the writing model. First-time indexing can incur retrieval charges. See [retrieval setup, limits, and remaining validation](docs/feature/lore/semantic-retrieval-beta.md).

Export the whole knowledge base or selected entries as ZIP bundles, including their facets and local assets. Import into another project with a conflict preview. Selected exports warn about references outside the bundle and preserve those references for review.

### Adapt the workspace with capability packs

A project can enable any number of additive packs—or none. Built-in packs currently cover:

- Novel
- TTRPG module
- Copywriting
- WeChat articles
- Weekly reports
- Feedback reports
- Bid responses

Each pack contributes task definitions and knowledge-base categories without changing the app-wide document model or vocabulary. The selection is stored in `.ai-writer/profile.json` and can be changed later.

### Import, export, illustrate, and back up

**Import**

- Convert `.docx`, `.xlsx`, `.pdf`, and `.pptx` into editable Markdown.
- Copy Markdown, text, HTML, images, audio, and video into the workspace without modifying the source file.
- Preserve extracted images beside converted documents.

**Export**

- Copy Markdown.
- Export self-contained HTML.
- Print or save as PDF through the system print dialog.
- Generate and edit document illustrations with configured image models; assets use relative links inside the project.

**Back up and sync**

- Export or restore a whole-project archive.
- Export or import app configuration separately; including API keys is an explicit opt-in and local JSON exports must be protected.
- Encrypt server-side configuration backups whenever API keys are included.
- Optionally run the standalone `server/` companion for one-direction-at-a-time knowledge-base sync and versioned app-configuration backups. The desktop app never requires this server.

---

## Experimental features

Settings → AI Configuration → Lab contains features that are **off by default**. Most switches hide the related entry points and agent tools when disabled. The ComfyUI switch controls its setup entry; already configured ComfyUI models continue to work.

- MCP servers over Streamable HTTP (header auth and Desktop OAuth 2.0, including Google Slides MCP)
- Project-scoped semantic retrieval, with optional current-document background retrieval
- PPTX export from HTML slides
- Word (`.docx`) export with reusable typography presets
- Excel (`.xlsx`) export from Markdown tables
- Interactive first-person roleplay with narrator handoff
- Assistant tool-pack orchestration
- Structured state memory for very long chats
- Sakura-style Japanese-to-Chinese translation through a local compatible endpoint
- Local ComfyUI image generation
- Qwen audio/video transcription with timestamps and optional diarization
- Local command execution with approval policy, aware of the host shell, OS version, and architecture

These features are usable but intentionally remain behind explicit opt-in because they add specialized models, local services, larger tool surfaces, or higher-risk actions.

---

## Tech stack

| Layer | Technology |
| --- | --- |
| Desktop shell | Tauri v2 |
| Frontend | React 19, TypeScript 7, Vite 8 |
| Editor | CodeMirror 6 |
| Preview | markdown-it, KaTeX, Mermaid |
| State | Zustand |
| Motion | Motion |
| Project/config storage | SQLite |
| Secrets | OS credential manager through Rust `keyring` |
| Backend | Rust commands for scoped file I/O, Office formats, printing, key storage, and transactions |
| Optional sync server | Rust + axum |
| Localization | i18next; English and Simplified Chinese |
| Styling | CSS Modules plus a token-based theme system |

---

## Install

### Download a release

Download the installer for your platform from [GitHub Releases](https://github.com/Joycai/simple-ai-writer/releases):

| Platform | Artifacts |
| --- | --- |
| macOS | Universal `.dmg` |
| Windows | `.msi` or NSIS `.exe` |
| Linux | `.AppImage` or `.deb` |

macOS bundles are ad-hoc signed, without a Developer ID certificate or notarization; Windows builds are unsigned. Your operating system may require an explicit first-run confirmation. See [macOS signing details](docs/reference/macos-signing.md).

### Build from source

Prerequisites:

- a current Node.js LTS release;
- pnpm 10;
- the current Rust stable toolchain;
- the native prerequisites required by Tauri v2 for your platform.

Platform notes:

- **Windows:** install the Visual Studio C++ desktop workload and WebView2 Runtime.
- **macOS:** install Xcode Command Line Tools with `xcode-select --install`.
- **Linux:** install the WebKitGTK 4.1 and other Tauri build packages for your distribution.

```bash
git clone https://github.com/Joycai/simple-ai-writer.git
cd simple-ai-writer
pnpm install
pnpm tauri dev
```

Build installers for the current platform:

```bash
pnpm tauri build
```

`pnpm dev` starts only the Vite frontend on port `1420`. It is useful for UI work, but Tauri IPC features such as filesystem access, SQLite, the keyring, native dialogs, and printing will not work there. Use `pnpm tauri dev` for the normal development loop.

---

## Quick start

1. **Open a folder.** Simple AI Writer initializes `.ai-writer/` without moving or wrapping your existing documents.
2. **Choose capability packs.** Select any combination during onboarding or later in Settings → Workspace.
3. **Connect a provider.** Add a provider and model in Settings → Channels & Models, or configure a local endpoint.
4. **Write or import material.** Create Markdown files, import Office/PDF documents, or add images and recordings.
5. **Add knowledge.** Create entries in the Knowledge Base and organize details into facets or collections when useful.
6. **Call AI.** Select text for an edit task, run a continuation, open the assistant, or use the command palette.
7. **Review before applying.** Generated drafts, proposed edits, and protected actions stay visible until you accept them.

---

## Project data layout

A workspace remains an ordinary folder. App-owned project state is namespaced under `.ai-writer/`:

```text
my-project/
├── chapter-01.md
├── research/
├── assets/
└── .ai-writer/
    ├── project.db             # usage, chats, output recovery, retrieval caches
    ├── profile.json           # enabled capability packs and custom categories
    ├── lore/                  # knowledge-base entries and galleries
    ├── memory/                # rolling context summaries
    ├── tasks/                 # resumable agent task state
    ├── roleplay/              # roleplay transcripts and memory areas
    ├── themes/                # project typography themes
    ├── workflows/             # project workflow overrides
    ├── backups/               # safety copies made before destructive writes
    └── tmp/                   # conversion and transcription caches
```

Installation-scoped provider, model, fee-group, prompt, format-preset, preference, and global usage data lives in `config.db` under the app data directory. MCP connections and project retrieval selections are device-local preferences excluded from configuration backups. API keys live separately in the OS credential manager.

---

## Repository map

```text
src/
├── components/        # editor, layout, AI cards/chat, knowledge base, settings, sync
├── stores/            # Zustand stores, one concern per store
├── lib/
│   ├── ai/            # provider protocols, streaming, model capabilities, usage
│   ├── agent/         # tool loop, approvals, routing, compaction, subagents
│   ├── context/       # RAG, semantic/document retrieval, memory, focus, clock
│   ├── mcp/           # external tool discovery, approvals, results and assets
│   ├── lore/          # entry model, facets, collections, citations, galleries
│   ├── profile/       # capability packs and workspace profile resolution
│   ├── import/        # docx/xlsx/pdf/pptx → Markdown
│   ├── fs/            # scoped project I/O, Markdown rendering, export, backup
│   └── …              # docx, pptx, xlsx, roleplay, translation, ASR, themes, sync
├── i18n/locales/      # en and zh-CN
└── styles/            # design tokens and global cascade

src-tauri/             # Tauri/Rust desktop backend
prototypes/            # isolated React design studio and fictional UI fixtures
server/                # optional standalone sync/config-backup server
docs/                  # living architecture, API, feature, and issue documentation
themes/                # downloadable themes: Journal, the Phycat suite, and the Morandi Garden light/dark appearances and shared typography
```

For the maintained source map and subsystem invariants, read [`docs/reference/codemap.md`](docs/reference/codemap.md). [`docs/README.md`](docs/README.md) indexes all design and implementation documents with their current status.

---

## Development

### Frontend and desktop commands

```bash
pnpm install
pnpm tauri dev          # normal desktop development loop
pnpm dev                # browser UI only; native features are unavailable
pnpm exec tsc --noEmit  # strict TypeScript check; this is the lint gate
pnpm test               # Vitest
pnpm build              # type-check and build the app frontend + design studio
pnpm tauri build        # release bundle for the current platform
```

### Rust checks

Run these from `src-tauri/`, and again from `server/` when changing the companion server:

```bash
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-features
cargo build --locked
```

The pull-request gate runs these checks, with Rust and server jobs conditional on the changed paths. See [`docs/reference/ci.md`](docs/reference/ci.md) for the exact workflow and platform packages.

### Documentation for contributors

For UX/UI design reviews, run `pnpm prototypes:dev` and open
[the local design studio](http://127.0.0.1:1430). It includes live design tokens,
interactive controls, and a fictional writing/approval flow. The
[prototype guide](prototypes/README.md) explains how to add and review screens;
[the design system](docs/reference/design-system.md) remains authoritative.

- [`AGENTS.md`](AGENTS.md) — authoritative project guide; edit it directly for repository rules, architecture overview, and required reading before changing a subsystem. `CLAUDE.md` imports it for compatibility; no regeneration is needed
- [`docs/reference/architecture.md`](docs/reference/architecture.md) — storage, RAG, providers, streaming, exports, IPC, and security details
- [`docs/reference/design-system.md`](docs/reference/design-system.md) — UI and theme contract
- [`docs/reference/terminology.md`](docs/reference/terminology.md) — author-facing vocabulary
- [`docs/reference/workflows.md`](docs/reference/workflows.md) — recipes for providers, packs, tasks, languages, and knowledge-base changes
- [`docs/reference/tool-presence.md`](docs/reference/tool-presence.md) — rules for exposing agent tools

When contributing, branch from `main` with a `feat/`, `fix/`, `chore/`, `docs/`, or `refactor/` prefix. Pull requests target `main`; the author merges after CI is green.

---

## Security and privacy model

Mac App Store edition: [Privacy Policy / 隐私政策](PRIVACY.md).

- Project documents and knowledge-base files remain in the selected local folder.
- Filesystem commands are fenced to explicitly scoped paths by the Tauri backend.
- API credentials are stored in the OS credential manager.
- AI, retrieval, and MCP requests go to the endpoints configured by the author.
- Optional semantic indexing sends eligible entry descriptions or document chunks to the selected retrieval service; default name/alias matching stays local.
- Protected edits, exports, transcription, command execution, and external MCP calls use approval cards or their explicit approval policies. AI and retrieval requests incur usage when run through their configured workflows.
- Imported and converted source files are never modified in place.
- Optional sync is self-hosted and uses explicit push/pull plans; it is not live collaborative editing.

As with any bring-your-own-provider application, content sent to an AI endpoint is subject to that provider's privacy and retention policies.

---

## Support and feedback / 支持与反馈

For help, bug reports, or feature requests, contact us through either channel:

- **Email / 邮箱:** [joycai@joycai.cn](mailto:joycai@joycai.cn)
- **GitHub Issues / 问题与建议:** [Joycai/simple-ai-writer/issues](https://github.com/Joycai/simple-ai-writer/issues)

使用过程中遇到问题，或希望提出功能建议，可以通过上述邮箱联系我们，也可以在 GitHub Issues 中提交反馈。提交问题时，请注明应用版本、操作系统版本、复现步骤及相关错误提示；无需 GitHub 账号也可以通过邮件获得支持。

Please include the app version, operating system version, steps to reproduce, and any relevant error messages. Email support does not require a GitHub account. 请勿在公开反馈中附上 API 密钥、密码或私人文档 / Do not include API keys, passwords, or private documents in public reports.

---

## License

Simple AI Writer is available under the [MIT License](./LICENSE).
