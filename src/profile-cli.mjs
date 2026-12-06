import { fileURLToPath } from 'node:url';

export const profileTerminalMethods = {
  terminal: {
    type:'method', terminal:true,
    description:'Open an interactive Codex terminal using this PROFILE.',
    doc:'Use the panel, pappai cli, or pappai_stream_open in terminal mode with input {}. This opens a sandboxed terminal as the calling USER, who needs the method permit and must be in scope of an enabled, authorized PROFILE. The shell and local pappai MCP use that USER’s permissions. For full container access in /workspace, set asAdministrator to true and launch from the panel or administrative CLI with unrestricted administrator permissions. MCP only supports the sandboxed mode. Select PROFILE MCP servers by name in input.mcp, for example {"mcp":{"tasks":true}}. The built-in pappai bridge defaults to enabled and can be disabled with pappai:false.',
    version:'1',
    schema:{input:{type:'object',properties:{asAdministrator:{type:'boolean',title:'Run as administrator',default:false}},additionalProperties:false}},
  },
  authorize: {
    type:'method', terminal:true,
    description: 'Connect this PROFILE to ChatGPT using a device code.',
    doc: 'Open this method in terminal mode with input {}. It also works on a stopped PROFILE. Visit the verification URL and enter the code displayed in the terminal. The calling USER needs network access and permits for authorize, setup and status. Successful sign-in replaces the saved credentials for this runner on the PROFILE. After the terminal exits successfully, call status with {} and check for configured: true.',
    version: '1',
    schema: {input:{type:'object', properties:{}, additionalProperties:false}},
  },
};

export async function prepareProfileCli(data, installation, runnerName) {
  if (data?.feature !== 'authorize' || typeof data.node !== 'string' || !data.node ||
      !data.input || typeof data.input !== 'object' || Array.isArray(data.input) ||
      Object.keys(data.input).length || Object.keys(data).some(key => !['feature','node','input'].includes(key))) {
    throw Error('Invalid PROFILE authorization command');
  }
  return {
    files:[fileURLToPath(new URL('./authorize.mjs',import.meta.url)), await installation.executable()],
    argv:['/usr/local/bin/node','/run/pappai/cli/0','/run/pappai/cli/1',data.node,runnerName],
  };
}
