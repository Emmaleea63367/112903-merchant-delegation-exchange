import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signRequest } from '../lab/crypto.mjs';
import { openHarness } from '../lab/harness.mjs';
import { call } from './helpers.mjs';

async function signedPost(origin, node, pathname, bodyObject) {
  const raw = JSON.stringify(bodyObject);
  const response = await fetch(`${origin}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signRequest(node.keyPair.privateKey, node.id, 'POST', pathname, raw) },
    body: raw,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

test('调用超时但实际已接件：查到 accepted 事实后不重复提交', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  const wo = await api.workorder('guest-1', [{ shop: 'crane', action: 'pickup_time' }]);
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  await api.claim('translate-es');

  // 让门店在写入台账后挂起连接，模拟“已接件、确认丢失”。
  await api.hold('crane', 'order-38/req-timeout');
  let confirmed = true;
  try {
    const result = await api.submit('translate-es', {
      ticketId: ticket.ticketId,
      storeId: 'store-crane',
      requestId: 'order-38/req-timeout',
      actions: ['pickup_time'],
    });
    confirmed = result.status === 200 && result.body.acceptedCount > 0;
  } catch {
    confirmed = false;
  }
  assert.equal(confirmed, false);

  // 处理方先查自己的接件事实：台账已固化为 accepted。
  const facts = await api.receipt('translate-es', 'crane', 'order-38/req-timeout');
  assert.equal(facts.body.state, 'accepted');
  assert.ok(facts.body.facts[0].receivedAt);

  // 重试入口确认已接件，拒绝重新提交，避免重复接件。
  const retry = await api.retry('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-timeout',
    actions: ['pickup_time'],
  });
  assert.equal(retry.body.resubmitted, false);
  assert.equal(retry.body.reason, 'receipt_accepted');

  // 同一个请求标识再直接提交，门店走幂等分支返回既有回执。
  const again = await api.submit('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-timeout',
    actions: ['pickup_time'],
  });
  assert.equal(again.body.idempotent, true);
});

test('确认 absent 且当前仍授权时才重新提交；接件前撤回则不得重放', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  // 新登记一项可撤回的许可，用于“接件前撤回”的场景。
  const consent = await (
    await fetch(`${api.deskOrigin}/customers/consents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customer: 'guest-2', shop: 'crane', action: 'pickup_time' }),
    })
  ).json();
  await api.addDelegation('translate-es', {
    id: 'path-g2',
    through: 'translate-es',
    targets: { crane: ['pickup_time'] },
  });

  const wo = await api.workorder('guest-2', [{ shop: 'crane', action: 'pickup_time' }]);
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  await api.claim('translate-es');

  // 从未提交过：门店如实回答 absent。
  const absent = await api.receipt('translate-es', 'crane', 'order-99/req-1');
  assert.equal(absent.body.state, 'absent');

  // 顾客在接件前撤回，重试入口必须停下。
  await api.retract('guest-2', consent.consentId);
  const blocked = await api.retry('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-99/req-1',
    actions: ['pickup_time'],
  });
  assert.equal(blocked.body.resubmitted, false);
  assert.equal(blocked.body.reason, 'no_longer_authorized');

  // 直接提交同样会在门店实时核验处被拦。
  const rejected = await api.submit('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-99/req-1',
    actions: ['pickup_time'],
  });
  assert.equal(rejected.body.results[0].state, 'rejected');
});

test('门店无法确认是否接件时如实给出 unknown，处理方不得自行重放', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  const wo = await api.workorder('guest-1', [{ shop: 'crane', action: 'pickup_time' }]);
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  await api.claim('translate-es');

  await api.markUnknown('crane', 'order-38/req-10');
  let confirmed = true;
  try {
    const r = await api.submit('translate-es', {
      ticketId: ticket.ticketId,
      storeId: 'store-crane',
      requestId: 'order-38/req-10',
      actions: ['pickup_time'],
    });
    confirmed = r.status === 200;
  } catch {
    confirmed = false;
  }
  assert.equal(confirmed, false);

  const facts = await api.receipt('translate-es', 'crane', 'order-38/req-10');
  assert.equal(facts.body.state, 'unknown');
  assert.equal(facts.body.facts[0].receiptId, null);

  // unknown 不是 absent：重试入口必须停手，把不确定性留给门店而不是赌一把重放。
  const retry = await api.retry('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-10',
    actions: ['pickup_time'],
  });
  assert.equal(retry.body.resubmitted, false);
  assert.equal(retry.body.reason, 'receipt_unknown');
});

