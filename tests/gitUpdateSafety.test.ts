import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { safeGitUpdateArgs } from '../server/gitUpdate.ts';

test('fast-forward preserves tracked edits and ignored application data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-git-safety-'));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {cwd, stdio:'pipe'});
  try {
    const remote = path.join(dir,'remote.git'), src = path.join(dir,'src'), app = path.join(dir,'app');
    git(dir,'init','--bare',remote);
    fs.mkdirSync(src); git(src,'init','-b','main');
    git(src,'config','user.email','test@example.invalid'); git(src,'config','user.name','Test');
    fs.writeFileSync(path.join(src,'tracked.txt'),'first'); git(src,'add','.'); git(src,'commit','-m','initial');
    git(src,'remote','add','origin',remote); git(src,'push','-u','origin','main');
    git(dir,'clone','--branch','main',remote,app);
    fs.writeFileSync(path.join(src,'tracked.txt'),'upstream'); git(src,'add','.'); git(src,'commit','-m','update'); git(src,'push');
    fs.writeFileSync(path.join(app,'tracked.txt'),'local data'); git(app,'fetch','origin','main');
    assert.throws(()=>git(app,...safeGitUpdateArgs));
    assert.equal(fs.readFileSync(path.join(app,'tracked.txt'),'utf8'),'local data');
    git(app,'checkout','--','tracked.txt'); git(app,...safeGitUpdateArgs);
    fs.writeFileSync(path.join(src,'runtime.sqlite'),'repository version'); git(src,'add','runtime.sqlite'); git(src,'commit','-m','add file'); git(src,'push');
    fs.appendFileSync(path.join(app,'.git','info','exclude'),'\nruntime.sqlite\n');
    fs.writeFileSync(path.join(app,'runtime.sqlite'),'live database'); git(app,'fetch','origin','main');
    assert.throws(()=>git(app,...safeGitUpdateArgs));
    assert.equal(fs.readFileSync(path.join(app,'runtime.sqlite'),'utf8'),'live database');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
