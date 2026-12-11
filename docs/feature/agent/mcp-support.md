# MCP servers

> **Status: `partial`.** Streamable HTTP tool discovery, approved calls, and Desktop OAuth 2.0 (PKCE S256 + loopback + RFC 9728/8414 discovery + silent refresh + revocation) are built. Stdio, legacy HTTP+SSE, DCR (RFC 7591), resources/prompts browsing, sampling, form elicitation (Phase 2), and the stateless 2026 protocol remain outside this version.

## Author workflow

Enable MCP under Settings → AI configuration → Labs, then open **MCP services**
in the AI navigation group. Add/edit a service with a form, or preview a standard
`mcpServers` JSON import. Replacing a same-name service requires an explicit choice. Test connection performs
only `initialize`, `notifications/initialized`, and paginated `tools/list`, then
closes the session. It never calls a tool or generates an image.

```json
{
  "mcpServers": {
    "joycai-images": {
      "url": "http://127.0.0.1:39287/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

Open a project and ask the chat assistant (or a non-batch Agent task) to use the
server. A sole enabled server is selected automatically; discovery returns all
input schemas together when the catalogue fits 12,000 characters. Larger services
return a compact index and accept individual schema requests. It then proposes a
call with the exact server URL, tool, and arguments visible on an approval card.
Remote calls ask by default, including reads and polling. The card also offers
**Allow for this session** (or **Allow for this task** on a task panel) for this
server's currently discovered tools, including paid calls. This dedicated grant
is bound to the conversation/run, server identity, URL, configuration revision
and each tool's definition. New or changed tools ask again; execution still checks
the live definition. It survives chat turns, but is never persisted or restored;
closing/clearing a conversation, switching projects or restarting clears it.
The auto-approval indicator lists allowed servers and revokes grants in one click.
As with existing grants, only one surface holds the active grant at a time.
Server annotations never grant permission, and prose/shell/image grants do not
cover MCP. This is deliberately an explicit server-wide author choice, since
requiring repeated cards for model queries and job polling obscures the workflow.

For joycai-images the sequence is `list_models` → `get_model_schema` →
`generate_image` → `get_generation` → `read_generation_image`. The server owns
queued jobs; a successful submission is not a finished image. Use its `requestId`
contract if a retry is needed, poll its returned task ID, and request
`preview: false` when the original image is wanted. Stopping an HTTP request or
closing a session does not cancel a durable job; `cancel_generation` is a separate
approved call. Charges are external, unknown to the app, and not entered into its
LLM usage ledger.

### Maintain MCP settings from chat

Use `/settings` in the desktop chat assistant to list, add, rename, change the
endpoint of, or disable an MCP server. For example, `/settings add an MCP server
named images at https://example.com/mcp`. Start each follow-up with `/settings` as
well. Changes require an individual approval
showing the effective name, URL, and enabled state. The save uses the same
validation and revision checks as the settings pane. New services and changed
endpoints are saved disabled so the assistant cannot connect to a new address
with stored credentials. Use the MCP settings pane to manage credentials, enable
services, check connections, and delete entries.

The current composer command opts the turn into the local configuration schema
without requiring MCP Beta or an existing server. Ordinary chat requests do
not carry this schema. Configuration turns carry only the configuration tool and keep the response
with the main assistant, which reports the result of the approved write.

## Design and boundaries

- `lib/mcp/config.ts`: only metadata in `app:mcpServers`; Beta and server list are
  machine-local preferences excluded from backup and import. Header credentials
  and OAuth secrets are stored as one JSON payload per server under `mcp:<id>`
  in the existing OS keyring (header maps for `headers` auth, or the OAuth
  envelope `{ __mcpAuth: "oauth", clientSecret?, refreshToken? }` for `oauth`
  auth). No token, header value, client secret, or sample credential is shipped
  in source. A confirmed database write (`writePrefConfirmed`) registers a
  disabled server before its secret is saved. Failed secret writes leave the
  server disabled. Removal and app reset erase the keyring account before
  discarding its record. `parseMcpImport` accepts `url` or `serverUrl` and an
  optional `oauth` block (`clientId`, `clientSecret`, `scopes`, optional
  endpoints/resource).
