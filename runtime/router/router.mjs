import http from 'node:http';
import {isIP} from 'node:net';
import {timingSafeEqual} from 'node:crypto';

const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export function hostname(value) {
  if (typeof value !== 'string' || value.length > 260) return null;
  const match = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::([0-9]{1,5}))?$/i.exec(value);
  if (!match || (match[2] && (+match[2] < 1 || +match[2] > 65535))) return null;
  const name = match[1].toLowerCase();
  if (name.length > 253 || !name.includes('.') || isIP(name) || name.split('.').some(x => x.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(x))) return null;
  return name;
}

function sameSecret(a, b) {
  return typeof a === 'string' && typeof b === 'string' && b.length >= 32 && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function proxyHeaders(headers) {
  const connection = new Set(String(headers.connection ?? '').toLowerCase().split(',').map(x => x.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !hopHeaders.has(key) && !connection.has(key)
    && key !== 'forwarded' && !key.startsWith('x-forwarded-') && !key.startsWith('x-apphub-')));
}

/** No backend address is taken from a URL, query, cookie or request header. */
export function createRouter({lookup, namespace, originSecret, allowCdnOverride = false, lookupAddress, timeoutMs = 120000, maxBodyBytes = 32 * 1024 * 1024, maxTenantRequests = 50, maxRequests = 1000}) {
  if (!hostname(namespace)) throw new Error('A private service-discovery namespace is required.');
  const counts = new Map();
  let active = 0, resolving = 0;
  const agent = new http.Agent({keepAlive: true, timeout: 10000, maxSockets: maxRequests, maxTotalSockets: maxRequests, maxFreeSockets: 4});
  const server = http.createServer(async (req, res) => {
    const fail = (status, message) => { if (!res.headersSent) { res.writeHead(status, {'content-type': 'text/plain', 'cache-control': 'no-store'}); res.end(message); } else res.destroy(); };
    if (req.url === '/__apphub_health' && req.method === 'GET') { res.writeHead(200); res.end('ok'); return; }
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method)) { fail(405, 'Method not allowed'); return; }
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) { fail(400, 'Invalid request target'); return; }
    const hosts = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host');
    if (hosts.length !== 1) { fail(400, 'Invalid host'); return; }
    let name = hostname(req.headers.host);
    if (req.headers['x-apphub-hostname'] !== undefined) {
      // A CDN may use the cell's single TLS origin while supplying the verified viewer hostname.
      if (!allowCdnOverride || !sameSecret(req.headers['x-apphub-origin-secret'], originSecret)) { fail(403, 'Origin authorization required'); return; }
      name = hostname(req.headers['x-apphub-hostname']);
    }
    if (!name) { fail(400, 'Invalid host'); return; }
    const length = req.headers['content-length'];
    if (length && (!/^[0-9]+$/.test(length) || Number(length) > maxBodyBytes)) { fail(413, 'Request too large'); return; }
    let route;
    if (active + resolving >= maxRequests) { res.setHeader('retry-after', '1'); fail(429, 'Busy; retry shortly'); return; }
    resolving++;
    try { route = await lookup(name); } catch { fail(503, 'Routing temporarily unavailable'); return; } finally { resolving--; }
    if (req.destroyed || res.destroyed) return;
    if (!route) { fail(404, 'Hostname not registered'); return; }
    if (!/^r-[a-f0-9]{32}$/.test(route.service) || !Number.isInteger(route.port) || route.port < 1 || route.port > 65535 || !/^[a-f0-9]{32}$/.test(route.tenant)) { fail(503, 'Invalid routing registration'); return; }
    if (active >= maxRequests || (counts.get(route.tenant) ?? 0) >= maxTenantRequests) { res.setHeader('retry-after', '1'); fail(429, 'Busy; retry shortly'); return; }
    active++; counts.set(route.tenant, (counts.get(route.tenant) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true; active--;
      const left = counts.get(route.tenant) - 1;
      if (left) counts.set(route.tenant, left); else counts.delete(route.tenant);
    };
    const headers = proxyHeaders(req.headers);
    headers.host = name;
    headers['x-forwarded-host'] = name;
    // Only the ALB security group can reach this service; ALB sets this header itself.
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const peer = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim();
    headers['x-forwarded-for'] = isIP(peer) ? peer : req.socket.remoteAddress;
    headers['x-apphub-tenant-id'] = route.tenant;
    const upstream = http.request({hostname: `${route.service}.${namespace}`, port: route.port, path: req.url, method: req.method, headers, agent, ...(lookupAddress ? {lookup: lookupAddress} : {})}, response => {
      const clean = proxyHeaders(response.headers);
      res.writeHead(response.statusCode, clean);
      response.on('error', () => fail(502, 'Upstream response failed'));
      response.pipe(res);
    });
    res.once('close', () => { upstream.destroy(); release(); });
    upstream.setTimeout(timeoutMs, () => { fail(504, 'Upstream timed out'); upstream.destroy(); });
    upstream.on('error', () => { fail(502, 'Upstream unavailable'); release(); });
    req.once('aborted', () => { upstream.destroy(); release(); });
    let received = 0;
    req.on('data', chunk => { received += chunk.length; if (received > maxBodyBytes) { fail(413, 'Request too large'); upstream.destroy(); } });
    req.pipe(upstream);
  });
  server.headersTimeout = 20000;
  server.requestTimeout = timeoutMs;
  server.keepAliveTimeout = 5000;
  server.on('upgrade', (_, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n'));
  server.on('connect', (_, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
  server.on('close', () => agent.destroy());
  return server;
}
