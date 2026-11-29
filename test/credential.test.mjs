import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeToken, issueToken } from '../lab/crypto.mjs';
import { openHarness } from '../lab/harness.mjs';
import { call } from './helpers.mjs';

async function craneTicket(harness, api) {
  const wo = await api.workorder('guest-1', [{ shop: 'crane', action: 'pickup_time' }]);
  await api.claim('translate-es');
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  return { ticket, workorderId: wo.body.workorderId };
}

test('衰减约束：不能签出超出票范围的动作，不能把两张票的许可拼合', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);
  const { ticket } = await craneTicket(harness, api);

  // 票里只有 pickup_time，衰减凭据不得夹带 storage_address。
  const tooWide = await api.mint('translate-es', {
    ticketId: ticket.ticketId,
    actions: ['pickup_time', 'storage_address'],
    storeId: 'store-crane',
  });
  assert.equal(tooWide.status, 403);
  assert.match(tooWide.body.error, /超出本票范围/);

  // 收窄到空集或不存在的动作同样拒绝。
  const empty = await api.mint('translate-es', {
    ticketId: ticket.ticketId,
    actions: [],
    storeId: 'store-crane',
  });
  assert.equal(empty.status, 400);

  // 第二张票（芦店）不能被西语服务拿来签鹤店凭据：门店域名不匹配。
  const wo2 = await api.workorder('guest-1', [{ shop: 'reed', action: 'pickup_time' }]);
  await api.claim('translate-fr');
  const reedTicket = wo2.body.tickets.find(item => item.shop === 'reed');
  const cross = await api.mint('translate-fr', {
    ticketId: reedTicket.ticketId,
    actions: ['pickup_time'],
    storeId: 'store-crane',
  });
  assert.equal(cross.status, 403);
  assert.match(cross.body.error, /门店不一致/);
});

test('门店身份绑定：凭据签给鹤店就不能在芦店使用，另一家门店不能替答', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);
  const { ticket } = await craneTicket(harness, api);

  const minted = await api.mint('translate-es', {
    ticketId: ticket.ticketId,
    actions: ['pickup_time'],
    storeId: 'store-crane',
  });
  // 拿鹤店的凭据直接投递给芦店：aud 与本地身份不符。
  const relay = harness.relays['translate-es'];
  const wrong = await fetch(`${harness.stores.reed.origin}/acceptances`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...buildHeaders(relay, 'POST', '/acceptances', JSON.stringify({
        ticketToken: ticket.token,
        relayToken: minted.body.credential,
        requestId: 'cross-store-1',
      })),
    },
    body: JSON.stringify({
      ticketToken: ticket.token,
      relayToken: minted.body.credential,
      requestId: 'cross-store-1',
    }),
  });
  assert.equal(wrong.status, 403);

  // 芦店查不到鹤店产生的回执编号。
  const foreign = await api.receipt('translate-es', 'reed', 'order-38/req-9');
  assert.equal(foreign.status, 200);
  assert.equal(foreign.body.state, 'absent');
});

