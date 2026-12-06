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
const valueMap = {type:'object',additionalProperties:{type:'string',maxLength:16384},maxProperties:128};
const oauth = object({client_id:{type:'string',minLength:1,maxLength:4096},
  client_secret:{type:'string',minLength:1,maxLength:4096},
  token_endpoint_auth_method:{enum:['none','client_secret_basic','client_secret_post']},
  issuer:serverUrl,redirect_uri:serverUrl,scope:{type:'string',minLength:1,maxLength:2048}},[]);
const authorized = object({authorized:{type:'boolean'}});
const named = object({name:serverName});
const timeouts = {startup_timeout_sec:{type:'number',exclusiveMinimum:0,maximum:120},
  tool_timeout_sec:{type:'number',exclusiveMinimum:0,maximum:1800}};

export function profileDocuments(runner) {
  const status = `${runner}.status`;
  const mcpList = `${runner}.mcp.list`;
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
      'Open `' + runner + '.terminal` to use the account interactively. Use the `' + runner + '.mcp` document to configure HTTP and sandboxed stdio MCP servers for APPs and terminals.',
      '',
      'Watch the PROFILE’s `$.lifecycle.statusChanged` for enable and disable transitions. If you cache PROFILE help, refresh it when `$.node.contractChanged` fires.',
    ].join('\n')),
    mcp: document('Manage shared MCP servers on this PROFILE.', [
      '1. Call `' + runner + '.mcp.set` with `{"name":"tasks","url":"https://tasks.example.org/mcp"}` or `{"name":"local-tools","transport":"stdio","command":"/workspace/tools/server"}`.',
      '2. Call `' + mcpList + '` with `{}` for names and last test results. Call `' + runner + '.mcp.test` with `{"name":"tasks"}` to check a saved connection.',
      '3. For HTTP OAuth, set ' + runner + '.mcp.set with an oauth object. An empty object requests dynamic registration. Call ' + runner + '.mcp.authorize, open the returned authorization_url, then pass the final loopback URL to ' + runner + '.mcp.authorize.complete as redirect_url.',
      '4. Select the entry in the terminal input `mcp`, or in the APP’s `run.settings.mcp.profile`, for example `{"mcp":{"profile":["tasks"]}}` in `run.settings`. The APP must be in PROFILE scope.',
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
  'mcp.list': method('List saved MCP server names and their last test status.',
    'Call with `{}`. The result maps server names to `untested`, `ok` or `error`. A status is the result of the last explicit test, not a live check for each consumer. Saving a configuration resets the status.',
    empty, {type:'object',additionalProperties:{enum:['untested','ok','error']}}),
  'mcp.set': method('Create or replace a shared HTTP or stdio MCP server.',
    'Use `url` for HTTP and optional `http_headers`, for example `{"Authorization":"Bearer TOKEN"}`. Use HTTPS, or HTTP to a loopback IP. Use `transport:"stdio"` and an absolute `command` to run a process in a sandbox. Optional `args`, `cwd` and `env` apply inside that sandbox. Changes apply to new launches. For HTTP OAuth use oauth:{} for dynamic registration, or set oauth.client_id for a pre-registered client. Configure oauth.client_secret and token_endpoint_auth_method if the provider requires a confidential client. OAuth cannot be combined with a static Authorization header. Cross-origin authorization servers require the trusted oauth.issuer from discovery metadata.',
    {writeOnly:true,oneOf:[
      {...object({name:serverName,transport:{const:'http'},url:serverUrl,http_headers:valueMap,oauth,...timeouts},['name','url']),title:'HTTP'},
      {...object({name:serverName,transport:{const:'stdio'},command:absolutePath,args:{type:'array',maxItems:128,items:{type:'string'}},
        cwd:absolutePath,env:valueMap,...timeouts},['name','transport','command']),title:'stdio'},
    ]}, empty),
  'mcp.authorize': method('Start OAuth authorization for a shared HTTP MCP server.',
    'Supply {"name":"tasks"}. Open authorization_url in a browser. After consent, copy the full URL from the address bar even if the loopback page cannot load. The default redirect is http://127.0.0.1:65459/callback. A pre-registered client may set oauth.redirect_uri to its registered HTTP loopback URI.',
    named,object({authorization_url:{type:'string'},expires_in:{type:'integer'}})),
  'mcp.authorize.complete': method('Finish a pending HTTP MCP OAuth authorization.',
    'Paste the full redirect URL as redirect_url. Use the same user and PROFILE that started authorization. The URL contains a one-use code and state. After success, call mcp.test with the returned MCP name.',
    object({redirect_url:{type:'string',minLength:1,maxLength:16384}}),object({name:serverName,authorized:{const:true}})),
  'mcp.authorize.status': method('Check whether this MCP has usable OAuth credentials.',
    'Supply {"name":"tasks"}. The result reports stored authorization, including whether the runner can try a refresh. Use mcp.test to verify the remote connection.',
    named,authorized),
  'mcp.authorize.disconnect': method('Remove stored OAuth tokens for this MCP server.',
    'Supply {"name":"tasks"}. The settings and client registration remain available for signing in again. This removes local authorization. Manage the original grant at the OAuth provider.',
    named,object({authorized:{const:false}})),
  'mcp.test': method('Test a saved MCP connection and discover its tools.',
    'Supply `{"name":"tasks"}`. The test uses the intersection of the caller’s permissions and this PROFILE. It initializes the saved server and requests a tool list without calling tools.',
    object({name:serverName}),{oneOf:[object({ok:{const:true}}),
      object({ok:{const:false},stage:{enum:['connect','initialize','tools','authentication','network','timeout']}})]}),
  'mcp.delete': method('Delete one shared MCP configuration.',
    'Supply `{"name":"tasks"}`. Deleting an absent entry succeeds. Update any APP settings that select this name. Changes apply on the next executor launch.',
    object({name: serverName}), empty),
};