- Endpoint validation accepts HTTPS and loopback HTTP, rejects credentials,
  query strings and fragments in URLs, and reserves protocol headers. Redirects
  are disabled both through Fetch and the Tauri HTTP plugin's `maxRedirections`;
  Fetch's `redirect` alone does not control the native plugin.
- Native requests explicitly omit the synthetic webview `Origin`: the Tauri
  HTTP plugin interprets an empty `Origin` as removal with its existing
  `unsafe-headers` feature. The shared HTTP helper otherwise supplies
  `http://localhost` for Ollama, which joycai-images rejects with HTTP 403.
  MCP is a native client; no browser-origin allowlist is changed on the server.
  Browser/Node requests do not receive this native-only header directive.
- `client.ts`: one short-lived session per operation, no shared connection across
  chats. Implements MCP 2025-03-26 / 2025-06-18 / 2025-11-25 initialization,
  plus compatibility with HTTP endpoints negotiating 2024-11-05,
  negotiated version/session headers, JSON and streamed SSE responses, cursor
  pagination, cancellation, bounded responses and best-effort session DELETE.
  Discovery is capped at 30 seconds; an approved operation at 120 seconds.
  The parser completes as soon as the matching response arrives, even if SSE
  remains open. Unsupported server requests fail explicitly.
- On OAuth servers, `connect()` (`initialize`) allows at most one forced token
  refresh when the server returns HTTP 401; `tools/call` never retries on any
  error, because a lost response or HTTP 404/401 may follow a billable
  submission and repeating it blindly can duplicate side effects or charges.
  Authentication/protocol errors never echo response bodies into the transcript.
- `agent/toolTable/mcp.ts`: two compact resident tools, `discover_mcp_tools` and
  `call_mcp_tool`. External schemas arrive as tool results on demand, never as
  unbounded additions to every round's fixed header. Server names are selected
  from configuration; the model cannot supply arbitrary endpoint URLs or headers.
- `routing.ts`: explicit `mcp` surface opt-in, desktop environment, Beta enabled,
  and at least one enabled server. Chat and non-batch Agent tasks opt in;
  roleplay, batch jobs and subagents do not inherit the permission. Context
  estimates price the same bridge tools. Off means absent.
- `tools.ts`: discovery and proposal construction do not call external tools.
  Catalogue requests use the shared persistent directory keyed by server identity
  and connection revision; approval always rechecks live tools.
  This saves connections without caching executions or retrying paid operations.
  If the compact index's combined descriptions exceed 48,000 characters, it
  falls back to tool names only. A per-description cap alone is insufficient
  for a 256-tool server; throwing before returning names would ask the assistant
  to select a name it has never received. Individual schema lookups retain the
  response limit and full definitions. A 256-tool regression covers the fallback
  and subsequent selective schema lookup through the same run cache.
  `proposalApply.ts` dispatches the approved call. It checks endpoint identity,
  configuration revision and discovered tool schema again before execution;
  changing any invalidates the pending approval. Calls serialize with other
  approval tools. Existing run-scoped approval cleanup handles rejection/Stop.
- `results.ts`: saves PNG/JPEG/WebP/GIF content blocks under unique
  `assets/mcp/<uuid>-N.ext` filenames and a full text/structured result under
  `.ai-writer/tmp/mcp/`. Tool history contains a bounded report and local paths,
  not inline image base64. Identical text JSON and structuredContent are included
  only once, saving history tokens without dropping distinct text. The first image is attached to the originating chat
  turn through the existing image receipt; all image paths are in the report.
  Unsupported binary content is reported. Resource links are not fetched, and
  server-returned filenames are never used as write destinations. The app keeps
  returned bytes even if Stop arrives after a successful response.
  Every result ends with an app-owned image receipt, outside the truncation
  budget: saved bytes name the project assets the chat can display; metadata-only
  results explicitly say that no image was attached and direct the assistant to
  retrieve existing outputs through the server's image-reading tool. This is
  necessary because `get_generation` can report `completed` with an external
  filesystem path and `joycai://` URI, neither of which is a chat attachment.
  On 2026-10-14 a real conversation stopped at that status response and embedded
  the external path, so the chat correctly refused it. Keep the project path
  fence; finish `read_generation_image` instead of granting arbitrary filesystem
  access or reissuing a paid generation. Retrieval remains a separate approved
  call (or uses the existing explicit session grant), never an implicit extra
  call hidden inside polling. Original bytes use `preview: false`.

