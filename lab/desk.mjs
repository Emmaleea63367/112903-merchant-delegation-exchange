// 服务台（concierge）：
//   1. 保管顾客逐项许可与撤回记录（信任根之一）；
//   2. 审批本地登记的处理方可以代理的门店和动作；
//   3. 把一个工单按“转接服务 × 门店”拆成若干转接票，逐票签名；
//   4. 向门店提供实时的顾客委托核验，向顾客提供事项状态查询；
//   5. 只收调度回执，从不接触门店的取件时间、联系地址等资料。
import { issueToken, keyFromJwk, verifyRequestHeaders } from './crypto.mjs';
import { createNode, readJson, reply } from './web.mjs';

const DEFAULT_TTL_SECONDS = 300;

export async function openDesk({
  directory,
  keyPair,
  id = 'concierge',
  port = 0,
  seeds = {},
  ticketTtlSec = DEFAULT_TTL_SECONDS,
}) {
  const node = createNode();
  const consents = new Map(); // consentId -> 顾客许可（含撤回状态）
  const delegations = new Map(); // delegationId -> 处理方委托
  const workorders = new Map(); // 工单号 -> 工单
  const tickets = new Map(); // 转接票号 -> 票据记录
  const receipts = []; // 处理方回执，仅调度元数据
  let ticketSeq = 0;
  let workorderSeq = 0;
  let consentSeq = 0;

  // 目录中已登记的服务公钥，用来验证所有对服务台的服务间调用。
  const resolveKey = serviceId => {
    const entry = directory.resolve(serviceId);
    return entry ? keyFromJwk(entry.jwk) : null;
  };

  function authenticate(request, raw) {
    return verifyRequestHeaders(request.headers, request.method, new URL(request.url, 'http://x').pathname, raw, resolveKey);
  }

  function activeConsents(customer, shop, action) {
    return [...consents.values()].filter(
      entry =>
        entry.customer === customer &&
        entry.shop === shop &&
        entry.action === action &&
        entry.status === 'active',
    );
  }

  // 门店实时核验顾客委托：逐条返回，绝不按工单号猜测。
  function introspect(customer, shop, actions) {
    return actions.map(action => {
      const match = activeConsents(customer, shop, action)[0];
      if (match) return { shop, action, permitted: true, consentId: match.id };
      const retracted = [...consents.values()].find(
        entry => entry.customer === customer && entry.shop === shop && entry.action === action,
      );
      return {
        shop,
        action,
        permitted: false,
        reason: retracted?.status === 'retracted' ? 'consent_retracted' : 'no_consent',
      };
    });
  }

  // 载入 data/ 下的合成种子：customers 的许可与撤回、services 的委托与门店身份。
  function seed() {
    for (const record of seeds.consents ?? []) {
      if (record.retracts) {
        const original = consents.get(record.retracts);
        if (original) original.status = 'retracted';
        continue;
      }
      consents.set(record.id, { ...record, status: 'active' });
    }
    for (const record of seeds.delegations ?? []) {
      if (!record.through) continue; // 门店自身服务身份记录不是处理方委托
      delegations.set(record.id, { ...record });
    }
  }
  seed();

  node.get('/health', (request, response) => reply(response, 200, { status: 'ok', id }));

  // ---- 顾客侧：逐项许可登记、逐项撤回、状态查询 ---------------------------

  node.post('/customers/consents', async (request, response) => {
    const { body } = await readJson(request);
    const { customer, shop, action } = body;
    if (!customer || !shop || !action) {
      reply(response, 400, { error: '许可需要 customer、shop、action' });
      return;
    }
    const consentId = `permission-extra-${++consentSeq}`;
    consents.set(consentId, { id: consentId, customer, shop, action, status: 'active' });
    reply(response, 201, { consentId, customer, shop, action, status: 'active' });
  });

  node.post('/customers/consents/:consentId/retract', async (request, response, { params }) => {
    const { body } = await readJson(request);
    const consent = consents.get(params.consentId);
    if (!consent || consent.customer !== body.customer) {
      reply(response, 404, { error: '没有找到属于该顾客的此项许可' });
      return;
    }
    if (consent.status === 'retracted') {
      reply(response, 200, { consentId: consent.id, status: 'retracted', alreadyRetracted: true });
      return;
    }
    consent.status = 'retracted';
    consent.retractedAt = new Date().toISOString();
    // 撤回是逐项的：同顾客的其他许可原样保留。
    reply(response, 200, { consentId: consent.id, status: 'retracted' });
  });

  // 顾客能查到：哪些事项已被哪家门店接手，哪些已撤回、哪些还没交到门店。
  node.get('/customers/:customer/status', (request, response, { params }) => {
    const customer = params.customer;
    const items = [...consents.values()]
      .filter(entry => entry.customer === customer)
      .map(consent => {
        const relatedTickets = [...tickets.values()].filter(
          ticket =>
            ticket.customer === customer &&
            ticket.shop === consent.shop &&
            ticket.actions.includes(consent.action),
        );
        const accepted = receipts.find(
          receipt =>
            receipt.customer === customer &&
            receipt.shop === consent.shop &&
            receipt.action === consent.action &&
            receipt.state === 'accepted',
        );
        const ticket = relatedTickets[0];
        // 只有门店实际接手才算“交给门店”；票已签发/领取但被撤回或拦下的，仍如实标注未交给门店。
        let dispatchStatus;
        if (accepted) dispatchStatus = 'accepted_by_store';
        else if (ticket) dispatchStatus = 'ticket_issued_not_accepted';
        else dispatchStatus = 'not_dispatched';
        return {
          shop: consent.shop,
          action: consent.action,
          consentId: consent.id,
          consentStatus: consent.status,
          dispatchStatus,
          acceptedBy: accepted ? accepted.shop : null,
          receiptId: accepted ? accepted.receiptId : null,
        };
      });
    reply(response, 200, { customer, items });
  });

  // ---- 服务台内部：审批本地登记的处理方 ----------------------------------

  node.post('/admin/delegations', async (request, response) => {
    const { raw, body } = await readJson(request);
    authenticate(request, raw);
    const { id: delegationId, through, targets } = body;
    if (!through || !targets || typeof targets !== 'object') {
      reply(response, 400, { error: '委托需要 through 与 targets' });
      return;
    }
    // 只能批准在目录里登记过的处理方身份。
    if (!directory.resolve(through)) {
      reply(response, 400, { error: `处理方 ${through} 尚未登记服务身份` });
      return;
    }
    delegations.set(delegationId, { id: delegationId, through, targets });
    reply(response, 201, { delegationId, through, targets });
  });

  // ---- 工单：按委托路径拆票，逐票签名 ------------------------------------

  node.post('/workorders', async (request, response) => {
    const { body } = await readJson(request);
    const { customer, items, ttlSec = ticketTtlSec } = body;
    if (!customer || !Array.isArray(items) || items.length === 0) {
      reply(response, 400, { error: '工单需要 customer 和至少一个事项' });
      return;
    }
    const now = Date.now();
    const workorderId = `wo-${++workorderSeq}`;
    const issued = [];
    const skipped = [];

    for (const item of items) {
      const { shop, action } = item;
      const consent = activeConsents(customer, shop, action)[0];
      if (!consent) {
        skipped.push({ ...item, reason: 'no_active_consent' });
        continue;
      }
      const delegation = [...delegations.values()].findLast(entry =>
        (entry.targets[shop] ?? []).includes(action),
      );
      if (!delegation) {
        skipped.push({ ...item, reason: 'no_registered_delegation' });
        continue;
      }
      issued.push({ shop, action, consentId: consent.id, through: delegation.through });
    }

    // 同一“转接服务 × 门店”的事项合并到一张票；不同转接请求各自独立成票。
    const groups = new Map();
    for (const entry of issued) {
      const key = `${entry.through}|${entry.shop}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }

    const ticketViews = [];
    for (const [key, group] of groups) {
      const [through, shop] = key.split('|');
      const ticketId = `tt-${++ticketSeq}`;
      const claims = {
        v: 1,
        typ: 'transfer-ticket',
        jti: ticketId,
        ticket: ticketId,
        workorder: workorderId,
        sub: customer,
        shop,
        actions: group.map(entry => entry.action),
        iss: id,
        aud: through,
        path: [id],
        iat: now,
        exp: now + ttlSec * 1000,
      };
      const token = issueToken(keyPair.privateKey, claims, id);
      tickets.set(ticketId, {
        id: ticketId,
        workorder: workorderId,
        customer,
        shop,
        actions: claims.actions,
        through,
        iat: claims.iat,
        exp: claims.exp,
        status: 'pending',
        token,
      });
      ticketViews.push({ ticketId, through, shop, actions: claims.actions, token });
    }

    workorders.set(workorderId, {
      id: workorderId,
      customer,
      requested: items,
      issued: issued.map(({ shop, action, through }) => ({ shop, action, through })),
      skipped,
      createdAt: new Date(now).toISOString(),
    });
    reply(response, 201, { workorderId, tickets: ticketViews, skipped });
  });

  // 服务台凭工单号只看自己的调度范围，不含门店资料。
  node.get('/admin/workorders/:workorderId', async (request, response, { params }) => {
    const workorder = workorders.get(params.workorderId);
    if (!workorder) {
      reply(response, 404, { error: '没有此工单' });
      return;
    }
    const workorderReceipts = receipts
      .filter(receipt => receipt.workorder === workorder.id)
      .map(({ businessData, ...safe }) => safe);
    reply(response, 200, { ...workorder, receipts: workorderReceipts });
  });

  // ---- 转接服务：领取属于自己的票、核验票内事项 ----------------------------

  node.post('/tickets/claim', async (request, response) => {
    const { raw, body } = await readJson(request);
    const caller = authenticate(request, raw);
    const mine = [...tickets.values()].filter(
      ticket => ticket.through === caller && ticket.status === 'pending',
    );
    for (const ticket of mine) {
      ticket.status = 'claimed';
      ticket.claimedAt = new Date().toISOString();
    }
    reply(response, 200, {
      tickets: mine.map(({ token, ...safe }) => safe),
      tokens: mine.map(ticket => ticket.token),
    });
  });

  // 转接服务只能核验签给自己的票，且核验结果只是布尔结论，不含资料。
  node.post('/tickets/:ticketId/introspect', async (request, response, { params }) => {
    const { raw, body } = await readJson(request);
    const caller = authenticate(request, raw);
    const ticket = tickets.get(params.ticketId);
    if (!ticket || ticket.through !== caller) {
      reply(response, 404, { error: '没有签给本服务的此转接票' });
      return;
    }
    reply(response, 200, {
      ticketId: ticket.id,
      shop: ticket.shop,
      checks: introspect(ticket.customer, ticket.shop, body.actions ?? ticket.actions),
    });
  });

  // ---- 门店：实时顾客委托核验（双闸门之一） --------------------------------

  node.post('/introspect', async (request, response) => {
    const { raw, body } = await readJson(request);
    const caller = authenticate(request, raw);
    const entry = directory.resolve(caller);
    if (entry?.kind !== 'store') {
      reply(response, 403, { error: '只有登记门店可以核验顾客委托' });
      return;
    }
    const { customer, shop, actions } = body;
    if (!customer || !shop || !Array.isArray(actions)) {
      reply(response, 400, { error: '核验需要 customer、shop、actions' });
      return;
    }
    reply(response, 200, { customer, checks: introspect(customer, shop, actions) });
  });

  // ---- 处理方回执：只有调度元数据，门店资料不进服务台 ----------------------

  node.post('/receipts', async (request, response) => {
    const { raw, body } = await readJson(request);
    const caller = authenticate(request, raw);
    const { ticketId, shop, action, receiptId, state } = body;
    const ticket = tickets.get(ticketId);
    if (!ticket || ticket.through !== caller) {
      reply(response, 404, { error: '回执对应的转接票不存在或不属于本服务' });
      return;
    }
    if (ticket.shop !== shop || !ticket.actions.includes(action)) {
      reply(response, 403, { error: '回执事项超出原票范围' });
      return;
    }
    const record = {
      ticketId,
      workorder: ticket.workorder,
      customer: ticket.customer,
      shop,
      action,
      receiptId,
      state,
      reportedBy: caller,
      visibleAt: new Date().toISOString(),
    };
    receipts.push(record);
    reply(response, 201, { accepted: true, receipt: record });
  });

  node.get('/admin/receipts', (request, response) => {
    reply(response, 200, { receipts });
  });

  const server = await node.listen(port);
  return {
    id,
    origin: `http://127.0.0.1:${server.address().port}`,
    server,
    keyPair,
    // 测试与演示用的只读视图
    state: { consents, delegations, workorders, tickets, receipts },
  };
}
