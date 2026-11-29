// 能力令牌与服务间请求签名的基础密码工具。
// 全部使用 Node 内置 Ed25519，不引入第三方依赖。
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';

export function generateServiceKey() {
  return generateKeyPairSync('ed25519');
}

export function publicJwk(keyPair) {
  return createPublicKey(keyPair.privateKey).export({ format: 'jwk' });
}

export function keyFromJwk(jwk) {
  return createPublicKey({ key: jwk, format: 'jwk' });
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decode(token, segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

// 签发一张紧凑序列化的能力令牌：base64url(header).base64url(payload).signature
export function issueToken(privateKey, claims, kid) {
  const header = { alg: 'EdDSA', typ: 'cap-token', kid };
  const signingInput = `${encode(header)}.${encode(claims)}`;
  const signature = sign(null, Buffer.from(signingInput), privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

export function decodeToken(token) {
  const [head, body, signature] = token.split('.');
  if (!head || !body || !signature) throw new Error('凭据格式不正确');
  return {
    header: decode(token, head),
    payload: decode(token, body),
    signingInput: `${head}.${body}`,
    signature,
  };
}

// resolveKey(kid, payload) 由调用方提供，按签发方标识取回登记公钥。
export async function verifyToken(token, resolveKey) {
  const { header, payload, signingInput, signature } = decodeToken(token);
  if (header.alg !== 'EdDSA' || header.typ !== 'cap-token') {
    throw new Error('不支持的凭据类型');
  }
  const key = await resolveKey(header.kid, payload);
  if (!key) throw new Error('无法识别的签发方');
  const valid = verify(
    null,
    Buffer.from(signingInput),
    key,
    Buffer.from(signature, 'base64url'),
  );
  if (!valid) throw new Error('凭据签名无效');
  return { header, payload };
}

function isSubset(actions, allowed) {
  return actions.every(action => allowed.includes(action));
}

// 衰减校验：下游凭据只能在父凭据范围内收窄，路径只能追加，有效期不能延长。
// 任何字段被改大都会在这里被发现，不依赖签发方自觉。
export function assertAttenuation(parent, child, expectedAudience, now = Date.now()) {
  if (child.iss !== parent.aud) throw new Error('下游签发方不是父凭据指定的处理方');
  if (child.aud !== expectedAudience) throw new Error('凭据接收方与门店身份不一致');
  if (child.sub !== parent.sub) throw new Error('凭据中的顾客被替换');
  if (child.shop !== parent.shop) throw new Error('凭据中的门店被替换');
  if (child.ticket !== parent.ticket) throw new Error('凭据脱离了原转接请求');
  if (!isSubset(child.actions, parent.actions)) {
    throw new Error('下游事项超出转接票范围，禁止拼合许可');
  }
  const expectedPath = [...parent.path, child.iss];
  if (JSON.stringify(child.path) !== JSON.stringify(expectedPath)) {
    throw new Error('代理路径与转接票不一致');
  }
  if (child.iat < parent.iat) throw new Error('下游签发时间早于转接票');
  if (child.exp > parent.exp) throw new Error('下游有效期超过转接票');
  if (parent.exp <= now || child.exp <= now) throw new Error('凭据已过期');
}

// 服务间 HTTP 请求签名：对“服务身份、方法、路径、请求体摘要”签名。
export function signRequest(privateKey, serviceId, method, pathname, rawBody) {
  const bodyHash = createHash('sha256').update(rawBody ?? '').digest('base64url');
  const material = `${serviceId}\n${method.toUpperCase()}\n${pathname}\n${bodyHash}`;
  const signature = sign(null, Buffer.from(material), privateKey).toString('base64url');
  return {
    'x-service-id': serviceId,
    'x-body-hash': bodyHash,
    'x-sig': signature,
  };
}

export function verifyRequestHeaders(headers, method, pathname, rawBody, resolveKey) {
  const serviceId = headers['x-service-id'];
  const bodyHash = createHash('sha256').update(rawBody ?? '').digest('base64url');
  if (!serviceId || headers['x-body-hash'] !== bodyHash) {
    throw Object.assign(new Error('请求体摘要不一致'), { status: 401 });
  }
  const key = resolveKey(serviceId);
  if (!key) throw Object.assign(new Error('未登记的服务身份'), { status: 401 });
  const material = `${serviceId}\n${method.toUpperCase()}\n${pathname}\n${bodyHash}`;
  const valid = verify(
    null,
    Buffer.from(material),
    key,
    Buffer.from(headers['x-sig'] ?? '', 'base64url'),
  );
  if (!valid) throw Object.assign(new Error('请求签名无效'), { status: 401 });
  return serviceId;
}
