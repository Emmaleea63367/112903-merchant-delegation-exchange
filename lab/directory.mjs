// 服务目录：本地演练中的服务身份登记处。
// 每个服务启动时在此登记自己的回环地址与 Ed25519 公钥；
// 各节点只信任目录里登记过的公钥，防止冒名的服务参与交换。
import { generateServiceKey, publicJwk } from './crypto.mjs';
import { createNode, getJson, readJson, reply, signedJson } from './web.mjs';

export async function openDirectory(port = 0) {
  const node = createNode();
  const registry = new Map(); // serviceId -> { id, origin, jwk, kind }

  node.get('/health', (request, response) => reply(response, 200, { status: 'ok' }));

  node.get('/services', (request, response) => {
    // 只返回公开材料，不暴露任何业务数据。
    reply(response, 200, [...registry.values()]);
  });

  node.get('/services/:id', (request, response, { params }) => {
    const entry = registry.get(params.id);
    if (!entry) {
      reply(response, 404, { error: '未登记的服务' });
      return;
    }
    reply(response, 200, entry);
  });

  node.post('/register', async (request, response) => {
    const { body } = await readJson(request);
    const { id, origin, jwk, kind } = body;
    if (!id || !origin || !jwk || typeof jwk !== 'object') {
      reply(response, 400, { error: '登记需要 id、origin 和 JWK 公钥' });
      return;
    }
    // 演练中不允许同名身份顶替：同一 id 重复登记必须公钥一致。
    const existed = registry.get(id);
    if (existed && JSON.stringify(existed.jwk) !== JSON.stringify(jwk)) {
      reply(response, 409, { error: '服务身份已被另一个密钥登记' });
      return;
    }
    registry.set(id, { id, origin, jwk, kind });
    reply(response, 201, { id, registered: true });
  });

  const server = await node.listen(port);
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    origin,
    server,
    registry,
    resolve(serviceId) {
      return registry.get(serviceId) ?? null;
    },
  };
}

// 生成一个新服务的身份材料并登记到目录。
export async function registerService(directory, id, kind, origin, keyPair = generateServiceKey()) {
  const jwk = publicJwk(keyPair);
  const result = await signedJson(directory.origin, 'POST', '/register', {
    id,
    privateKey: keyPair.privateKey,
  }, { id, origin, jwk, kind });
  if (result.status !== 201) throw new Error(`服务 ${id} 登记失败：${result.body.error}`);
  return { id, origin, kind, keyPair, jwk };
}

// 供其他节点使用：从目录拉取已登记服务的公钥对象。
export async function fetchService(directory, serviceId) {
  const { status, body } = await getJson(`${directory.origin}/services/${encodeURIComponent(serviceId)}`);
  if (status !== 200) return null;
  return body;
}