## OAuth 2.0 and Google Slides MCP

Desktop OAuth 2.0 support lives in `src/lib/mcp/oauth.ts` on top of the shared
PKCE and loopback primitives, enabling authenticated Streamable HTTP servers such
as Google Slides MCP without embedding tokens in preferences or project files.

### Shared PKCE and loopback primitives

- `src/lib/oauth/pkce.ts` provides RFC 7636 PKCE (`S256`) verifier/challenge
  generation (`generateCodeVerifier`, `deriveCodeChallenge`), random `state`
  generation (`generateOAuthState`), system browser launch (`openAuthorizationUrl`),
  and loopback listener lifecycle wrappers (`startLoopbackSession`,
  `waitLoopbackSession`, `cancelLoopbackSession`) backed by `src-tauri/src/oauth.rs`
  (`oauth_loopback_start`, `oauth_loopback_wait`, `oauth_loopback_cancel`).
- Both `src/lib/googleSlides/oauth.ts` and `src/lib/mcp/oauth.ts` share this
  module so loopback state validation, static localized callback pages, and
  cancellation behave identically across OAuth integrations.

### Keyring storage envelope and token isolation

- Persistent OAuth secrets are stored in the OS keyring under `mcp:<id>` as a
  JSON envelope: `{ __mcpAuth: "oauth", clientSecret?, refreshToken? }`
  (`lib/mcp/config.ts` `writeOAuthSecrets` / `loadMcpOAuthSecrets`).
- `access_token` is never written to the keyring, `config.db`, preferences,
  or logs; it stays strictly in process memory (`tokenCache` in
  `src/lib/mcp/oauth.ts`), keyed by `${server.id}:${connectionRevision(server)}`.
- Non-secret state (`clientId`, `scopes`, optional custom endpoints/resource,
  `hasClientSecret`, `authorized`, `authorizedAt`, `expired`) lives in
  `app:mcpServers` alongside the server entry.

### Discovery order and transport security

- If both `authorizationEndpoint` and `tokenEndpoint` are configured on the
  server, `authorizeMcpServer` uses those manual endpoints directly without
  running discovery.
- Otherwise `discoverMcpOAuthMetadata` follows this order:
  1. Fetch RFC 9728 Protected Resource Metadata from
     `<origin>/.well-known/oauth-protected-resource<pathname>`.
  2. If absent, probe the MCP endpoint with an unauthenticated `POST`
     `initialize` request; on HTTP 401 with a `WWW-Authenticate`
     `resource_metadata` parameter, fetch that metadata URL.
  3. Resolve the first valid issuer from `authorization_servers` and query
     RFC 8414 (`/.well-known/oauth-authorization-server<issuerPath>`) and OIDC
     discovery (`/.well-known/openid-configuration` variants) for
     `authorization_endpoint`, `token_endpoint`, and optional
     `revocation_endpoint` / `scopes_supported`.
- All discovery and token endpoints must pass `endpoint()` validation (HTTPS or
  loopback HTTP only, no credentials/query/fragment), and all OAuth HTTP calls
  run through `lib/http.ts` (`purpose: "mcp"`) with `redirect: "error"` and
  `maxRedirections: 0` and omit synthetic `Origin` on Tauri native requests.

### Refresh, retry, and `invalid_grant` invariants

