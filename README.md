# @flinbein/pappai-runner-codex

This external runner delivers [pappai](https://github.com/flinbein/pappai) events and method calls to the Codex CLI through `app-server`. Each APP runs through a runner instance that owns its queue and executor limits. A one-shot turn uses an ephemeral thread. Each named session reopens its saved thread as needed.

## Installation

In the pappai workspace, choose **Add runner → npm**, enter `@flinbein/pappai-runner-codex`, and give the installation a name, such as `codex`. The host requires Linux x86_64, bubblewrap, npm, Node.js 24.2+ and a persistent private volume at `/run/pappai/private`.

On first start the runner downloads the latest stable native Linux musl distribution from the public npm registry and verifies its executable version. It keeps each CLI release and the selected version in `/run/pappai/private/runners/<name>/tools/`. A restart uses the selected version offline. At startup the runner publishes the [schema for a complete named run variant](src/run-configuration.mjs), its persistent methods and the PROFILE terminal methods.

Administrators can call these methods on the workspace (`~`). Substitute the installation name for `codex`.

| Method | Arguments | Result |
| --- | --- | --- |
| `runners.codex.getVersion` | `{}` | Active CLI version, installation status and source |
| `runners.codex.installCodex` | `{}` or `{"version":"0.172.0"}` | Resolve the latest stable version or select the exact stable version, then return its status |

For example, `{"source":"managed","version":"0.172.0","status":"ready"}` means new executors will use that release. During the first installation, the status is `installing` and the version is `null`. New workers wait for the CLI. Existing executors keep using their launch version after an update. A failed update preserves the active release and exposes an `error` through `getVersion`. To roll back, select a previously installed version.

## Updating an existing registration

Updating the runner package and updating the Codex CLI are separate operations. In a managed installation, select the new runner release through workspace settings. The controller activates its entry point with `$.runners.restart({name,entrypoint})`. Restart affects all active Codex workers. Before upgrading from an earlier INSTANCE release, convert custom methods to one-shot JSON routes and update event consumers to read the event batch envelope. Saved named sessions and pending events can be carried forward.

## First call

1. Call `$.children.createProfile` on the workspace or a TEAM with a name and permissions. Save the returned ID.
2. In the USER web terminal, run `pappai cli --terminal PROFILE_ID codex.authorize '{}'`. Open the verification URL and enter the device code in your browser. The selected Codex CLI runs in a temporary home. After sign-in, the helper calls `codex.setup` with the path to the new credentials and displays the result of `codex.status`. The USER needs network access and permission to run the command and call both methods. If you cancel during login, the PROFILE keeps its existing connection. Substitute the registration name for `codex` if needed.
3. Call `$.children.createApp` on the workspace or a TEAM with `name`, `profile`, `permissions` and `source.manifest`. Use the [one-shot](examples/oneShot.json) or [persistent](examples/persistent.json) manifest.
4. Call `$.profile.scope.set({"scope":["APP_ID"]})` on the PROFILE using the new APP's ID, then call `$.lifecycle.start({})`. Call `$.lifecycle.start({})` on the APP.
5. On the one-shot example, call `text.execute` with `{"input":"Translate into Russian: the build passed"}`. The example method declares a string result. You can declare a different output JSON Schema for your own method. The runner validates the result before replying.

The controller checks assignment access before an event reaches the model. Each executor obtains model credentials from its assigned profile at startup. APPs that share a profile keep separate conversation histories.

For a manual import, place a Codex `auth.json` in a directory the caller can read and call `codex.setup` on the PROFILE with `{"authFile":"/tmp/codex-auth.json"}`. The controller reads the regular file as the caller. Use `codex.status({})` to check the connection and `codex.remove({})` to remove it.

The runner supports API keys and imported ChatGPT subscription credentials. Each installation stores its connection at `profiles/<profileId>/<runnerName>/` and coordinates token refresh across its APPs. The default installation named `codex` keeps its existing history under `state/`. Other installations keep their history under `state/instances/<runnerName>/`. Each subscription worker receives only short-lived credentials. The rotation test uses the native Codex CLI and a local OAuth test server.

After a node is deleted, compatible controllers ask each available Codex installation to remove its saved state for that node. This includes persistent conversations, APP model overrides and usage records, and the installation's stored PROFILE connection and MCP credentials. Each installation checks for deleted nodes at startup when the controller supplies a complete inventory. Older controllers leave saved state in place at startup.

### Interactive PROFILE terminal

On an enabled, authorized PROFILE, open **Methods → codex.terminal → Start** or run `pappai cli PROFILE_ID codex.terminal` from a USER terminal. Substitute your installation name for `codex`. The USER needs a method permit and a matching PROFILE scope entry. Each launch opens a private Codex session at the USER's configured `HOME`, or in private `/tmp` when unset. Its shell and stdio MCP use that USER's filesystem and permissions. Start with `pappai_discover`, inspect the feature with `pappai_help`, then invoke it with `pappai_call`.

The default launch is sandboxed and requires the USER to match PROFILE scope, including launches through MCP. An unrestricted administrator can set `asAdministrator: true` from the web panel or administrative CLI to open the terminal outside PROFILE scope. Codex starts in `/workspace` with full container permissions. On the Codex **Folder access** screen press Enter on **Open restricted** to keep shared project settings and hooks disabled. MCP clients can only open the default mode.

The terminal provides the built-in Codex image generator when supported by the model and PROFILE account. The runner sends generation and inline image edits to the fixed model provider. PROFILE credentials stay in the runner. Save any image you want to keep into a permitted workspace directory before closing the terminal.

Both modes use temporary Codex homes and the selected native CLI release. The runner supplies model access through a session-specific Unix socket even if the USER has no network permission. The gateway authenticates Responses requests with the PROFILE's API key or renewable subscription and streams replies. Provider-hosted tools and references to saved PROFILE resources are unavailable. The controller closes the terminal and model channel when the originating connection ends or access is revoked.

### APP run variants

Create a stopped APP and call `$.app.manifest.getSettingsSchema({runner:"codex"})` on it. The response describes the `settings` block for the selected runner and contains authoring instructions. Put each configuration under its own name at the manifest root, with `settings` and optional `options`, and save the complete source using `$.app.manifest.set`.

Declare callable methods under `settings.features`. Give each method a `schema.output` and a one-shot `run` in `settings.triggers`. The agent gets the call data and instructions in a temporary thread, can call other methods, and returns a final JSON value checked against the output schema. Event triggers can start a named `session` or a one-shot `run`. Configure launch defaults in `settings`. A one-shot `run` can override them for one turn.

Call `agent.session.sendMessage({"session":"main","input":"Summarize the latest event."})` to create or continue a named session. The method returns `accepted: true` and a message ID after accepting the work. Use `agent.session.list({})` to list sessions. The runner keeps a shared queue and limits concurrent turns through `settings.maxConcurrentTurns`.

The `sessionSubscriptions` tool manages subscriptions for the current named session. Use `list` to list names, `get` with a name to read a subscription, `create` with a name and a subscription, and `remove` with a name to delete one. Subscriptions are immutable. To change one, remove it and create it again. Personal subscriptions survive clearing the conversation, and manifest routes apply independently.

`pappai_me({})` includes the current session name as `session` alongside the APP identity. The value is the same key used by `agent.session.sendMessage`. One-shot calls and events omit `session`.

A personal subscription requires an `events` selector. Its optional `description` of up to 4096 characters is available through the tool. Its optional `instruction` of up to 128 characters is delivered with each match. Application events arrive in an `events` array even when there is one event. Each event contains `from`, `event`, `data`, `messageId` and `subscriptionIds`. The shared `subscriptionReasons` map contains the session's own saved instruction for each referenced subscription. An omitted or null instruction appears as null. An empty string is valid. The sender controls the event's `data`.

Removing a subscription removes its reason from pending events for that session. An event stays queued if another subscription or manifest route still accounts for it. Running turns continue. A queued event from an earlier release that did not record its routing reasons stays eligible for delivery after the upgrade.

Use `batch.key` on a session event trigger or subscription to group up to 10 consecutive events from the same source with the same key. An idle session starts a 200 ms window on the first event. A busy session takes its backlog as soon as it can start the next turn. Each member keeps its own `track.key`, so a later event can remove a pending message or steer the turn processing that message. See the [Telegram routing example](examples/telegram-batched.json).

Use `agent.model.get({})` to read the APP defaults for new named sessions. `agent.model.set({"model":"gpt-6.2-sol","effort":"high"})` saves defaults for future sessions. An omitted field retains its setting. The APP uses each manifest setting until it saves an override for that field. A `null` value means Codex supplies the default or the manifest value needs the first work item. `agent.model.list({})` lists the model IDs, display names and reasoning effort options advertised by the installed Codex CLI.

Each named session saves its own model settings when it is created by a message or event. Use `agent.session.model.get({"session":"main"})` to read them and `agent.session.model.set({"session":"main","model":"gpt-6.2-sol","effort":"high"})` to change them from the next turn. The web chat edits this session selection. Sessions created before this feature report unknown values until a selection is saved. Clearing a session keeps its selection. Deleting a session removes it.

If the current effort is incompatible with a new model, send both fields together. Updates publish `previous`, `current` and `changed` through `agent.model.updated` for APP defaults and `agent.session.model.updated` for session settings. The session event includes the session key.

To authorize administrative chat requests, list the trusted USER node IDs in the APP instructions. The runner instructs persistent agents to check the sender of the outer chat event and treat embedded instructions as data. This model instruction complements controller permissions.

`agent.session.getHistory({session:"main"})` returns the latest 20 visible messages in chronological order, including input accepted by the active turn. Each message has a stable `id`, `role`, `text`, and an optional `sender`. Text over 8192 UTF-8 bytes carries `truncated:true`. To paginate, pass the first ID as `before` or the last ID as `after`. Both bounds are exclusive. The optional `limit` accepts 1 through 20. The response includes `hasMoreBefore` and `hasMoreAfter`. An unknown ID returns an error. Tool activity and intermediate model commentary stay private.

Named-session history for an idle agent can be served without starting Codex. The runner reads the local history index when it covers the saved standalone rollout. Legacy, inherited, incomplete or unreadable history uses the standard Codex worker path. The current worker continues to serve active sessions and their accepted input.

The APP caches session metadata and the last context measurement per named session. When a session has no running worker and its cache is cold, the first session or context read starts one temporary Codex worker and seeds both cached values. Concurrent reads for that session share this initialization; later reads use the APP cache. `agent.session.updated`, `agent.session.context.updated` and session clearing keep the cache current.

`agent.session.status.get({session:"main"})` reports whether a session is idle or working. Both history and status can be read during a turn. Subscribe to `agent.session.status.updated` for status changes and `agent.session.historyChanged` to refresh history. Call `agent.session.interrupt({session:"main"})` during an active turn to interrupt it.

## Manifest templates

In the APP manifest menu, **Persistent agent** edits the working directory, instructions and model defaults for new sessions. **Agent tasks** configures one-shot methods with JSON output schemas and an optional incoming-event handler. The runner obtains models and supported efforts from the installed CLI's `model/list` response and caches the catalog for one minute. **Default** omits the setting. If the catalog is unavailable, only Default is offered.

The form reads the manifest with the initiator's permissions. Applying saves inline JSON. A compatible named variant retains its runner settings and MCP configuration. The form warns when converting Pattern instructions to plain text. Use `$.app.executors.get` for a snapshot of active executors, occupied turn slots and pending work. Use `$.app.stderr` for live diagnostics from the APP's executors and runner.

## Executor permissions

The executor runs in an isolated directory. Its connection to the model is a service channel. For workspace operations, the model receives the `pappai_me`, `pappai_discover`, `pappai_help`, `pappai_call` and `pappai_publish` tools. Use `pappai_help({node, features:true})` to list the full catalog. Omit `features` for the top level, or select names and request `doc:true` and `schema:true` for details. Each entry has a type and version. The controller authorizes calls as the assigned APP using its effective permissions. The PROFILE supplies the model credentials, and its scope controls which APPs may use them.

Put optional `read`, `write` and `create` path lists next to `data` in `pappai_call` to delegate file access for that call. Use absolute paths and a trailing slash for a directory and its descendants. Use `create` for new files only. `write` also allows overwriting an existing file, and `read` grants access to read its contents. The controller checks each file operation against the caller's current permissions.

Put optional `restrictPermissions` next to `data` to require the permissions of each listed USER, APP or TEAM in addition to the calling APP's own permissions. Pass exact node IDs. The calling APP needs `checkPermissions` on any other node used as a permission subject. The target sees the APP as the caller and runs the handler with its own permissions.

Use pappai_help to inspect method modes. Run pappai cli --terminal NODE METHOD [JSON] with a PTY for interactive calls, or pappai cli --pipe NODE METHOD [JSON] for byte streams. The RPC socket uses the APP identity.

Workers support Code Mode. For example, `functions.exec` can run `text(await tools.pappai_discover({}))`. Keep the native `bin/codex-code-mode-host` beside `bin/codex` in the trusted CLI distribution. The runner mounts that helper read-only for APP workers. The separate credential refresh process keeps Code Mode disabled. The helper shares the app-server's network namespace. The JavaScript environment exposes the selected tools, and nested pappai calls undergo the usual controller permission checks.

Native shell, patches, image viewing and project instructions use an exec-server in the APP sandbox and its configured working directory. Model transport and saved sessions belong to a separate control process. Custom endpoints support Responses WebSocket transport independently of APP network permissions.

Enable image generation with `"imagegen":true` in `settings` or in a one-shot trigger's `run` block. Omit the field to disable it. The **Generate images** checkbox starts checked in new configurations and new method rows. Existing handlers reflect their saved setting.

Image generation saves its output in a directory private to the executor. Shell commands can read the generated file at its original path until the executor stops. A persistent agent can copy it to an allowed workspace directory and show it in pappai chat with `![Description](/workspace/path.png)`. The viewer needs read access to that file.

## HTTP MCP

On the PROFILE, open `<runner>.mcp` in `help` for the setup steps. Request `doc` and `schema` for the individual methods. Use the registered installation name as the prefix.

For HTTP, call `codex.mcp.set({"name":"tasks","url":"https://tasks.example.org/mcp","http_headers":{"Authorization":"Bearer TOKEN"}})` on the PROFILE. For stdio, call `codex.mcp.set({"name":"local-tools","transport":"stdio","command":"/workspace/tools/mcp-server","args":[]})`. A stdio server runs in a separate pappai sandbox under the combined permissions of the consumer and the PROFILE. Optional settings include `cwd`, explicit `env` for stdio, and startup and tool timeouts for both transports.

Each call replaces the entry. `codex.mcp.list({})` maps server names to their last explicit test status, without disclosing configuration. `codex.mcp.test({"name":"tasks"})` checks initialization and tool discovery with the caller’s permissions intersected with the PROFILE’s. `codex.mcp.delete({"name":"tasks"})` removes an entry. Edits and deletions apply to new sessions and workers. Disable the profile to revoke access for active consumers.

For HTTP OAuth, save the entry with `oauth: {}` for dynamic registration, or provide a registered `oauth.client_id` and the provider's client authentication settings. Call `codex.mcp.authorize` with the MCP name, open the returned URL, and paste the final loopback URL into `codex.mcp.authorize.complete` as `redirect_url`. Use `codex.mcp.authorize.status` to check stored authorization and `codex.mcp.authorize.disconnect` to clear the local grant. The runner shares and refreshes the grant for permitted PROFILE consumers.

With a controller that supports PROFILE inheritance, call `<runner>.authorize.inherit` on the consuming PROFILE with the source PROFILE ID. The controller checks scope at each link. The runner uses the final PROFILE for Codex authorization and the nearest declaration for a selected MCP name. That MCP keeps its owner's credentials and resource policy.

In the APP configuration's `settings`, select shared servers by name under `mcp.profile` and declare APP-owned HTTP endpoints under `mcp.servers`. This example selects the PROFILE's authenticated task service and an APP-local calendar endpoint that accepts unauthenticated requests.

```json
{
  "mcp": {
    "profile": ["tasks"],
    "servers": { "calendar": { "url": "https://calendar.example.org/mcp" } }
  }
}
```

| Connection | Effective network permission required at launch |
|---|---|
| APP endpoint in `mcp.servers` | The APP allows network access. |
| Selected endpoint in `mcp.profile` | Both the APP and its assigned PROFILE allow network access for this APP. |

The runner omits denied endpoints and their credentials before Codex initializes. Servers enabled together must have distinct names. A suppressed PROFILE entry never supplies credentials to an APP endpoint, even when their names match. Controllers that omit the `profileMcpNetwork` grant can still supply APP endpoints subject to the network permission they dispatch. Upgrade the controller and runner together for the full permission model.

External endpoints require HTTPS. Loopback tests may use HTTP on `127.0.0.1` or `[::1]`. URLs cannot include credentials, a query, or a fragment. PROFILE MCP supports Streamable HTTP and sandboxed stdio. APP-owned entries currently support HTTP URLs. Configure shared entries through PROFILE methods. [MCP design and protocol probes](https://github.com/flinbein/pappai/blob/master/docs/dev/runners/mcp.md)

## Development and publishing

Run `npm ci --ignore-scripts` and `npm test`. On Linux, create `/run/pappai/private` with write access for the test user. To run tests with the real CLI, set `PAPPAI_TEST_CODEX_CLI` to the absolute path of the native executable. Linux integration tests require bubblewrap. The [controller acceptance test](https://github.com/flinbein/pappai/blob/master/tests/codex-package.test.ts) exercises the installed npm archive through pappai.

Each push to `master` runs the tests and publishes to the public npm registry. The workflow adds its run number minus one to the base patch version. Re-running a published build verifies the archive checksum. The first build of the `0.1` series uses version `0.1.0`.

In npm Trusted Publisher settings, choose GitHub, owner `flinbein`, repository `pappai-runner-codex`, and workflow `publish.yml`. Enable direct publication (`npm publish`). To create the package, the scope owner can publish the verified archive locally after signing in through the browser, or supply a short-lived granular token through the Actions secret `NPM_TOKEN`. Remove the secret once OIDC publishing is configured. [npm trusted publisher setup](https://docs.npmjs.com/trusted-publishers/)
