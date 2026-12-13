import test from 'node:test'; import assert from 'node:assert/strict'; import { searchGitHubOrganizations } from '../src/githubOrganizations.ts';
test('public organization lookup filters results and handles errors', async () => {
 const old=globalThis.fetch; const calls:string[]=[];
 try {
  globalThis.fetch=(async (url,opts) => { calls.push(String(url)); assert.equal(opts?.credentials,'omit'); return new Response(JSON.stringify({items:[{login:'CE-Qom',type:'Organization'},{login:'user',type:'User'},{login:'../bad',type:'Organization'}]})); }) as typeof fetch;
  assert.deepEqual(await searchGitHubOrganizations('CE-Qom'),['CE-Qom']);
  assert.equal(new URL(calls[0]).searchParams.get('q'),'CE-Qom type:org');
  assert.deepEqual(await searchGitHubOrganizations('../bad'),[]); assert.equal(calls.length,1);
  globalThis.fetch=(async () => new Response('',{status:403})) as typeof fetch;
  await assert.rejects(searchGitHubOrganizations('CE-Qom'));
 } finally {globalThis.fetch=old;}
});
