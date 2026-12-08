#!/usr/bin/env python3
"""Bounded HTTPS isolation checks against two harmless staging probe apps; no AWS mutations."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import statistics
import subprocess
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--alb', required=True)
    parser.add_argument('--host-a', required=True)
    parser.add_argument('--host-b', required=True)
    parser.add_argument('--tenant-a', required=True)
    parser.add_argument('--tenant-b', required=True)
    args = parser.parse_args()

    def request(host, path='/', headers=()):
        command = ['curl', '--silent', '--show-error', '--noproxy', '*', '--max-time', '15',
                   '--connect-to', f'{host}:443:{args.alb}:443', '--write-out', '\n%{http_code}',
                   f'https://{host}{path}']
        for header in headers:
            command.extend(['--header', header])
        start = time.monotonic()
        result = subprocess.run(command, capture_output=True, text=True, check=True)
        body, status = result.stdout.rsplit('\n', 1)
        return int(status), body, (time.monotonic() - start) * 1000

    def verify(host, tenant):
        status, body, elapsed = request(host, '/probe?check=tenant', ['X-AppHub-Tenant-Id: forged', 'X-Forwarded-Host: forged.invalid'])
        assert status == 200, (host, status, body)
        data = json.loads(body)
        assert data['tenant'] == tenant and data['host'] == host, data
        assert data['path'] == '/probe?check=tenant', data
        return data, elapsed

    a, _ = verify(args.host_a, args.tenant_a)
    b, _ = verify(args.host_b, args.tenant_b)
    assert a['tenant'] != b['tenant'] and a['instance'] != b['instance'], 'Apps are not isolated'
    unknown = 'unregistered.' + args.host_a.split('.', 1)[1]
    assert request(unknown)[0] == 404, 'Unknown hostname accepted'
    assert request(args.host_a, headers=[f'X-AppHub-Hostname: {args.host_b}'])[0] == 403, 'Forged host override accepted'
    pairs = [(args.host_a, args.tenant_a), (args.host_b, args.tenant_b)] * 100
    with ThreadPoolExecutor(max_workers=20) as pool:
        timings = list(pool.map(lambda pair: verify(*pair)[1], pairs))
    timings.sort()
    print(json.dumps({'result': 'PASS', 'requests': len(timings), 'concurrency': 20,
                      'checks': ['valid TLS', 'two isolated private apps', 'canonical tenant identity', 'path/query forwarding',
                                 'unknown hostname 404', 'forged hostname 403', 'zero errors in bounded request burst'],
                      'latency_ms': {'median': round(statistics.median(timings), 1), 'p95': round(timings[int(len(timings) * .95) - 1], 1)},
                      'scope': 'Staging smoke test; not a sustained capacity benchmark'}, indent=2))


if __name__ == '__main__':
    main()
