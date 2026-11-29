// 门店（鹤店/芦店）：凭证链的终点与资料的实际保管者。
// 接件必须同时通过两道闸门：
//   A. 本地服务身份：令牌 aud 必须等于本门店的服务身份，且目录登记的域名与本店一致；
//   B. 顾客委托：向服务台做实时逐项 introspection（撤回会在这里被拦下）。
// 接件事实以本店台账为准：已接件后再撤回不影响已接事项；unknown 表示收到过但无法确认。
import {
  assertAttenuation,
  keyFromJwk,
  verifyToken,
  verifyRequestHeaders,
} from './crypto.mjs';
import { createNode, readJson, reply, signedJson } from './web.mjs';

export async function openStore({
  directory,
  keyPair,
  id,
  domain,
  deskId = 'concierge',
  port = 0,
  businessRecords = [],
}) {
  const node = createNode();
  // 台账键为“请求标识 + 事项”，同一请求的不同事项各自独立落账。
  const ledger = new Map();
  // 演练控制：
  //  - holdRequestIds：接件已落账但响应被销毁，模拟“已接件、确认丢失”；
  //  - unknownRequestIds：收到请求但无法确认是否完成接件，台账只留 unknown 痕迹。
  const holdRequestIds = new Set();
  const unknownRequestIds = new Set();
  let receiptSeq = 0;

  const resolveKey = serviceId => {
    const entry = directory.resolve(serviceId);
    return entry ? keyFromJwk(entry.jwk) : null;
  };

  function authenticate(request, raw) {
    return verifyRequestHeaders(
      request.headers,
      request.method,
      new URL(request.url, 'http://x').pathname,
      raw,
      resolveKey,
    );
  }

  const ledgerKey = (requestId, action) => `${requestId} ${action}`;

  function ledgerEntries(requestId, caller) {
    return [...ledger.values()].filter(
      entry => entry.requestId === requestId && entry.caller === caller,
    );
  }

  // 验证完整凭证链：服务台转接票 -> 处理方衰减凭据，并检查 aud 绑定。
  async function verifyChain(ticketToken, relayToken) {
    try {
      const { payload: ticket } = await verifyToken(ticketToken, kid => resolveKey(kid));
      if (ticket.typ !== 'transfer-ticket' || ticket.iss !== deskId) {
        throw new Error('转接票不是服务台签发');
      }
      const { payload: relay } = await verifyToken(relayToken, kid => resolveKey(kid));
      if (relay.typ !== 'processor-credential') {
        throw new Error('处理方凭据类型不正确');
      }
      // 衰减校验覆盖：顾客/门店/票号不可变、动作只能收窄、路径只能追加、有效期不可延长。
      assertAttenuation(ticket, relay, id);
      return { ticket, relay };
    } catch (error) {
      throw Object.assign(new Error(error.message), { status: 403 });
    }
  }

  // 闸门 A 的第二部分：目录里这个门店身份登记的域名必须就是本店域名。
  function assertLocalDomain() {
    const entry = directory.resolve(id);
    if (!entry || entry.kind !== 'store') {
      throw Object.assign(new Error('本店服务身份未在目录登记'), { status: 403 });
    }
    if (entry.domain && entry.domain !== domain) {
      throw Object.assign(new Error('服务身份与门店域名不匹配'), { status: 403 });
    }
  }

  // 闸门 B：向服务台实时核验顾客当前许可。
  async function checkConsents(caller, customer, shop, actions) {
    const desk = directory.resolve(deskId);
    const { status, body } = await signedJson(
      desk.origin,
      'POST',
      '/introspect',
      { id, privateKey: keyPair.privateKey },
      { customer, shop, actions },
    );
    if (status !== 200) throw new Error(`服务台委托核验失败：${body.error}`);
    return body.checks;
  }

  node.get('/health', (request, response) => reply(response, 200, { status: 'ok', id, domain }));

  // 演练控制接口（仅本地）。
  node.post('/test/hold', async (request, response) => {
    const { body } = await readJson(request);
    holdRequestIds.add(body.requestId);
    reply(response, 200, { held: body.requestId });
  });

  node.post('/test/mark-unknown', async (request, response) => {
    const { body } = await readJson(request);
    unknownRequestIds.add(body.requestId);
    reply(response, 200, { unknown: body.requestId });
  });

  function viewOf(entry) {
    return {
      requestId: entry.requestId,
      caller: entry.caller,
      customer: entry.customer,
      action: entry.action,
      state: entry.state,
      receivedAt: entry.receivedAt,
      receiptId: entry.receiptId,
      reason: entry.reason ?? null,
    };
  }

  // 处理方提交接件：逐项独立裁决，部分撤回不影响其他事项。
  node.post('/acceptances', async (request, response) => {
    const { raw, body } = await readJson(request);
    const caller = authenticate(request, raw);
    const { ticketToken, relayToken, requestId } = body;
    if (!ticketToken || !relayToken || !requestId) {
      reply(response, 400, { error: '提交需要票、处理方凭据和本次请求标识' });
      return;
    }

    // 幂等：同一个请求标识重复提交，直接回台账事实，不重复接件。
    const prior = ledgerEntries(requestId, caller);
    if (prior.length) {
      reply(response, 200, { idempotent: true, results: prior.map(viewOf) });
      return;
    }

    const { ticket, relay } = await verifyChain(ticketToken, relayToken);
    assertLocalDomain();
    if (relay.iss !== caller) {
      throw Object.assign(new Error('请求来源与凭据签发处理方不一致'), { status: 403 });
    }

    // 演练场景：门店收到了请求，但无法确认接件是否完成，只留 unknown 痕迹，不给确认。
    if (unknownRequestIds.has(requestId)) {
      unknownRequestIds.delete(requestId);
      for (const action of relay.actions) {
        ledger.set(ledgerKey(requestId, action), {
          requestId,
          caller,
          customer: relay.sub,
          action,
          state: 'unknown',
          reason: 'acceptance_uncertain',
          receivedAt: null,
          receiptId: null,
        });
      }
      setTimeout(() => request.socket.destroy(), 30);
      return;
    }

    const checks = await checkConsents(caller, relay.sub, relay.shop, relay.actions);
    const results = [];
    for (const check of checks) {
      if (!check.permitted) {
        // 被拦截的事项单独记录为拒绝，绝不因为它而取消同请求中的其他事项。
        ledger.set(ledgerKey(requestId, check.action), {
          requestId,
          caller,
          customer: relay.sub,
          action: check.action,
          state: 'rejected',
          reason: check.reason,
          receivedAt: null,
          receiptId: null,
        });
        results.push({ action: check.action, state: 'rejected', reason: check.reason });
        continue;
      }
      const receiptId = `${domain === 'crane' ? 'cr' : 'rd'}-${++receiptSeq}`;
      const entry = {
        requestId,
        caller,
        customer: relay.sub,
        action: check.action,
        state: 'accepted',
        receivedAt: new Date().toISOString(),
        receiptId,
        ticketId: ticket.ticket,
      };
      ledger.set(ledgerKey(requestId, check.action), entry);
      results.push({
        action: check.action,
        state: 'accepted',
        receiptId,
        receivedAt: entry.receivedAt,
      });
    }

    // 模拟“调用超时但实际已接件”：台账已写入，响应挂起一段时间后销毁连接。
    if (holdRequestIds.has(requestId)) {
      holdRequestIds.delete(requestId);
      setTimeout(() => request.socket.destroy(), 30);
      return;
    }
    reply(response, 200, {
      store: id,
      domain,
      results,
      acceptedCount: results.filter(result => result.state === 'accepted').length,
    });
  });

  // 处理方查询“自己的”接件事实：accepted / unknown / rejected / absent 四态。
  // 别家门店的回执编号在这里查不到，也不能让另一个门店替答。
  node.get('/receipts/:requestId', async (request, response, { params }) => {
    const { raw } = await readJson(request);
    const caller = authenticate(request, raw);
    const own = ledgerEntries(params.requestId, caller);
    if (own.length === 0) {
      reply(response, 200, { requestId: params.requestId, state: 'absent' });
      return;
    }
    const hasAccepted = own.some(entry => entry.state === 'accepted');
    const hasUnknown = own.some(entry => entry.state === 'unknown');
    reply(response, 200, {
      requestId: params.requestId,
      // 有 accepted 才能确认接件；只有 unknown/rejected 痕迹时绝不能谎称已接件。
      state: hasAccepted ? 'accepted' : hasUnknown ? 'unknown' : 'rejected',
      facts: own.map(viewOf),
    });
  });

  // 门店资料读取：必须同时持有有效委托且该事项确已由本店接件。
  // 成功登录的内部服务若没有对应顾客委托，同样拿不到资料。
  node.post('/records/query', async (request, response) => {
    const { raw, body } = await readJson(request);
    const caller = authenticate(request, raw);
    let chain;
    try {
      chain = await verifyChain(body.ticketToken, body.relayToken);
    } catch (error) {
      throw Object.assign(new Error(error.message), { status: 403 });
    }
    const { relay } = chain;
    const { action } = body;
    assertLocalDomain();
    const checks = await checkConsents(caller, relay.sub, relay.shop, [action]);
    if (!checks[0].permitted) {
      reply(response, 403, { error: '当前没有该顾客的有效委托' });
      return;
    }
    const accepted = [...ledger.values()].find(
      entry =>
        entry.customer === relay.sub &&
        entry.action === action &&
        entry.state === 'accepted',
    );
    if (!accepted) {
      reply(response, 403, { error: '该事项尚未由本店接件' });
      return;
    }
    const record = businessRecords.find(
      item => item.customer === relay.sub && item.action === action,
    );
    if (!record) {
      reply(response, 404, { error: '本店没有对应资料' });
      return;
    }
    reply(response, 200, { store: id, action, data: record.data });
  });

  const server = await node.listen(port);
  return {
    id,
    domain,
    origin: `http://127.0.0.1:${server.address().port}`,
    server,
    keyPair,
    ledger,
  };
}