- **Proactive refresh & deduplication**: `getMcpAccessToken` refreshes when the
  cached token is missing or within 60 seconds of expiry (`REFRESH_MARGIN_MS =
  60_000`), deduplicating concurrent refreshes per
  `${server.id}:${connectionRevision}` via `inFlightRefresh`.
- **Single retry on `initialize` only**: `McpClient.connect()` retries
  `initialize` at most once with `forceRefresh: true` if it receives HTTP 401.
  `tools/call` **never** retries on 401 or any other error, preserving
  billing and side-effect safety.
- **`invalid_grant` / revocation handling**: HTTP 400 or 401 from the token
  endpoint during refresh deletes the cached access token, clears the stored
  `refreshToken` from `mcp:<id>` (preserving any `clientSecret`), and marks
  the server `{ authorized: false, expired: true }` (`McpError("oauth_reauth")`)
  so the UI prompts the author to re-authorize.
- **Disconnect & revocation**: `disconnectMcpOAuth` cancels any pending loopback
  flow, sends a best-effort RFC 7009 revocation `POST` (using
  `revocationEndpoint` or Google's `https://oauth2.googleapis.com/revoke`
  fallback), clears memory and keyring refresh tokens, and bumps
  `connectionRevision`.
- **Catalogue browsing**: `browseCatalogue` skips automatic background
  discovery for OAuth servers that are not yet authorized.

### Configuration change invalidation

- Saving an OAuth server (`saveMcpServer`) compares connection-defining fields:
  URL, `clientId`, `scopes`, `authorizationEndpoint`, `tokenEndpoint`,
  `resource`, and `clientSecret`.
- Changing any of those fields (or switching auth modes) clears stored refresh
  and in-memory access tokens, resets `authorized` / `expired` / `authorizedAt`,
  bumps `connectionRevision` (invalidating cached catalogues and session
  grants), and emits `onMcpConnectionReset` to clear `tokenCache` and cancel
  any pending loopback listener.

### Google Slides MCP specifics

- **Required Google Cloud APIs**: enable **both** `slides.googleapis.com`
  (Google Slides API) and `slidesmcp.googleapis.com` (Google Slides MCP).
- **Separate Desktop OAuth client**: create a **Desktop app** OAuth 2.0 client
  in Google Cloud Console and select **"Use this client for an AI-powered agent"**.
  This agent-enabled client is separate from the non-agent REST API client used
  by `src/lib/googleSlides/`.
- **Endpoint choice**: `GOOGLE_SLIDES_MCP_PRESET` defaults to
  `https://slidesmcp.googleapis.com/mcp/v1self` until MCP form elicitation is
  added in Phase 2; `https://slidesmcp.googleapis.com/mcp/v1` (`primaryUrl`) is
  selectable when desired.
- **Google OAuth parameters**: authorization requests to `accounts.google.com`
  set `access_type=offline` and `prompt=consent select_account` to obtain a
  refresh token, and omit the RFC 8707 `resource` parameter. Default preset
  scopes are `presentations.readonly` and `presentations` (with `drive.file`
  listed as a recommended scope).

### Redesigned MCP Settings UI

- The redesigned MCP Settings UI (reviewed in `prototypes/mcp-settings.html`
  alongside `src/components/settings/panes/McpServers.tsx`, `McpEditor.tsx`,
  and `McpImport.tsx`) organizes management into a **master-detail workspace**
  (searchable service rail + detail workbench that drills down to a single column
  on narrow viewports) with a **dedicated OAuth status strip** (`unauthorized` /
  `authorizing` / `authorized` / `expired` with Authorize, Cancel, Re-authorize,
  and Disconnect actions).
- The add/edit drawer provides **quick presets** (including Google Slides MCP
  with `/mcp/v1self` vs `/mcp/v1` endpoint switching and setup guidance) and
  **4-mode auth cards** (`none` / `bearer` / `headers` / `oauth`) instead of a
  raw dropdown.
- **JSON import** (`parseMcpImport` / `McpImport`) supports `serverUrl` in
  addition to `url`, and imports `oauth` blocks (`clientId`, `clientSecret`,
  `scopes`, and optional discovery/resource overrides) with per-server preview
  and explicit conflict confirmation.

