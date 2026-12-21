'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test, beforeEach, afterEach } = require('node:test');
const { mockApi, tempHome, env } = require('./helpers');

const BIN = path.join(__dirname, '..', 'bin', 'homingpigeon.js');
let api;
let home;

function run(args, { input, extra } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...args], { env: env(home, api, extra) }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr })
    );
    child.stdin.end(input || '');
  });
}

const signIn = () => run(['verify', '+15551231234', '123456']);

beforeEach(async () => {
  api = await mockApi();
  home = tempHome();
});
afterEach(async () => {
  await api.close();
  home.cleanup();
});

test('verify saves the key with private permissions and never prints it', async () => {
  const first = await run(['verify', '+15551231234']);
  assert.match(first.stdout, /Code sent/);
  const second = await signIn();
  assert.equal(second.code, 0);
  assert.doesNotMatch(second.stdout, /hp_test/);
  const file = path.join(home.configDir, 'config.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).apiKey, 'hp_test');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('send works from arguments and from a pipe', async () => {
  await signIn();
  assert.equal((await run(['send', 'Backtest', 'finished.'])).code, 0);
  assert.equal((await run(['send'], { input: 'From a pipe\n' })).code, 0);
  assert.deepEqual(api.sends().map((c) => c.body.message), ['Backtest finished.', 'From a pipe']);
});

test('the env key wins, and send never includes a recipient', async () => {
  await run(['send', 'hi'], { extra: { HOMINGPIGEON_API_KEY: 'hp_test' } });
  assert.deepEqual(Object.keys(api.sends()[0].body).filter((k) => k !== 'idempotency_key'), ['message']);
});

test('errors exit non-zero and print the next step', async () => {
  const noKey = await run(['send', 'hi']);
  assert.equal(noKey.code, 1);
  assert.match(noKey.stderr, /No Homing Pigeon key/);
  assert.match(noKey.stderr, /verify/);
  const wrong = await run(['verify', '+15551231234', '000000']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /re-read/);
});

test('--json errors are machine readable', async () => {
  const result = await run(['send', 'hi', '--json']);
  assert.equal(JSON.parse(result.stderr).error.code, 'key_not_verified');
});

test('status and key report the saved account', async () => {
  await signIn();
  assert.match((await run(['status'])).stdout, /Messages left: 49/);
  assert.equal((await run(['key'])).stdout.trim(), 'hp_test');
});

test('upgrade prints the link to pay, and the plan page for subscribers', async () => {
  assert.equal((await run(['upgrade'])).code, 1, 'needs a key');
  await signIn();
  const free = await run(['upgrade']);
  assert.equal(free.code, 0);
  assert.match(free.stdout, /\$19 a month for 1,000 texts/);
  assert.match(free.stdout, /https:\/\/example\.test\/buy\/1\.abc/);
  assert.match((await run(['status'])).stdout, /homingpigeon upgrade/);
  assert.equal(JSON.parse((await run(['upgrade', '--json'])).stdout).upgrade_url, 'https://example.test/buy/1.abc');

  api.state.plan = 'paid';
  const paid = await run(['upgrade']);
  assert.match(paid.stdout, /paid plan/);
  assert.match(paid.stdout, /https:\/\/example\.test\/buy\/1\.abc/);
  assert.doesNotMatch((await run(['status'])).stdout, /upgrade/);
});

test('hook install refuses until the phone is verified', async () => {
  const result = await run(['hook', 'install', 'claude-code']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Verify your phone/);
  assert.equal(fs.existsSync(path.join(home.home, '.claude', 'settings.json')), false);
});

test('verify reports the agent running it and passes found_via, without changing the output', async () => {
  const result = await run(['verify', '+15551231234', '--found-via', 'web search: text alerts from code'], { extra: { CLAUDECODE: '1' } });
  assert.match(result.stdout, /Code sent/);
  const call = api.calls.find((c) => c.url === '/v1/verify');
  assert.equal(call.body.agent, 'claude-code');
  assert.equal(call.body.found_via, 'web search: text alerts from code');
});

test('schedule, watch, scheduled and cancel', async () => {
  await signIn();
  const s = await run(['schedule', 'Stand', 'up', '--cron', '0 8 * * *', '--timezone', 'America/New_York']);
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, /Scheduled sch_1\. Next: Mon, Jan 4/);
  const sent = api.calls.find((c) => c.url === '/v1/schedules' && c.method === 'POST');
  assert.equal(sent.body.message, 'Stand up');
  assert.equal(sent.body.timezone, 'America/New_York');
  const w = await run(['watch', 'https://a.example/f', 'Snow:', '{value}', '--path', 'p[*].x', '--contains', 'snow', '--every', '30', '--once']);
  assert.equal(w.code, 0, w.stderr);
  const wb = api.calls.find((c) => c.url === '/v1/watches' && c.method === 'POST').body;
  assert.deepEqual(wb, { url: 'https://a.example/f', message: 'Snow: {value}', path: 'p[*].x', contains: 'snow', once: true, every_minutes: 30 });
  assert.match(w.stdout, /Watching wch_1 every 30 minutes\. Current value: Sunny/);
  const below = await run(['watch', 'https://a.example/p', 'Cheap', '--path', 'price', '--below', '100']);
  assert.equal(api.calls.filter((c) => c.url === '/v1/watches' && c.method === 'POST')[1].body.below, 100);
  assert.equal(below.code, 0);
  const l = await run(['scheduled']);
  assert.match(l.stdout, /sch_1/);
  assert.match(l.stdout, /wch_1/);
  const c = await run(['cancel', 'sch_1']);
  assert.match(c.stdout, /Cancelled sch_1/);
  const missing = await run(['schedule', 'no time']);
  assert.equal(missing.code, 1);
});