test('篡改令牌与伪造路径在门店验链时被拒', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);
  const { ticket } = await craneTicket(harness, api);

  const minted = await api.mint('translate-es', {
    ticketId: ticket.ticketId,
    actions: ['pickup_time'],
    storeId: 'store-crane',
  });

  // 1) 直接改令牌 payload（换顾客），签名立即失效。
  const { header, payload, signingInput } = decodeToken(minted.body.credential);
  const forgedPayload = { ...payload, sub: 'guest-other' };
  const tampered = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(forgedPayload)).toString('base64url')}.${minted.body.credential.split('.')[2]}`;
  const relay = harness.relays['translate-es'];
  const bad1 = await signedPost(harness.stores.crane.origin, relay, '/acceptances', {
    ticketToken: ticket.token,
    relayToken: tampered,
    requestId: 'tamper-1',
  });
  assert.equal(bad1.status, 403);

  // 2) 用西语服务的私钥自签一张“路径不含 concierge”的凭据，衰减校验拒绝。
  const rogueClaims = {
    v: 1, typ: 'processor-credential', jti: 'rogue', ticket: ticket.ticketId,
    workorder: payload.workorder, sub: payload.sub, shop: 'crane',
    actions: ['pickup_time'], iss: 'translate-es', aud: 'store-crane',
    path: ['translate-es'], iat: payload.iat, exp: payload.exp,
  };
  const rogue = issueToken(relay.keyPair.privateKey, rogueClaims, 'translate-es');
  const bad2 = await signedPost(harness.stores.crane.origin, relay, '/acceptances', {
    ticketToken: ticket.token,
    relayToken: rogue,
    requestId: 'tamper-2',
  });
  assert.equal(bad2.status, 403);
  assert.match(bad2.body.error, /代理路径/);

  // 3) 转接票本身被替换成西语私钥签发的假票：验签阶段就失败。
  const fakeTicket = issueToken(
    relay.keyPair.privateKey,
    { ...decodeToken(ticket.token).payload, iss: 'translate-es' },
    'translate-es',
  );
  const bad3 = await signedPost(harness.stores.crane.origin, relay, '/acceptances', {
    ticketToken: fakeTicket,
    relayToken: minted.body.credential,
    requestId: 'tamper-3',
  });
  assert.equal(bad3.status, 403);
  assert.match(bad3.body.error, /转接票不是服务台签发|无法识别|签名/);
});

test('一个转接服务不能冒用另一个服务签出的凭据投递', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);
  const { ticket } = await craneTicket(harness, api);
  const minted = await api.mint('translate-es', {
    ticketId: ticket.ticketId,
    actions: ['pickup_time'],
    storeId: 'store-crane',
  });
  // 法语服务用自己的请求签名投递西语服务的凭据：iss 与调用身份不一致。
  const fr = harness.relays['translate-fr'];
  const spoof = await signedPost(harness.stores.crane.origin, fr, '/acceptances', {
    ticketToken: ticket.token,
    relayToken: minted.body.credential,
    requestId: 'spoof-1',
  });
  assert.equal(spoof.status, 403);
  assert.match(spoof.body.error, /来源与凭据签发处理方不一致/);
});

test('转接服务只能接触签给自己的票，查不到别家的票', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);
  const wo = await api.workorder('guest-1', [{ shop: 'reed', action: 'pickup_time' }]);
  const reedTicket = wo.body.tickets[0];

  const emptyClaim = await api.claim('translate-es');
  assert.deepEqual(emptyClaim.body.claimed, []);

  const { signedJson } = await import('../lab/web.mjs');
  const probe = await signedJson(
    harness.desk.origin,
    'POST',
    `/tickets/${encodeURIComponent(reedTicket.ticketId)}/introspect`,
    { id: 'translate-es', privateKey: harness.relays['translate-es'].keyPair.privateKey },
    { actions: ['pickup_time'] },
  );
  assert.equal(probe.status, 404);
});

test('没有批准委托路径的事项拆不出票，即便顾客已许可', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);
  const { registerService } = await import('../lab/directory.mjs');
  await registerService(
    harness.directory,
    'store-ghost',
    'store',
    'http://127.0.0.1:9',
    harness.stores.crane.keyPair,
  );
  harness.directory.resolve('store-ghost').domain = 'ghost';
  await fetch(`${api.deskOrigin}/customers/consents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ customer: 'guest-1', shop: 'ghost', action: 'pickup_time' }),
  });
  const wo = await api.workorder('guest-1', [{ shop: 'ghost', action: 'pickup_time' }]);
  assert.equal(wo.body.tickets.length, 0);
  assert.deepEqual(wo.body.skipped, [
    { shop: 'ghost', action: 'pickup_time', reason: 'no_registered_delegation' },
  ]);
});

test('未登记服务的请求签名被拒，转接服务无权调用门店委托核验', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  // 转接服务身份在目录里是 relay 而非 store，不能调 introspect。
  const relay = harness.relays['translate-es'];
  const probe = await signedPost(harness.desk.origin, relay, '/introspect', {
    customer: 'guest-1',
    shop: 'crane',
    actions: ['pickup_time'],
  });
  assert.equal(probe.status, 403);

  // 门店可以核验，且撤回项实时返回 permitted=false。
  const ok = await api.introspectAsStore('crane', {
    customer: 'guest-1',
    shop: 'crane',
    actions: ['pickup_time', 'storage_address'],
  });
  assert.deepEqual(
    ok.body.checks.map(item => [item.action, item.permitted]),
    [['pickup_time', true], ['storage_address', false]],
  );
});

test('服务台只批准登记过的处理方，且审批范围限定门店与动作', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  const unregistered = await api.addDelegation('translate-es', {
    id: 'path-rogue',
    through: 'translate-ghost',
    targets: { crane: ['pickup_time'] },
  });
  assert.equal(unregistered.status, 400);

  const approved = await api.addDelegation('translate-es', {
    id: 'path-new',
    through: 'translate-es',
    targets: { reed: ['storage_address'] },
  });
  assert.equal(approved.status, 201);

  // 新委托只覆盖 reed/storage_address，不能用来取 reed/pickup_time 以外的事项扩大权限。
  const wo = await api.workorder('guest-1', [
    { shop: 'reed', action: 'storage_address' }, // 顾客没有此项许可
  ]);
  assert.deepEqual(wo.body.skipped.map(item => item.reason), ['no_active_consent']);
});

// ---- 小工具：直接构造带签名的 POST，便于投递“故意错误”的令牌 ----
import { signRequest } from '../lab/crypto.mjs';

function buildHeaders(node, method, pathname, raw) {
  return signRequest(node.keyPair.privateKey, node.id, method, pathname, raw);
}

async function signedPost(origin, node, pathname, bodyObject) {
  const raw = JSON.stringify(bodyObject);
  return fetch(`${origin}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...buildHeaders(node, 'POST', pathname, raw) },
    body: raw,
  }).then(async response => ({ status: response.status, body: await response.json() }));
}
