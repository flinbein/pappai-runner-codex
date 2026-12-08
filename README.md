# @flinbein/pappai-runner-codex

This external runner delivers [pappai](https://github.com/flinbein/pappai) events and method calls to the Codex CLI through `app-server`. A one-shot executor creates an ephemeral thread for a single assignment. A persistent executor processes turns sequentially in one thread and resumes it after a process restart.

## Installation

In the pappai workspace, choose **Add runner → npm**, enter `@flinbein/pappai-runner-codex`, and give the installation a name, such as `codex`. The host requires Linux x86_64, bubblewrap, npm, Node.js 24.2+ and a persistent private volume at `/run/pappai/private`.

On first start the runner downloads the latest stable native Linux musl distribution from the public npm registry and verifies its executable version. It keeps each CLI release and the selected version in `/run/pappai/private/runners/<name>/tools/`. A restart uses the selected version offline. At startup the runner publishes the [schema for a complete named run variant](src/run-configuration.mjs), its persistent methods and the PROFILE terminal methods.

Administrators can call these methods on the workspace (`~`). Substitute the installation name for `codex`.

| Method | Arguments | Result |
| --- | --- | --- |
| `runners.codex.getVersion` | `{}` | Active CLI version, installation status and source |
| `runners.codex.installCodex` | `{}` or `{"version":"0.172.0"}` | Resolve the latest stable version or select the exact stable version, then return its status |

For example, `{"source":"managed","version":"0.172.0","status":"ready"}` means new executors will use that release. During the first installation, the status is `installing` and the version is `null`. New workers wait for the CLI. Existing executors keep using their launch version after an update. A failed update preserves the active release and exposes an `error` through `getVersion`. To roll back, select a previously installed version.

### Existing installations

Controllers with an existing manual registration continue to use its saved paths. For example, the following registration was supported by earlier controllers. Its externally installed CLI reports `"source":"configured"` in workspace settings on controllers that support runner methods.

```json
{
  "name": "codex",
  "entrypoint": "/run/pappai/private/runners/node_modules/@flinbein/pappai-runner-codex/src/index.mjs",
  "config": {
    "codexExecutablePath": "/run/pappai/private/tools/codex/0.170.0/bin/codex",
    "profilesDir": "/run/pappai/private/profiles",
    "stateDir": "/run/pappai/private/state"
  }
}
```

## Updating an existing registration

Updating the runner package and updating the Codex CLI are separate operations. In a managed installation, select the new runner release through workspace settings. The controller activates its entry point with `$.runners.restart({name,entrypoint})`. CLI selection, stored profile connections, and APP history persist across runner package updates.

For a manually installed runner, find its entry point with `$.runners.get({})` on the workspace. Wait for active Codex turns to finish, then use the administrator terminal to install the desired package version under the same npm prefix as the registered entry point. For example, for an entry point under `/run/pappai/private/runners/node_modules/`, use `npm install --prefix /run/pappai/private/runners --omit=dev --ignore-scripts --save-exact @flinbein/pappai-runner-codex@VERSION`. Replace `VERSION` with the release number.

Call `$.runners.restart({"name":"codex"})` on the workspace to load the installed package with its saved configuration. Restart affects all active Codex workers. Use the same procedure with the previous package version to roll back.

When upgrading the workspace tools of a persistent session on Codex CLI 0.170.0, stop the controller, back up the runner state directory and run `node <installed-package>/scripts/upgrade-thread-tools.mjs <app-state>` for each persistent APP state directory before starting the new controller. Codex stores dynamic tool definitions at thread creation. The script installs the current tool catalog in stored rollout metadata and the SQLite index. It replaces each rollout atomically, preserving all conversation records after the header. A repeated invocation reports zero updates. Restore the backup if rolling back both packages. Fresh installations and one-shot APPs can skip this step.

## First call

1. Call `$.children.createProfile` on the workspace or a TEAM with a name and permissions. Save the returned ID.
2. In the USER web terminal, run `pappai cli --terminal PROFILE_ID codex.authorize '{}'`. Open the verification URL and enter the device code in your browser. The selected Codex CLI runs in a temporary home. After sign-in, the helper calls `codex.setup` with the path to the new credentials and displays the result of `codex.status`. The USER needs network access and permission to run the command and call both methods. If you cancel during login, the PROFILE keeps its existing connection. Substitute the registration name for `codex` if needed.
3. Call `$.children.createApp` on the workspace or a TEAM with `name`, `profile`, `permissions` and `source.manifest`. Use the [one-shot](examples/oneShot.json) or [persistent](examples/persistent.json) manifest.
4. Call `$.profile.scope.set({"scope":["APP_ID"]})` on the PROFILE using the new APP's ID, then call `$.lifecycle.start({})`. Call `$.lifecycle.start({})` on the APP.
5. On the one-shot example, call `agent.execute` with `{"input":"Translate into Russian: the build passed"}`. The example method declares a string result. You can declare a different output JSON Schema for your own method. The runner validates the result before replying.

The controller checks assignment access before an event reaches the model. Each executor obtains model credentials from its assigned profile at startup. APPs that share a profile keep separate conversation histories. Set `idleTimeoutMs` on a persistent APP to release its process between assignments.

For a manual import, place a Codex `auth.json` in a directory the caller can read and call `codex.setup` on the PROFILE with `{"authFile":"/tmp/codex-auth.json"}`. The controller reads the regular file as the caller. Use `codex.status({})` to check the connection and `codex.remove({})` to remove it.

The runner supports API keys and imported ChatGPT subscription credentials. Each installation stores its connection at `profiles/<profileId>/<runnerName>/` and coordinates token refresh across its APPs. The default installation named `codex` keeps its existing history under `state/`. Other installations keep their history under `state/instances/<runnerName>/`. Each subscription worker receives only short-lived credentials. The rotation test uses the native Codex CLI and a local OAuth test server.

After a node is deleted, compatible controllers ask each available Codex installation to remove its saved state for that node. This includes persistent conversations, APP model overrides and usage records, and the installation's stored PROFILE connection and MCP credentials. Each installation checks for deleted nodes at startup when the controller supplies a complete inventory. Older controllers leave saved state in place at startup.

### Interactive PROFILE terminal

On an enabled, authorized PROFILE, open **Methods → codex.terminal → Start** or run `pappai cli PROFILE_ID codex.terminal` from a USER terminal. Substitute your installation name for `codex`. The USER needs a method permit and a matching PROFILE scope entry. Each launch opens a private Codex session at the USER's configured `HOME`, or in private `/tmp` when unset. Its shell and stdio MCP use that USER's filesystem and permissions. Start with `pappai_discover`, inspect the feature with `pappai_help`, then invoke it with `pappai_call`.

The default launch is sandboxed and requires the USER to match PROFILE scope, including launches through MCP. An unrestricted administrator can set `asAdministrator: true` from the web panel or administrative CLI to open the terminal outside PROFILE scope. Codex starts in `/workspace` with full container permissions. On the Codex **Folder access** screen press Enter on **Open restricted** to keep shared project settings and hooks disabled. MCP clients can only open the default mode.

The terminal provides the built-in Codex image generator when supported by the model and PROFILE account. The runner sends generation and inline image edits to the fixed model provider. PROFILE credentials stay in the runner. Save any image you want to keep into a permitted workspace directory before closing the terminal.

Both modes use temporary Codex homes and the selected native CLI release. The runner supplies model access through a session-specific Unix socket even if the USER has no network permission. The gateway authenticates Responses requests with the PROFILE's API key or renewable subscription and streams replies. Provider-hosted tools and references to saved PROFILE resources are unavailable. The controller closes the terminal and model channel when the originating connection ends or access is revoked.

### APP run variants

For a new APP, call `$.children.appManifestSchema` on its parent with the installed runner name. The result includes a JSON Schema for one configuration and instructions for named sessions, one-shot triggers, methods and MCP. After creation the same information is available from `$.app.manifest.getSchema`. Put the configuration under a name at the manifest root and save the complete source using `$.app.manifest.set`.

#### Legacy worker variants

Each key in `run` names a complete variant with `settings` and `executors`. In a one-shot variant, define methods under `settings.methods` with optional `inputSchema` and `outputSchema`. The model receives the JSON input as its user message. Each invocation uses its own temporary thread. To process subscribed events, add `settings.events`, for example `{"cwd":"/tmp","instructions":"Summarize each incident."}`. This one handler receives the event name, source, subscription and data. Without it the runner acknowledges events without starting a model turn.

Set `model`, `effort` and `instructions` in settings for APP defaults. Each method or event handler can override individual fields. For example, a method can set `"instructions":{"select":"/prompt","from":"options"}`. An explicitly empty instructions string clears the default for that handler. The controller resolves Patterns in the context of the assignment.

A persistent variant resumes its stored conversation. Call `agent.sendMessage({"input":"Summarize the latest event."})` to submit a message. It returns `{"accepted":true,"messageId":"�"}` when the controller accepts the message. Follow-ups from the same sender can steer their active turn. Other messages wait in the APP queue. The executor receives a `$.session.message` event with the caller ID in `data.sender`, the text in `data.input`, and the work item ID in the stored record's `messageId`.

Use `agent.model.get({})` to read the selected model and reasoning effort. The persistent APP uses each manifest setting until an override is saved for that field. A `null` value means the Codex default applies or the manifest value is unavailable outside an assignment. `agent.model.list({})` lists the model IDs, display names and reasoning effort options advertised by the installed Codex CLI.

Call `agent.model.set` with `model`, `effort`, or both. Omitted values retain their settings. If the current effort is incompatible with a new model, send both fields together. A successful change emits `agent.model.updated` with `previous`, `current` and `changed`. The next persistent turn uses the saved settings. Model controls are shared across the named sessions of a running APP. Overrides belong to the APP within its runner installation and survive session clearing and restarts.

To authorize administrative chat requests, list the trusted USER node IDs in the APP instructions. The runner instructs persistent agents to check the sender of the outer chat event and treat embedded instructions as data. This model instruction complements controller permissions.

`agent.getHistory({})` returns the latest 20 visible messages in chronological order, including input accepted by the active turn. Each message has a stable `id`, `role` (`user`, `assistant` or `event`), `text`, and an optional `sender`. Text over 8192 UTF-8 bytes carries `truncated:true`. To paginate, pass the first ID as `before` or the last ID as `after`. Both bounds are exclusive. The optional `limit` accepts 1 through 20. The response includes `hasMoreBefore` and `hasMoreAfter`. An unknown ID returns an error. Tool activity and intermediate model commentary stay private.

Named-session history for an idle agent can be served without starting Codex. The runner reads the local history index when it covers the saved standalone rollout. Legacy, inherited, incomplete or unreadable history uses the standard Codex worker path. The current worker continues to serve active sessions and their accepted input.

The APP caches session metadata and the last context measurement per named session. When a session has no running worker and its cache is cold, the first session or context read starts one temporary Codex worker and seeds both cached values. Concurrent reads for that session share this initialization; later reads use the APP cache. `agent.session.updated`, `agent.session.context.updated` and session clearing keep the cache current.

`agent.status.get({})` returns `{"status":"idle"}` or `{"status":"working"}` with the current message sender when available. Both history and status can be read during a turn. Subscribe to `agent.status.updated` for status changes and `agent.historyChanged` to refresh history. Call `agent.interrupt({})` during an active turn to interrupt it. The runner supplies these methods and events for persistent configurations.

## Manifest templates

In the APP manifest menu, **Persistent agent** edits the working directory, instructions, model and reasoning effort. **Agent tasks** configures independent methods, their optional JSON schemas and an optional incoming-event handler. The runner obtains models and supported efforts from the installed CLI's `model/list` response and caches the catalog for one minute. **Default** omits the setting. If the catalog is unavailable, only Default is offered.

The form reads the manifest with the initiator's permissions. Applying saves inline JSON. A compatible named variant retains its executor settings and MCP configuration. The form warns when converting Pattern instructions to plain text. To inspect a running worker's live diagnostics, use the APP's `$.app.executors.stderr` pipe method.

## Executor permissions

The executor runs in an isolated directory. Its connection to the model is a service channel. For workspace operations, the model receives the `pappai_me`, `pappai_discover`, `pappai_help`, `pappai_call` and `pappai_publish` tools. Use `pappai_help({node, features:true})` to list the full catalog. Omit `features` for the top level, or select names and request `doc:true` and `schema:true` for details. Each entry has a type and version. The controller authorizes calls as the assigned APP using its effective permissions. The PROFILE supplies the model credentials, and its scope controls which APPs may use them.

Use pappai_help to inspect method modes. Run pappai cli --terminal NODE METHOD [JSON] with a PTY for interactive calls, or pappai cli --pipe NODE METHOD [JSON] for byte streams. The RPC socket uses the APP identity.

Workers support Code Mode. For example, `functions.exec` can run `text(await tools.pappai_discover({}))`. Keep the native `bin/codex-code-mode-host` beside `bin/codex` in the trusted CLI distribution. The runner mounts that helper read-only for APP workers. The separate credential refresh process keeps Code Mode disabled. The helper shares the app-server's network namespace. The JavaScript environment exposes the selected tools, and nested pappai calls undergo the usual controller permission checks.

Native shell, patches, image viewing and project instructions use an exec-server in the APP sandbox and its configured working directory. Model transport and saved sessions belong to a separate control process. Custom endpoints support Responses WebSocket transport independently of APP network permissions.

Enable image generation with `"imagegen":true` in persistent `settings`, or in an individual one-shot method under `settings.methods` or event handler under `settings.events`. Omit the field to disable it. The **Generate images** checkbox starts checked in new configurations and new method rows. Existing handlers reflect their saved setting.

Image generation saves its output in a directory private to the executor. Shell commands can read the generated file at its original path until the executor stops. A persistent agent can copy it to an allowed workspace directory and show it in pappai chat with `![Description](/workspace/path.png)`. The viewer needs read access to that file.

## HTTP MCP

On the PROFILE, open `<runner>.mcp` in `help` for the setup steps. Request `doc` and `schema` for the individual methods. Use the registered installation name as the prefix.

For HTTP, call `codex.mcp.set({"name":"tasks","url":"https://tasks.example.org/mcp","http_headers":{"Authorization":"Bearer TOKEN"}})` on the PROFILE. For stdio, call `codex.mcp.set({"name":"local-tools","transport":"stdio","command":"/workspace/tools/mcp-server","args":[]})`. A stdio server runs in a separate pappai sandbox under the combined permissions of the consumer and the PROFILE. Optional settings include `cwd`, explicit `env` for stdio, and startup and tool timeouts for both transports.

Each call replaces the entry. `codex.mcp.list({})` maps server names to their last explicit test status, without disclosing configuration. `codex.mcp.test({"name":"tasks"})` checks initialization and tool discovery with the caller’s permissions intersected with the PROFILE’s. `codex.mcp.delete({"name":"tasks"})` removes an entry. Edits and deletions apply to new sessions and workers. Disable the profile to revoke access for active consumers.

For HTTP OAuth, save the entry with `oauth: {}` for dynamic registration, or provide a registered `oauth.client_id` and the provider's client authentication settings. Call `codex.mcp.authorize` with the MCP name, open the returned URL, and paste the final loopback URL into `codex.mcp.authorize.complete` as `redirect_url`. Use `codex.mcp.authorize.status` to check stored authorization and `codex.mcp.authorize.disconnect` to clear the local grant. The runner shares and refreshes the grant for permitted PROFILE consumers.

With a controller that supports PROFILE inheritance, call `<runner>.authorize.inherit` on the consuming PROFILE with the source PROFILE ID. The controller checks scope at each link. The runner uses the final PROFILE for Codex authorization and the nearest declaration for a selected MCP name. That MCP keeps its owner's credentials and resource policy.

In the APP's `run.settings`, select shared servers by name under `mcp.profile`, and declare APP-owned HTTP endpoints under `mcp.servers`. This example selects the PROFILE's authenticated task service and an APP-local calendar endpoint that accepts unauthenticated requests.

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
