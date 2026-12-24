import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { createComposeIngressOverride, selectComposeWebService } from '../server/composeIngress.ts';

test('Compose ingress targets only a selected web service without guessing', () => {
  const model = {services:{api:{networks:{default:{}}}, db:{networks:{default:{}}}},networks:{default:{name:'app_default'}}};
  assert.throws(() => selectComposeWebService(model, ''));
  assert.equal(selectComposeWebService(model, 'api'),'api');
  assert.throws(() => selectComposeWebService(model, 'missing'));
  assert.equal(selectComposeWebService({services:{only:{}}}, ''),'only');
  const doc = parse(createComposeIngressOverride(model,'api','web','sokkan-example'));
  assert.deepEqual(Object.keys(doc.services), ['api']);
  assert.deepEqual(doc.services.api.networks.default, {});
  assert.deepEqual(doc.services.api.networks.sokkan_ingress.aliases, ['sokkan-example']);
  assert.deepEqual(doc.networks.sokkan_ingress, { external:true, name:'web' });
});

test('Compose ingress attaches extra networks for the selected web service', () => {
  const model = { services: { api: { networks: { default: {}, private_net: {} } }, db: {} }, networks: { private_net: { name: 'sokkan-net-private' } } };
  const doc = parse(createComposeIngressOverride(model, 'api', 'sokkan-owner-abc', 'sokkan-app', undefined, ['sokkan-net-private', 'sokkan-owner-abc']));
  assert.deepEqual(doc.services.api.networks.private_net, { aliases: ['sokkan-app'] });
  assert.deepEqual(doc.services.api.networks.sokkan_ingress.aliases, ['sokkan-app']);
  assert.deepEqual(doc.networks.sokkan_ingress, { external: true, name: 'sokkan-owner-abc' });
  assert.equal(doc.services.db, undefined);
});

test('Compose ingress reuses an existing network and refuses unsupported network mode', () => {
  const existing = {services:{api:{networks:{default:{},public:{}}}},networks:{public:{name:'web'}}};
  const doc = parse(createComposeIngressOverride(existing,'api','web','sokkan-example'));
  assert.deepEqual(doc.services.api.networks.public.aliases, ['sokkan-example']);
  assert.equal(doc.networks, undefined);
  assert.throws(() => createComposeIngressOverride({services:{api:{network_mode:'host'}}},'api','web','sokkan-example'));
  assert.throws(() => createComposeIngressOverride(existing,'api','../web','sokkan-example'));
});
