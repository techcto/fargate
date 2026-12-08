import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createRouter, hostname} from '../runtime/router/router.mjs';

const tenant = 'a'.repeat(32), service = `r-${tenant}`;
async function start(t, options = {}, handler = (req, res) => { let body = ''; req.on('data', c => body += c); req.on('end', () => res.end(JSON.stringify({url: req.url, headers: req.headers, body}))); }) {
  const backend = http.createServer(handler); backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
  const router = createRouter({namespace: 'cell.apphub.internal', port: backend.address().port,
    lookup: async host => host === 'cms.example.com' ? {service, tenant, port: backend.address().port} : null,
    lookupAddress: (_, opts, cb) => opts.all ? cb(null, [{address: '127.0.0.1', family: 4}]) : cb(null, '127.0.0.1', 4), ...options});
  router.listen(0, '127.0.0.1'); await once(router, 'listening');
  t.after(() => { router.closeAllConnections(); router.close(); backend.closeAllConnections(); backend.close(); });
  return (headers = {}, path = '/', method = 'GET', body) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port: router.address().port, path, method, headers: {host: 'cms.example.com', ...headers}}, res => {
      let value = ''; res.on('data', c => value += c); res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: value}));
    }); req.on('error', reject); req.end(body);
  });
}
test('only canonical DNS hostnames are accepted; URLs, IPs and ambiguous hosts are rejected', () => {
  assert.equal(hostname('CMS.Example.com:443'), 'cms.example.com');
  for (const h of ['127.0.0.1', '169.254.169.254', 'evil@example.com', 'https://cms.example.com', 'a..com', '-a.com', 'a_.com', 'cms.example.com:99999', 'cms.example.com\r\nx: y']) assert.equal(hostname(h), null, h);
});
test('streams requests to a registered tenant and removes caller-supplied routing identity', async t => {
  const request = await start(t);
  const r = await request({'x-apphub-tenant-id': 'attacker', 'x-forwarded-host': 'other.example.com', forwarded: 'host=other.example.com', 'x-forwarded-for': 'spoof, 203.0.113.8', 'x-forwarded-proto': 'https'}, '/sys/form/5?x=1', 'POST', 'payload');
  assert.equal(r.status, 200); const v = JSON.parse(r.body);
  assert.equal(v.body, 'payload'); assert.equal(v.url, '/sys/form/5?x=1');
  assert.equal(v.headers.host, 'cms.example.com'); assert.equal(v.headers['x-apphub-tenant-id'], tenant);
  assert.equal(v.headers['x-forwarded-host'], 'cms.example.com'); assert.equal(v.headers['x-forwarded-for'], '203.0.113.8');
  assert.equal(v.headers.forwarded, undefined);
});
test('unknown hosts and registry failures fail closed', async t => {
  const request = await start(t); assert.equal((await request({host: 'other.example.com'})).status, 404);
  const failed = await start(t, {lookup: async () => { throw new Error('database unavailable'); }});
  assert.equal((await failed()).status, 503);
});
test('CDN hostname override requires the cell secret and is never forwarded', async t => {
  const secret = 's'.repeat(48), request = await start(t, {originSecret: secret, allowCdnOverride: true});
  assert.equal((await request({'x-apphub-hostname': 'cms.example.com'})).status, 403);
  const r = await request({host: 'origin.example.com', 'x-apphub-hostname': 'cms.example.com', 'x-apphub-origin-secret': secret});
  assert.equal(r.status, 200); assert.equal(JSON.parse(r.body).headers['x-apphub-origin-secret'], undefined);
  const disabled = await start(t, {originSecret: secret});
  assert.equal((await disabled({'x-apphub-hostname': 'cms.example.com', 'x-apphub-origin-secret': secret})).status, 403);
});
test('a poisoned registration cannot select arbitrary private endpoints or ports', async t => {
  for (const bad of [{service: '169.254.169.254', tenant, port: 8080}, {service, tenant: '../other', port: 8080}]) {
    const request = await start(t, {lookup: async () => bad}); assert.equal((await request()).status, 503);
  }
});
test('body limits reject large declared and streamed uploads', async t => {
  const request = await start(t, {maxBodyBytes: 4});
  assert.equal((await request({'content-length': '5'}, '/', 'POST', '12345')).status, 413);
  assert.equal((await request({'transfer-encoding': 'chunked'}, '/', 'POST', '12345')).status, 413);
});
test('one saturated tenant cannot consume another tenant concurrency allowance', async t => {
  const request = await start(t, {maxTenantRequests: 1}, (_, res) => setTimeout(() => res.end('done'), 40));
  const first = request(); await new Promise(r => setTimeout(r, 10));
  assert.equal((await request()).status, 429); assert.equal((await first).status, 200); assert.equal((await request()).status, 200);
});

test('directory lookups are bounded before a host is known', async t => {
  let finish;
  const request = await start(t, {maxRequests: 1, lookup: () => new Promise(resolve => { finish = resolve; })});
  const pending = request(); await new Promise(r => setTimeout(r, 10));
  assert.equal((await request()).status, 429);
  finish(null); assert.equal((await pending).status, 404);
});
