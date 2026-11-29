// 端到端演示：在回环地址启动服务台、两个转接服务、两家门店，
// 逐项展示凭证交换、撤回、双闸门、超时恢复与数据隔离。
// 运行：npm run demo
import { signRequest } from './crypto.mjs';
import { openHarness } from './harness.mjs';
import { getJson, postJson, signedJson } from './web.mjs';

const line = title => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 60 - title.length))}`);

async function signed(node, method, pathname, body) {
  return signedJson(node.origin, method, pathname, { id: node.id, privateKey: node.keyPair.privateKey }, body);
}

async function rawSigned(node, origin, method, pathname, body) {
  const withBody = method.toUpperCase() !== 'GET';
  const raw = withBody ? JSON.stringify(body) : '';
  const response = await fetch(`${origin}${pathname}`, {
    method,
    headers: {
      ...(withBody ? { 'content-type': 'application/json' } : {}),
      ...signRequest(node.keyPair.privateKey, node.id, method, pathname, raw),
    },
    body: withBody ? raw : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

const harness = await openHarness({ ticketTtlSec: 300 });
const { desk, relays, stores } = harness;
const es = relays['translate-es'];
const fr = relays['translate-fr'];

try {
  line('1. 顾客许可现状（种子数据，storage_address 已被顾客撤回）');
  const initial = await getJson(`${desk.origin}/customers/guest-1/status`);
  for (const item of initial.body.items) {
    console.log(`  ${item.shop}/${item.action}：许可=${item.consentStatus}，派发=${item.dispatchStatus}`);
  }

  line('2. 服务台把一个工单按委托路径拆成转接票（逐票签名，不跨请求拼合）');
  const wo = await postJson(`${desk.origin}/workorders`, {
    customer: 'guest-1',
    items: [
      { shop: 'crane', action: 'pickup_time' },
      { shop: 'crane', action: 'storage_address' },
      { shop: 'reed', action: 'pickup_time' },
    ],
  });
  console.log(`  工单 ${wo.body.workorderId}，被拦下的事项：`, wo.body.skipped);
  for (const ticket of wo.body.tickets) {
    console.log(`  转接票 ${ticket.ticketId}：${ticket.through} → ${ticket.shop}，事项=${ticket.actions.join(',')}`);
  }

  line('3. 转接服务只能领取签给自己的票，并衰减出 aud 绑定门店的处理方凭据');
  const esClaimed = await signed(es, 'POST', '/tickets/claim', {});
  const frClaimed = await signed(fr, 'POST', '/tickets/claim', {});
  console.log('  西语服务领到：', esClaimed.body.claimed);
  console.log('  法语服务领到：', frClaimed.body.claimed);
  const craneTicket = wo.body.tickets.find(ticket => ticket.shop === 'crane');
  const minted = await signed(es, 'POST', '/credentials/mint', {
    ticketId: craneTicket.ticketId,
    actions: ['pickup_time'],
    storeId: 'store-crane',
  });
  console.log('  衰减凭据 claims：', {
    sub: minted.body.claims.sub,
    shop: minted.body.claims.shop,
    actions: minted.body.claims.actions,
    aud: minted.body.claims.aud,
    path: minted.body.claims.path.join(' → '),
  });

  line('4. 门店双闸门接件：本地服务身份 + 实时顾客委托，逐项裁决');
  const accepted = await signed(es, 'POST', '/submissions', {
    ticketId: craneTicket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-9',
    actions: ['pickup_time'],
  });
  console.log('  鹤店接件结果：', accepted.body.results);

  line('5. 多事项请求中一项在接件前撤回：其他事项继续，撤回项被拦');
  const added = await postJson(`${desk.origin}/customers/consents`, {
    customer: 'guest-1', shop: 'crane', action: 'storage_address',
  });
  const wo2 = await postJson(`${desk.origin}/workorders`, {
    customer: 'guest-1',
    items: [
      { shop: 'crane', action: 'pickup_time' },
      { shop: 'crane', action: 'storage_address' },
    ],
  });
  const mixedTicket = wo2.body.tickets[0];
  await signed(es, 'POST', '/tickets/claim', {});
  await postJson(`${desk.origin}/customers/consents/${added.body.consentId}/retract`, { customer: 'guest-1' });
  const mixed = await signed(es, 'POST', '/submissions', {
    ticketId: mixedTicket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-mixed',
    actions: ['pickup_time', 'storage_address'],
  });
  for (const result of mixed.body.results) {
    console.log(`  ${result.action}：${result.state}${result.reason ? `（${result.reason}）` : ''}`);
  }

  line('6. 调用超时但门店已接件：先查接件事实，accepted 时绝不重新提交');
  await postJson(`${stores.crane.origin}/test/hold`, { requestId: 'order-38/req-timeout' });
  let confirmed = '拿到确认';
  try {
    const r = await signed(es, 'POST', '/submissions', {
      ticketId: craneTicket.ticketId,
      storeId: 'store-crane',
      requestId: 'order-38/req-timeout',
      actions: ['pickup_time'],
    });
    if (r.status !== 200) confirmed = `未拿到成功确认（HTTP ${r.status}）`;
  } catch {
    confirmed = '连接中断，未拿到确认';
  }
  console.log(`  调用方：${confirmed}`);
  const storeFacts = await rawSigned(es, stores.crane.origin, 'GET', '/receipts/order-38%2Freq-timeout', {});
  console.log('  门店接件事实：', storeFacts.body.state, storeFacts.body.facts?.[0]?.receivedAt);
  const retry = await signed(es, 'POST', '/submissions/retry', {
    ticketId: craneTicket.ticketId,
    storeId: 'store-crane',
    requestId: 'order-38/req-timeout',
    actions: ['pickup_time'],
  });
  console.log('  重试决定：', retry.body);

  line('7. 数据隔离：资料只在门店内，双闸门满足且已接件才可见');
  const record = await rawSigned(es, stores.crane.origin, 'POST', '/records/query', {
    ticketToken: craneTicket.token,
    relayToken: minted.body.credential,
    action: 'pickup_time',
  });
  console.log('  授权读取鹤店资料：', record.body);
  const denied = await rawSigned(es, stores.crane.origin, 'POST', '/records/query', {
    ticketToken: craneTicket.token,
    relayToken: minted.body.credential,
    action: 'storage_address',
  });
  console.log('  无当前委托的读取：', denied.status, denied.body);
  const admin = await signed(desk, 'GET', `/admin/workorders/${wo.body.workorderId}`, {});
  console.log('  服务台工单视图只含调度回执：', admin.body.receipts.map(({ receiptId, shop, action, state }) => ({ receiptId, shop, action, state })));

  line('8. 顾客最终状态：已接手 / 已撤回未派发 一目了然');
  const finalStatus = await getJson(`${desk.origin}/customers/guest-1/status`);
  for (const item of finalStatus.body.items) {
    console.log(`  ${item.shop}/${item.action}：许可=${item.consentStatus}，派发=${item.dispatchStatus}，接手门店=${item.acceptedBy ?? '无'}`);
  }
} finally {
  await harness.close();
}
