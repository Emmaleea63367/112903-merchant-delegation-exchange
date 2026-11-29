import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openHarness } from '../lab/harness.mjs';
import { call, settle } from './helpers.mjs';

// 种子数据：guest-1 在鹤店有 pickup_time、storage_address 两项许可，
// 其中 storage_address（permission-2）已被 stop-2 撤回；芦店有 pickup_time。
// 委托路径：translate-es 可代理鹤店两项与芦店 pickup_time；translate-fr 可代理芦店 pickup_time。
test('完整链路：拆票、领取、衰减凭据、门店双闸门接件、回执回报', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  const wo = await api.workorder('guest-1', [
    { shop: 'crane', action: 'pickup_time' },
    { shop: 'crane', action: 'storage_address' }, // 已撤回
    { shop: 'reed', action: 'pickup_time' },
  ]);
  assert.equal(wo.status, 201);
  // 被撤回的事项在拆票阶段就拿不到票。
  assert.deepEqual(wo.body.skipped, [
    { shop: 'crane', action: 'storage_address', reason: 'no_active_consent' },
  ]);
  const shops = wo.body.tickets.map(ticket => `${ticket.through}:${ticket.shop}`).sort();
  assert.deepEqual(shops, ['translate-es:crane', 'translate-fr:reed']);

  // 西语转接服务领取自己的票，法语服务拿不到西语的票。
  const claimed = await api.claim('translate-es');
  assert.equal(claimed.status, 200);
  assert.deepEqual(claimed.body.claimed.map(item => item.shop), ['crane']);
  const claimedFr = await api.claim('translate-fr');
  assert.deepEqual(claimedFr.body.claimed.map(item => item.shop), ['reed']);

  const esTicket = wo.body.tickets.find(ticket => ticket.through === 'translate-es');
  const minted = await api.mint('translate-es', {
    ticketId: esTicket.ticketId,
    actions: ['pickup_time'],
    storeId: 'store-crane',
  });
  assert.equal(minted.status, 201);
  assert.deepEqual(minted.body.claims.path, ['concierge', 'translate-es']);
  assert.equal(minted.body.claims.aud, 'store-crane');

  const submitted = await api.submit('translate-es', {
    ticketId: esTicket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-9',
    actions: ['pickup_time'],
  });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.acceptedCount, 1);
  assert.equal(submitted.body.results[0].state, 'accepted');
  assert.match(submitted.body.results[0].receiptId, /^cr-\d+$/); // 鹤店自己的回执编号

  // 服务台只看到调度回执，不含任何资料字段。
  const adminView = await api.adminWorkorder(wo.body.workorderId);
  const receipt = adminView.body.receipts.find(item => item.action === 'pickup_time');
  assert.equal(receipt.shop, 'crane');
  assert.equal(receipt.state, 'accepted');
  assert.equal(receipt.businessData, undefined);

  // 顾客状态：鹤店 pickup_time 已被接手；撤回项标注 retracted 且未派发。
  const status = await api.customerStatus('guest-1');
  const byKey = new Map(status.body.items.map(item => [`${item.shop}:${item.action}`, item]));
  assert.equal(byKey.get('crane:pickup_time').acceptedBy, 'crane');
  assert.equal(byKey.get('crane:storage_address').consentStatus, 'retracted');
  assert.equal(byKey.get('crane:storage_address').dispatchStatus, 'not_dispatched');
  // 芦店票已被法语转接服务领取，但门店尚未接件：如实显示“未交给门店”。
  assert.equal(byKey.get('reed:pickup_time').dispatchStatus, 'ticket_issued_not_accepted');
});

test('多事项请求逐项裁决：一项被撤回不取消其他已授权事项', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  // 先补登一项新许可，使同一张票里同时含有效与被撤回事项。
  const added = await (
    await fetch(`${api.deskOrigin}/customers/consents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customer: 'guest-1', shop: 'crane', action: 'storage_address' }),
    })
  ).json();

  const wo = await api.workorder('guest-1', [
    { shop: 'crane', action: 'pickup_time' },
    { shop: 'crane', action: 'storage_address' },
  ]);
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  await api.claim('translate-es');

  // 在门店接件前撤回 storage_address，pickup_time 仍然有效。
  const retract = await api.retract('guest-1', added.consentId);
  assert.equal(retract.status, 200);

  const result = await api.submit('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-mixed',
    actions: ['pickup_time', 'storage_address'],
  });
  assert.equal(result.status, 200);
  const states = Object.fromEntries(result.body.results.map(item => [item.action, item.state]));
  assert.equal(states.pickup_time, 'accepted');
  assert.equal(states.storage_address, 'rejected');

  // 顾客侧：撤回项与已接项各自独立呈现。
  const status = await api.customerStatus('guest-1');
  const byKey = new Map(status.body.items.map(item => [`${item.shop}:${item.action}`, item]));
  assert.equal(byKey.get('crane:pickup_time').acceptedBy, 'crane');
  assert.equal(byKey.get('crane:storage_address').consentStatus, 'retracted');
});

test('撤回只针对单项：同顾客其他许可保留，且接件后的撤回不改变接件边界', async t => {
  const harness = await openHarness();
  t.after(() => harness.close());
  const api = call(harness);

  const added = await (
    await fetch(`${api.deskOrigin}/customers/consents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customer: 'guest-1', shop: 'crane', action: 'storage_address' }),
    })
  ).json();
  const wo = await api.workorder('guest-1', [
    { shop: 'crane', action: 'pickup_time' },
    { shop: 'crane', action: 'storage_address' },
  ]);
  const ticket = wo.body.tickets.find(item => item.shop === 'crane');
  await api.claim('translate-es');
  await api.submit('translate-es', {
    ticketId: ticket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-8',
    actions: ['pickup_time', 'storage_address'],
  });

  // 接件之后撤回：许可清单状态改变，但台账中的接件事实保持 accepted。
  await api.retract('guest-1', added.consentId);
  const facts = await api.receipt('translate-es', 'crane', 'order-38/req-8');
  assert.equal(facts.body.state, 'accepted');
  assert.ok(facts.body.facts.every(item => item.state === 'accepted'));
});
