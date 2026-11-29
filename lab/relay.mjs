// 转接服务（处理方）：
//   1. 只能领取服务台签给“自己”的转接票，不能看订单或联系地址；
//   2. 只能基于已领取的票衰减出处理方凭据：动作收窄、路径追加、aud 绑定目标门店；
//      不同转接请求的许可永远不能拼成更大范围；
//   3. 向门店提交接件；超时后先查自己的接件事实，只有确认 absent 且当前仍授权才重试。
import {
  assertAttenuation,
  decodeToken,
  issueToken,
  keyFromJwk,
  verifyRequestHeaders,
} from './crypto.mjs';
import { createNode, readJson, reply, signedJson } from './web.mjs';

export async function openRelay({ directory, keyPair, id, deskId = 'concierge', port = 0 }) {
  const node = createNode();
  // ticketId -> { claims, token }，只保存签给本服务的票，逐票独立。
  const heldTickets = new Map();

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

  function desk() {
    return directory.resolve(deskId);
  }

  const caller = () => ({ id, privateKey: keyPair.privateKey });

  // 内部衰减：所有范围约束在一处收口。
  function mint(ticketId, actions, storeId) {
    const held = heldTickets.get(ticketId);
    if (!held) throw Object.assign(new Error('本服务没有持有这张转接票'), { status: 404 });
    const ticket = held.claims;
    if (!Array.isArray(actions) || actions.length === 0) {
      throw Object.assign(new Error('需要明确收窄后的动作清单'), { status: 400 });
    }
    const outside = actions.filter(action => !ticket.actions.includes(action));
    if (outside.length) {
      throw Object.assign(new Error(`动作超出本票范围：${outside.join(',')}`), { status: 403 });
    }
    const target = directory.resolve(storeId);
    if (!target || target.kind !== 'store' || target.domain !== ticket.shop) {
      throw Object.assign(new Error('目标门店未登记或与票据门店不一致'), { status: 403 });
    }
    const now = Date.now();
    const claims = {
      v: 1,
      typ: 'processor-credential',
      jti: `pc-${id}-${ticketId}-${now.toString(36)}`,
      ticket: ticketId,
      workorder: ticket.workorder,
      sub: ticket.sub,
      shop: ticket.shop,
      actions,
      iss: id,
      aud: storeId,
      path: [...ticket.path, id],
      iat: now,
      exp: ticket.exp, // 不延长原票有效期：收不到确认不会让授权续命
    };
    // 自校验一次：衰减规则对内部生成同样强制执行。
    try {
      assertAttenuation(ticket, claims, storeId);
    } catch (error) {
      throw Object.assign(new Error(error.message), { status: 403 });
    }
    return { credential: issueToken(keyPair.privateKey, claims, id), claims, ticketToken: held.token };
  }

  node.get('/health', (request, response) => reply(response, 200, { status: 'ok', id }));

  // 领取服务台签给本服务的待处理票。
  node.post('/tickets/claim', async (request, response) => {
    const { raw } = await readJson(request);
    authenticate(request, raw);
    const { status, body } = await signedJson(desk().origin, 'POST', '/tickets/claim', caller(), {});
    if (status !== 200) {
      reply(response, status, body);
      return;
    }
    const result = [];
    for (const token of body.tokens ?? []) {
      const { payload } = decodeToken(token);
      heldTickets.set(payload.ticket, { claims: payload, token });
      result.push({ ticketId: payload.ticket, shop: payload.shop, actions: payload.actions });
    }
    reply(response, 200, { claimed: result });
  });

  // 衰减出票（外部入口）：只允许在单张已持票范围内收窄，禁止跨票拼合。
  node.post('/credentials/mint', async (request, response) => {
    const { raw, body } = await readJson(request);
    authenticate(request, raw);
    const minted = mint(body.ticketId, body.actions, body.storeId);
    reply(response, 201, { credential: minted.credential, claims: minted.claims });
  });

  // 向门店提交一次，并把门店回执（仅元数据）回报服务台。
  async function submitOnce({ ticketId, storeId, requestId, actions }) {
    const held = heldTickets.get(ticketId);
    if (!held) return { status: 404, body: { error: '未持有该票' } };
    const minted = mint(ticketId, actions, storeId);
    const store = directory.resolve(storeId);
    const result = await signedJson(store.origin, 'POST', '/acceptances', caller(), {
      ticketToken: minted.ticketToken,
      relayToken: minted.credential,
      requestId,
    });
    if (result.status === 200 && !result.body.idempotent) {
      for (const item of result.body.results ?? []) {
        await signedJson(desk().origin, 'POST', '/receipts', caller(), {
          ticketId,
          shop: held.claims.shop,
          action: item.action,
          receiptId: item.receiptId,
          state: item.state,
        });
      }
    }
    return result;
  }

  node.post('/submissions', async (request, response) => {
    const { raw, body } = await readJson(request);
    authenticate(request, raw);
    // 业务校验错误返回状态码；门店连接中断等传输错误继续抛出，
    // 让调用方真实经历“没有收到确认”，而不是拿到一个伪成功响应。
    try {
      const result = await submitOnce(body);
      reply(response, result.status, result.body);
    } catch (error) {
      if (error.status) reply(response, error.status, { error: error.message });
      else throw error;
    }
  });

  // 超时重试入口：先查门店接件事实，再查服务台当前授权，两者满足才重新提交。
  node.post('/submissions/retry', async (request, response) => {
    const { raw, body } = await readJson(request);
    authenticate(request, raw);
    const { ticketId, storeId, requestId, actions } = body;
    const held = heldTickets.get(ticketId);
    if (!held) {
      reply(response, 404, { error: '未持有该票' });
      return;
    }
    if (held.claims.exp <= Date.now()) {
      reply(response, 403, { error: '转接票已过期，未收到确认不会延长授权' });
      return;
    }
    const store = directory.resolve(storeId);
    const lookup = await signedJson(
      store.origin,
      'GET',
      `/receipts/${encodeURIComponent(requestId)}`,
      caller(),
      {},
    );
    // 已接件或无法确认时都不得重试，只有明确 absent 才可能重放。
    if (lookup.body.state !== 'absent') {
      reply(response, 200, {
        resubmitted: false,
        reason: `receipt_${lookup.body.state}`,
        facts: lookup.body,
      });
      return;
    }
    const introspect = await signedJson(
      desk().origin,
      'POST',
      `/tickets/${encodeURIComponent(ticketId)}/introspect`,
      caller(),
      { actions },
    );
    const stillAllowed = (introspect.body.checks ?? []).every(check => check.permitted);
    if (!stillAllowed) {
      reply(response, 200, {
        resubmitted: false,
        reason: 'no_longer_authorized',
        checks: introspect.body.checks,
      });
      return;
    }
    const result = await submitOnce({ ticketId, storeId, requestId, actions });
    reply(response, result.status, { resubmitted: true, result: result.body });
  });

  const server = await node.listen(port);
  return {
    id,
    origin: `http://127.0.0.1:${server.address().port}`,
    server,
    keyPair,
    heldTickets,
  };
}