## Validation and protocol references

Compatibility decision (2026-10-29): DashScope EnhancedSearch accepts single-endpoint
HTTP POST but returns `2024-11-05` to the latest-version initialize request. The
previous allowlist rejected this before discovery. Accept this known tool protocol
and propagate the negotiated version on subsequent requests; keep unknown versions
rejected. This follows [version negotiation](https://modelcontextprotocol.io/specification/2025-03-26/basic/lifecycle)
without claiming support for the separate legacy HTTP+SSE transport (GET endpoint
discovery and a separate POST URL). Do not reinitialize or retry tool calls to
downgrade. Regression tests cover all accepted versions, tool calls, session cleanup,
and sessionless discovery. Credentials are never committed as fixtures.
The patched client's opt-in live discovery test passed against EnhancedSearch:
initialize negotiated `2024-11-05`, the initialized notification succeeded, and
`tools/list` returned `search_pro`. No search tool was called. This check exercised
the application's client with Node fetch, not a packaged Tauri webview.

`lib/mcp/__tests__/` covers the JSON import shape, credential isolation, keyring
failures, revision invalidation, protocol negotiation, JSON/SSE, pagination,
request cancellation, no retry, approval/rejection, schema changes, error results,
and asset persistence. Session-grant tests cover turn continuity, revocation,
server/schema changes, new tools, surface isolation and task expiry. Routing, preference, reset and context-budget guards cover
integration with the app. `live.test.ts` is opt-in via `MCP_SMOKE_URL` and
`MCP_SMOKE_TOKEN` and performs discovery only.

Live checks on 2026-10-14:

- joycai-images 1.0.0 negotiated 2025-11-25 and returned six tools through the
  implemented client. The native macOS development app initially received 403
  because of its synthetic Origin; the native-only omission above fixed this.
- In an isolated project, imported the server through Settings (headers in the
  keyring), passed Test connection, and asked the chat assistant for one red
  apple on a pale blue background. Approved `list_models`, two
  `get_model_schema` reads, exactly one `generate_image` (Nano Banana 2,
  `imageSize: 1K`, `aspectRatio: 1:1`), `get_generation`, and
  `read_generation_image` with `preview: false` through the normal cards.
- Task `74be6d38-256c-49bb-9acf-36af2ad7bba4` completed with one 1024×1024 JPEG.
  The app saved `assets/mcp/17dafecf-08ad-4a56-81d8-464ff99d62be-1.jpg`
  (271,635 bytes), byte-for-byte identical to the server's original;
  SHA-256 `c54083e93d3ddf03a5701d5a9b50ceb00aa29e4b2f0f8a3460786f5eeb0e10a0`.
- Visually verified the chat thumbnail and full-resolution in-app lightbox,
  then quit/relaunched the app and reopened the project: the saved conversation
  and image preview remained available. This was a real generation, not a mock.
  Credentials and generated test assets are not repository fixtures.
- Regression run: 6,393 frontend tests passed (one skipped; opt-in live probes
  excluded), TypeScript check and app/prototype production builds passed.

Discovery/session-grant regression (2026-10-14): 6,430 offline tests passed,
including catalogue batching/fallback, run-cache isolation, result deduplication
and explicit session grants. TypeScript and app/prototype production builds
passed. Live provider probes were excluded; this change did not run a paid
image-generation validation.

Protocol: [Streamable HTTP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools).
This implementation deliberately targets the server's negotiated session-based
protocol family; it does not claim support for the newer stateless transport.

## Management and persistent catalogues (2026-10-29)

The implemented design is recorded in [mcp-management-ui-plan.md](mcp-management-ui-plan.md).
The management page has a searchable service list, connection details, tool parameter tables,
complete JSON Schema, explicit edit/delete actions and per-service errors. The lab retains
only the Beta gate and a navigation link. Disabled services and Beta-off configurations
remain editable and locally browsable; only explicit checks can network while disabled.

Credential editing loads header names only. Each saved header is kept, replaced or removed
explicitly. Mutations serialize, check the editor revision, register a disabled account
before keyring writes and re-enable only after success. Name/enable changes invalidate
approvals but retain the connection revision; URL/header edits invalidate both.

`catalogueDb.ts` uses a separate `mcp_catalogues` table in machine-local `config.db`.
This replaces the proposed JSON files: the existing SQL transaction bridge provides atomic
replacement plus 64 MiB total eviction without a new file-scope permission. Each snapshot
is capped at 8 MiB; larger catalogues remain in memory with a visible unsaved notice. The
table is excluded from configuration backups and cleared on app reset. Snapshots contain
only tool definitions, protocol/server metadata and successful fetch time, never headers,
call results, session ids or grants. Corrupt/foreign snapshots are ignored.

Settings, slash browsing and agent discovery share snapshots and in-flight requests, with
a concurrency cap of two. Reading fresh snapshots does not request the server. Visible
stale/missing catalogues refresh after 24 hours, with a five-minute automatic failure
cooldown; manual refresh bypasses cooldown. Failed/cancelled requests preserve the previous
catalogue and timestamp. Each consumer can cancel its own wait; the last consumer aborts
the request. Config edits/removal reject late results. Startup does not eagerly contact all
services. Manual checks do not call tools. Agent discovery refreshes stale snapshots and
fails if refresh fails (stale snapshots remain available for UI browsing only).

Every execution retains the live definition check and existing approval rules. A changed
tool invalidates the shared snapshot and requires a new proposal. Cache freshness never
substitutes for execution authorization; no automatic retry of a tool call was added.

## Chat slash commands

The chat composer offers `/help`, `/mcp`, `/imageGen` and
`/<server>:<tool>` shortcuts. `/help` and `/mcp` are local browsing actions,
requiring no conversational model request. `/mcp` lists configured servers;
**Load tools** performs bounded discovery only, with per-server loading, error,
disabled and not-loaded states. **Refresh** replaces the catalogue. Counts refer
to discovered tools, never an assumed zero. Catalogues share the persistent directory with Settings. Changing chats does not
discard snapshots; changing the endpoint or credentials invalidates them.
Server/tool names are URL-encoded within shortcuts so spaces and colons cannot
create ambiguous selections. Tool descriptions render as plain text.

Selecting a command replaces only its editable prefix and preserves the request,
including whitespace and multiline text. Unrecognized slash-prefixed prose and
file paths remain ordinary chat messages. Arrow keys select, Enter
completes a partial command or submits an already complete command, Escape dismisses, and forward Tab explicitly enters the catalogue
buttons. The panel follows the textarea in DOM order, while CSS places it
visually above; subsequent Tabs reach the footer without cycling back through the
input. The menu floats above the composer and scrolls within the available viewport
height, so opening it cannot push the input or send controls below the window.
Submitting or selecting `/help` or `/mcp` opens a separate local dialog and consumes
only the command prefix (trailing draft text is preserved). Help explains usage; MCP
shows configured servers and explicit Load/Refresh actions. Typing only shows completion
suggestions. This separates discovery from execution: focusing an already visible menu
provided no observable feedback. Local Enter is handled before running-chat queuing;
these commands do not send a model request. Exact commands pass through to submission instead of repeatedly
inserting the same prefix. Shift+Tab retains native backward traversal. Add a natural
language request after an execution command, then send. The first version expands
that command into an explicit request to the existing assistant (the transcript
keeps the author’s original command): MCP requests identify the exact server/tool and request current
schema discovery; image requests select the built-in `generate_image` route.
This remains model-mediated argument preparation, not a deterministic direct
RPC. Missing required details are requested by the assistant. This choice reuses
the existing tool approvals, destination selection, image receipts and session
grants rather than creating a second execution path. No slash command grants
approval. Image availability comes from the same planned routing as the chat.
All command surfaces use theme tokens, and descriptions/status/help are localized.
