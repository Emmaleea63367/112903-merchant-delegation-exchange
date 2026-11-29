// 本地 HTTP 服务的共用工具：回环监听、JSON 读写、带服务签名的请求客户端。
import { createServer } from 'node:http';
import { signRequest } from './crypto.mjs';

export function reply(response, status, data) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

export async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65536) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return { raw: '', body: {} };
  try {
    return { raw, body: JSON.parse(raw) };
  } catch {
    throw Object.assign(new Error('无法识别的 JSON'), { status: 400 });
  }
}

// 每个节点共用的路由表：method + 路径模式（:name 为参数段）。
export function createNode(handleError) {
  const routes = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    try {
      for (const [method, pattern, handler] of routes) {
        if (method !== request.method) continue;
        const names = [];
        const regex = new RegExp(
          `^${pattern.replace(/:[^/]+/g, part => {
            names.push(part.slice(1));
            return '([^/]+)';
          })}$`,
        );
        const match = url.pathname.match(regex);
        if (!match) continue;
        const params = Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1])]));
        await handler(request, response, { url, params });
        return;
      }
      reply(response, 404, { error: '没有此接口' });
    } catch (error) {
      handleError?.(error);
      reply(response, error.status ?? 500, { error: error.message ?? '内部错误' });
    }
  });
  return {
    routes,
    get(pattern, handler) {
      routes.push(['GET', pattern, handler]);
    },
    post(pattern, handler) {
      routes.push(['POST', pattern, handler]);
    },
    async listen(port = 0) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      return server;
    },
    server,
  };
}

// 带服务身份签名的 JSON 请求客户端。GET/HEAD 不发送请求体，按空串参与签名。
export async function signedJson(baseUrl, method, pathname, caller, body = {}) {
  const withBody = method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD';
  const raw = withBody ? JSON.stringify(body ?? {}) : '';
  const headers = {
    ...signRequest(caller.privateKey, caller.id, method, pathname, raw),
  };
  if (withBody) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: withBody ? raw : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

export async function getJson(url) {
  const response = await fetch(url);
  const body = await response.json();
  return { status: response.status, body };
}

export async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}
