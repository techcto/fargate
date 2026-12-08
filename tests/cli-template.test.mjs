import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

test('large installer fails before AWS unless a versioned template URL is supplied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apphub-cli-'));
  try {
    mkdirSync(join(dir, 'devops/cloudformation'), {recursive: true});
    writeFileSync(join(dir, 'devops/cloudformation/apphub.yaml'), JSON.stringify({Description: 'x'.repeat(52000)}));
    const result = spawnSync(process.execPath, [cli, 'validate'], {cwd: dir, env: {...process.env, APPHUB_TEMPLATE_URL: ''}, encoding: 'utf8'});
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exceeds the inline CloudFormation limit/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('published template plans include nested change sets and reject non-HTTPS URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apphub-cli-'));
  try {
    writeFileSync(join(dir, 'aws'), '#!/bin/sh\nprintf \'{"arguments":"%s"}\\n\' "$*"\n', {mode: 0o755});
    const env = {...process.env, PATH: `${dir}:${process.env.PATH}`, APPHUB_TEMPLATE_URL: 'https://example.s3.us-east-1.amazonaws.com/0.1.17/apphub.yaml'};
    const result = spawnSync(process.execPath, [cli, 'plan', 'CREATE', 'test', 'params.json'], {cwd: dir, env, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(result.stdout).arguments;
    assert.match(args, /--template-url https:/);
    assert.match(args, /--include-nested-stacks/);
    assert.doesNotMatch(args, /--template-body/);
    const rejected = spawnSync(process.execPath, [cli, 'validate'], {cwd: dir, env: {...env, APPHUB_TEMPLATE_URL: 'http://example.com/template'}, encoding: 'utf8'});
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /must be a private or published HTTPS S3 template URL/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
