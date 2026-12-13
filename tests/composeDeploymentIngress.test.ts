import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse } from 'yaml';
import { prepareComposeIngress, verifyComposeIngress, type Capture } from '../server/composeDeploymentIngress.ts';

test('prepare and verify Compose web ingress without exposing other services', async () => {
  const calls: string[][] = [];
  const capture: Capture = async args => {
    calls.push(args);
    if (args.includes('config')) return JSON.stringify({services:{api:{networks:{default:{}}},db:{networks:{default:{}}}},networks:{default:{name:'project_default'}}});
    if (args.includes('ps')) return 'abcdef123456abcdef123456\n';
    if (args.includes('inspect')) return JSON.stringify({web:{Aliases:['api','sokkan-demo']}});
    throw new Error('unexpected');
  };
  const base = ['compose','-p','sokkan-demo','-f','compose.yml'];
  const ingress = await prepareComposeIngress(capture, base, 'api','web','sokkan-demo');
  try {
    const model = parse(fs.readFileSync(ingress.override,'utf8'));
    assert.deepEqual(Object.keys(model.services),['api']);
    assert.deepEqual(model.services.api.networks.sokkan_ingress.aliases,['sokkan-demo']);
    await verifyComposeIngress(capture,[...base,'-f',ingress.override],ingress);
    assert(calls.some(args=>args.includes('ps')));
    const broken: Capture = async args => args.includes('ps') ? 'abcdef123456abcdef123456' : '{"web":{"Aliases":["api"]}}';
    await assert.rejects(verifyComposeIngress(broken,base,ingress),/نام مستعار/);
  } finally { ingress.cleanup(); }
  assert.equal(fs.existsSync(ingress.override),false);
});

test('multiple Compose services cannot silently expose a guessed service', async () => {
  const capture: Capture = async () => JSON.stringify({services:{api:{},db:{}}});
  await assert.rejects(prepareComposeIngress(capture,['compose'],'','web','sokkan-x'),/نام سرویس وب/);
});
