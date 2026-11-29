// 测试辅助：在真实回环 HTTP 上发起带服务签名的调用。
import { signedJson as signed, postJson, getJson } from '../lab/web.mjs';

export function call(harness) {
  const { desk, relays, stores } = harness;

  function relay(id) {
    const node = relays[id];
    return { id: node.id, privateKey: node.keyPair.privateKey };
  }
  function deskCaller() {
    return { id: desk.id, privateKey: desk.keyPair.privateKey };
  }

  return {
    deskOrigin: desk.origin,
    async workorder(customer, items, extra = {}) {
      return postJson(`${desk.origin}/workorders`, { customer, items, ...extra });
    },
    async customerStatus(customer) {
      return getJson(`${desk.origin}/customers/${encodeURIComponent(customer)}/status`);
    },
    async retract(customer, consentId) {
      return postJson(`${desk.origin}/customers/consents/${encodeURIComponent(consentId)}/retract`, { customer });
    },
    async claim(relayId) {
      return signed(relays[relayId].origin, 'POST', '/tickets/claim', relay(relayId), {});
    },
    async mint(relayId, payload) {
      return signed(relays[relayId].origin, 'POST', '/credentials/mint', relay(relayId), payload);
    },
    async submit(relayId, payload) {
      return signed(relays[relayId].origin, 'POST', '/submissions', relay(relayId), payload);
    },
    async retry(relayId, payload) {
      return signed(relays[relayId].origin, 'POST', '/submissions/retry', relay(relayId), payload);
    },
    async receipt(relayId, storeName, requestId) {
      return signed(
        stores[storeName].origin,
        'GET',
        `/receipts/${encodeURIComponent(requestId)}`,
        relay(relayId),
        {},
      );
    },
    async hold(storeName, requestId) {
      return postJson(`${stores[storeName].origin}/test/hold`, { requestId });
    },
    async markUnknown(storeName, requestId) {
      return postJson(`${stores[storeName].origin}/test/mark-unknown`, { requestId });
    },
    async queryRecord(relayId, storeName, payload) {
      return signed(stores[storeName].origin, 'POST', '/records/query', relay(relayId), payload);
    },
    async adminWorkorder(workorderId) {
      return signed(
        desk.origin,
        'GET',
        `/admin/workorders/${encodeURIComponent(workorderId)}`,
        deskCaller(),
        {},
      );
    },
    async addDelegation(caller, payload) {
      return signed(desk.origin, 'POST', '/admin/delegations', relay(caller), payload);
    },
    async introspectAsStore(storeName, payload) {
      const node = stores[storeName];
      return signed(desk.origin, 'POST', '/introspect', {
        id: node.id,
        privateKey: node.keyPair.privateKey,
      }, payload);
    },
    async rawMint(relayId, path, payload) {
      return signed(relays[relayId].origin, path || '/credentials/mint', relay(relayId), payload);
    },
    store: name => stores[name],
    relayNode: id => relays[id],
  };
}

export async function settle(millis) {
  await new Promise(resolve => setTimeout(resolve, millis));
}
