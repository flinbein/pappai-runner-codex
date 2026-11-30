import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rotateProfile, trustedDistribution } from './policy.mjs';
import { sessionAuth } from './session-auth.mjs';
import { openModelGateway } from './terminal-gateway.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const root = '/run/pappai/private/terminals';
const bootstrap = fileURLToPath(new URL('./terminal-bootstrap.mjs',import.meta.url));

export class ProfileTerminals {
  #sessions = new Map();
  #closing = false;

  constructor(config,installation) {
    this.config = config;
    this.installation = installation;
  }

  async prepare(data) {
    if (this.#closing || !data || Object.keys(data).length !== 4 ||
        ![data.node,data.user,data.session].every(id => typeof id === 'string' && uuid.test(id)) ||
        typeof data.admin !== 'boolean' || this.#sessions.has(data.session)) throw Error('Invalid PROFILE terminal session');
    const stop = new AbortController();
    const entry = {stop};
    this.#sessions.set(data.session,entry);
    const dir = join(root,data.session), socket = join(dir,'model.sock');
    let ownsDirectory = false, closeGateway;
    entry.cleanup = async () => {
      await closeGateway?.();
      if (ownsDirectory) await rm(dir,{recursive:true,force:true});
    };
    entry.ready = (async () => {
      const binary = await this.installation.executable();
      const config = {...this.config,codexExecutablePath:binary};
      const {codeModeHost} = await trustedDistribution(binary);
      const auth = await sessionAuth(config,data.node,rotateProfile);
      await mkdir(root,{recursive:true,mode:0o700});
      const info = await lstat(root);
      if (!info.isDirectory() || await realpath(root) !== root || (info.mode & 0o077) || info.uid !== process.geteuid()) {
        throw Error('Invalid terminal socket directory');
      }
      stop.signal.throwIfAborted();
      await mkdir(dir,{mode:0o700});
      ownsDirectory = true;
      closeGateway = await openModelGateway(socket,auth,config.modelBaseUrl,stop.signal);
      stop.signal.throwIfAborted();
      return {binary,bootstrap,socket,codeModeHost};
    })();
    try { return await entry.ready; }
    catch (error) {
      await this.closeSession(data.session);
      throw Error(error.code ? 'PROFILE terminal resources unavailable' : error.message);
    }
  }

  async closeSession(id) {
    const entry = this.#sessions.get(id);
    if (!entry) return {};
    entry.stop.abort();
    entry.done ??= entry.ready.catch(() => {}).then(entry.cleanup).finally(() => this.#sessions.delete(id));
    await entry.done;
    return {};
  }

  async close() {
    this.#closing = true;
    await Promise.all([...this.#sessions.keys()].map(id => this.closeSession(id)));
  }
}
