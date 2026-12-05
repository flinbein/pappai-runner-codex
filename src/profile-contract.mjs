const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const empty = object({});
const method = (description, doc, input, output) => ({
  type: 'method', version: '1', description, doc, schema: {input, output},
});
const document = (description, doc) => ({version: '1', description, doc});
const absolutePath = {type: 'string', pattern: '^/'};
const serverName = {type: 'string', pattern: '^[a-z][a-z0-9_-]{0,47}$', not: {const: 'constructor'}};
const serverUrl = {type: 'string', minLength: 1, maxLength: 2048};

export function profileDocuments(runner) {
  const status = `${runner}.status`;
  const mcpGet = `${runner}.mcp.get`;
  return {
    '': document('Configure the Codex connection on this PROFILE.', [
      'These methods target the PROFILE node. The method prefix is the registered runner name.',
      '',
      '1. Read the stored connection state with `pappai_call`:',
      '   ```json',
      '   ' + JSON.stringify({node: 'PROFILE_ID', method: status, data: {}}),
      '   ```',
      '2. To connect a ChatGPT account, run `' + runner + '.authorize` in the panel or a terminal. To import an existing auth.json, call `' + runner + '.setup` with an absolute `authFile` path. Both operations can configure a stopped PROFILE.',
      '3. Call `' + status + '` again and check for `{"configured":true}`. This checks stored credentials. To use the PROFILE, set its `$.profile.scope` for the APP or USER and enable it with `$.lifecycle.start`.',
      '',
      'Open `' + runner + '.terminal` to use the account interactively. Use the `' + runner + '.mcp` document to configure HTTP MCP servers shared by APPs.',
      '',
      'Watch the PROFILE’s `$.lifecycle.statusChanged` for enable and disable transitions. If you cache PROFILE help, refresh it when `$.node.contractChanged` fires.',
    ].join('\n')),
    mcp: document('Manage shared HTTP MCP servers on this PROFILE.', [
      '1. On the PROFILE, call `' + runner + '.mcp.set` with `{"name":"tasks","url":"https://tasks.example.org/mcp"}`. For bearer authentication, include `bearerFile` with the absolute path to a readable token file.',
      '2. Call `' + mcpGet + '` with `{}` and check for the `tasks` entry. `authenticated` means a bearer token is stored. The call does not contact the server.',
      '3. Bind the PROFILE to the APP and select the entry by name in `run.settings.mcp.profile`, for example `{"mcp":{"profile":["tasks"]}}` in `run.settings`. The APP must be in PROFILE scope. Both the APP and the PROFILE must allow network access for the APP.',
      '',
      'Changes apply on the next executor launch. Deleting an entry that is still selected by an APP can prevent its next launch. Remove the selection before deleting the entry.',
    ].join('\n')),
  };
}

export const profileMethodDocs = {
  status: method('Check whether this PROFILE has stored Codex credentials.',
    'Call with `{}`. `configured: true` means a credentials file is present. This call does not contact the model provider or check account access. It can run on a stopped PROFILE.',
    {type: 'object'}, object({configured: {type: 'boolean'}})),
  setup: method('Import a Codex auth.json file into this PROFILE.',
    'Supply `{"authFile":"/tmp/codex-auth.json"}` with an absolute path to a regular file readable by the caller. A successful import replaces the stored credentials for this runner. A failed import preserves them. This call can run on a stopped PROFILE.',
    object({authFile: absolutePath}), object({configured: {const: true}})),
  remove: method('Delete this runner’s credentials and shared MCP entries from the PROFILE.',
    'Call with `{}`. Stop the PROFILE first to revoke its use by active executors. This removes the stored Codex credentials and all saved MCP entries and tokens for this runner installation on the PROFILE. The PROFILE node and other runner installations remain available.',
    {type: 'object'}, object({configured: {const: false}})),
  'mcp.get': method('List this PROFILE’s shared HTTP MCP servers.',
    'Call with `{}`. The response is keyed by server name, for example `{"tasks":{"url":"https://tasks.example.org/mcp","authenticated":true}}`. An empty result is `{}`. The method never returns bearer tokens or contacts the servers.',
    empty, {type: 'object', additionalProperties: object({url: serverUrl, authenticated: {type: 'boolean'}})}),
  'mcp.set': method('Create or replace a named shared HTTP MCP server.',
    'Supply `name` and `url`. Use HTTPS, or HTTP to loopback IP 127.0.0.1 or ::1. Embedded credentials, query strings and fragments are rejected. Optional `bearerFile` is the absolute path to a caller-readable file containing one bearer token. Omitting it clears any previous token. Changes apply on the next executor launch.',
    object({name: serverName, url: serverUrl, bearerFile: absolutePath}, ['name', 'url']), empty),
  'mcp.delete': method('Delete one shared HTTP MCP server and its bearer token.',
    'Supply `{"name":"tasks"}`. Deleting an absent entry succeeds. Update any APP settings that select this name. Changes apply on the next executor launch.',
    object({name: serverName}), empty),
};
