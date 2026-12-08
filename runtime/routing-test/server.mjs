// No credentials, customer data, or AWS API access: staging isolation probe only.
import http from 'node:http';
import {hostname} from 'node:os';
http.createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json');
  response.setHeader('Cache-Control', 'no-store');
  response.end(JSON.stringify({instance: hostname(), host: request.headers.host,
    tenant: request.headers['x-apphub-tenant-id'], path: request.url}));
}).listen(8080, '0.0.0.0');
