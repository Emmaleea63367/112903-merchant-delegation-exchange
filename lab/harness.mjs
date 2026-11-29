// 本地演练总装：启动目录、服务台、两个转接服务（西语/法语）、两家门店（鹤店/芦店）。
// 所有服务只监听回环地址；种子记录来自 data/，与 feeds 资料服务使用同一套合成数据。
import { readFile } from 'node:fs/promises';
import { generateServiceKey } from './crypto.mjs';
import { openDirectory, registerService } from './directory.mjs';
import { openDesk } from './desk.mjs';
import { openRelay } from './relay.mjs';
import { openStore } from './store.mjs';

async function loadSeed(name) {
  const url = new URL(`../data/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(url, 'utf8')).records;
}

// 门店内部资料：只保存在门店本地，永远不进服务台与转接服务。
const CRANE_DATA = [
  { customer: 'guest-1', action: 'pickup_time', data: { pickupWindow: '2030-04-19 10:00-12:00', counter: 'B3' } },
  { customer: 'guest-1', action: 'storage_address', data: { warehouse: '北区暂存仓 A-17', contact: '门店内线 802' } },
];
const REED_DATA = [
  { customer: 'guest-1', action: 'pickup_time', data: { pickupWindow: '2030-04-19 14:00-15:00', counter: 'R1' } },
];

export async function openHarness({ ticketTtlSec = 300 } = {}) {
  const directory = await openDirectory();

  const deskKey = generateServiceKey();
  const relayEsKey = generateServiceKey();
  const relayFrKey = generateServiceKey();
  const craneKey = generateServiceKey();
  const reedKey = generateServiceKey();

  const desk = await openDesk({
    directory,
    keyPair: deskKey,
    seeds: {
      consents: await loadSeed('customers'),
      delegations: await loadSeed('services'),
    },
    ticketTtlSec,
  });
  const relayEs = await openRelay({ directory, keyPair: relayEsKey, id: 'translate-es' });
  const relayFr = await openRelay({ directory, keyPair: relayFrKey, id: 'translate-fr' });
  const crane = await openStore({
    directory,
    keyPair: craneKey,
    id: 'store-crane',
    domain: 'crane',
    businessRecords: CRANE_DATA,
  });
  const reed = await openStore({
    directory,
    keyPair: reedKey,
    id: 'store-reed',
    domain: 'reed',
    businessRecords: REED_DATA,
  });

  // 统一登记服务身份；门店额外登记其业务域名，供“本地服务身份”闸门核对。
  await registerService(directory, desk.id, 'desk', desk.origin, deskKey);
  await registerService(directory, relayEs.id, 'relay', relayEs.origin, relayEsKey);
  await registerService(directory, relayFr.id, 'relay', relayFr.origin, relayFrKey);
  await registerService(directory, crane.id, 'store', crane.origin, craneKey);
  await registerService(directory, reed.id, 'store', reed.origin, reedKey);
  directory.resolve(crane.id).domain = 'crane';
  directory.resolve(reed.id).domain = 'reed';

  return {
    directory,
    desk,
    relays: { 'translate-es': relayEs, 'translate-fr': relayFr },
    stores: { crane, reed },
    async close() {
      await Promise.all([
        desk.server.close(),
        relayEs.server.close(),
        relayFr.server.close(),
        crane.server.close(),
        reed.server.close(),
        directory.server.close(),
      ]);
    },
  };
}
