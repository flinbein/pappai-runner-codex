import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { profileMethod } from '../src/profile.mjs';
import { ProfileTerminals } from '../src/profile-terminal.mjs';

test('PROFILE terminal sessions pin their own socket and release pending and active launches',
  {skip:process.platform !== 'linux',timeout:10000},async t => {
    const dir = await mkdtemp('/run/pappai/private/terminal-test-');
    t.after(() => rm(dir,{recursive:true,force:true}));
    const binary = join(dir,'bin','codex');
    for (const file of [binary,join(dir,'bin','codex-code-mode-host'),join(dir,'codex-resources','bwrap')]) {
      await mkdir(dirname(file),{recursive:true});
      await writeFile(file,'fixture');
    }
    const config = {profilesDir:join(dir,'profiles'),runnerName:'custom'};
    const first = {session:randomUUID(),user:randomUUID(),node:randomUUID(),admin:false};
    const second = {...first,session:randomUUID(),user:randomUUID()};
    const installation = {executable:async () => binary};
    const sessions = new ProfileTerminals(config,installation);
    t.after(() => sessions.close());
    await profileMethod(config,first.node,'setup',{authFile:'/fixture'},async () =>
      Buffer.from(JSON.stringify({OPENAI_API_KEY:'fixture-secret'})));
    const [a,b] = await Promise.all([sessions.prepare(first),sessions.prepare(second)]);
    assert.deepEqual(Object.keys(a).sort(),['binary','bootstrap','codeModeHost','socket']);
    assert.equal(a.codeModeHost,join(dir,'bin','codex-code-mode-host'));
    assert.equal(a.binary,binary);
    assert.ok((await lstat(a.bootstrap)).isFile());
    assert.notEqual(a.socket,b.socket);
    assert.ok((await lstat(a.socket)).isSocket());
    assert.equal((await lstat(dirname(a.socket))).mode & 0o777,0o700);
    await assert.rejects(sessions.prepare({...first,session:'../replacement'}),/Invalid/);
    await assert.rejects(sessions.prepare(first),/Invalid/);
    await sessions.closeSession(first.session);
    await assert.rejects(lstat(a.socket),{code:'ENOENT'});
    assert.ok((await lstat(b.socket)).isSocket());
    const wait = Promise.withResolvers(), pending = {...first,session:randomUUID()};
    installation.executable = () => wait.promise;
    const failed = assert.rejects(sessions.prepare(pending));
    const close = sessions.closeSession(pending.session);
    wait.resolve(binary);
    await Promise.all([failed,close]);
    await assert.rejects(lstat(join('/run/pappai/private/terminals',pending.session)),{code:'ENOENT'});
    await sessions.close();
    await assert.rejects(lstat(b.socket),{code:'ENOENT'});
    await assert.rejects(sessions.prepare(second),/Invalid/);
  });