test('转接票过期后不能重试：收不到确认不延长授权', async t => {
  const harness = await openHarness({ ticketTtlSec: 1 });
  t.after(() => harness.close());
  const api = call(harness);

  const wo = await api.workorder('guest-1', [{ shop: 'crane', action: 'pickup_time' }]);
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  await api.claim('translate-es');
  await new Promise(resolve => setTimeout(resolve, 1100));

  const expired = await api.retry('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-77/req-1',
    actions: ['pickup_time'],
  });
  assert.equal(expired.status, 403);
  assert.match(expired.body.error, /已过期/);

  // 用过期票直接提交，门店验链同样拒绝。
  const direct = await api.submit('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-77/req-2',
    actions: ['pickup_time'],
  });
  assert.equal(direct.status, 403);
});

test('数据隔离：门店资料只在双闸门满足且已接件时返回，内部登录不扩大可见面', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  const wo = await api.workorder('guest-1', [
    { shop: 'crane', action: 'pickup_time' },
    { shop: 'crane', action: 'storage_address' }, // 已撤回
  ]);
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  await api.claim('translate-es');
  const minted = await api.mint('translate-es', {
    ticketId: ticket.ticketId,
    actions: ['pickup_time'],
    storeId: 'store-crane',
  });
  await api.submit('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-data',
    actions: ['pickup_time'],
  });

  // 已接件且仍授权：可以取到本店资料。
  const ok = await api.queryRecord('translate-es', 'crane', {
    ticketToken: ticket.token,
    relayToken: minted.body.credential,
    action: 'pickup_time',
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.counter, 'B3');

  // 内部服务身份登录但没有该事项委托（storage_address 已撤回）：拒绝。
  const noConsent = await api.queryRecord('translate-es', 'crane', {
    ticketToken: ticket.token,
    relayToken: minted.body.credential,
    action: 'storage_address',
  });
  assert.equal(noConsent.status, 403);

  // 西语服务直接以自己的登录身份索要资料，没有顾客委托链：拒绝。
  const relay = harness.relays['translate-es'];
  const bare = await signedPost(harness.stores.crane.origin, relay, '/records/query', {
    ticketToken: ticket.token,
    relayToken: 'not-a-token',
    action: 'pickup_time',
  });
  assert.equal(bare.status, 403);

  // 服务台与转接服务的任何响应里都不含门店资料字段。
  const status = await api.customerStatus('guest-1');
  assert.equal(JSON.stringify(status.body).includes('warehouse'), false);
  const admin = await api.adminWorkorder(wo.body.workorderId);
  assert.equal(JSON.stringify(admin.body).includes('warehouse'), false);
  assert.equal(JSON.stringify(admin.body).includes('pickupWindow'), false);
});

test('服务台只能看调度范围：工单视图不含门店资料，跨顾客互不可见', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  const wo = await api.workorder('guest-1', [{ shop: 'crane', action: 'pickup_time' }]);
  await api.claim('translate-es');
  const ticket = wo.body.tickets[0];
  await api.submit('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-desk',
    actions: ['pickup_time'],
  });

  const view = await api.adminWorkorder(wo.body.workorderId);
  assert.equal(view.status, 200);
  assert.ok(view.body.receipts[0].receiptId);
  for (const receipt of view.body.receipts) {
    assert.equal(receipt.data, undefined);
    assert.equal(receipt.businessData, undefined);
  }

  // 顾客状态查询按顾客隔离。
  const other = await api.customerStatus('guest-other');
  assert.deepEqual(other.body.items, []);
});
