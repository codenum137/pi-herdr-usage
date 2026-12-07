import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import TOML from '@iarna/toml';
import { readUsage } from '../lib/codex-cache.js';

const pkg = fileURLToPath(new URL('../', import.meta.url));
const manifest = TOML.parse(fs.readFileSync(join(pkg, 'herdr-plugin.toml'), 'utf8'));
const action = manifest.actions.find(({ id }) => id === 'refresh-codex');
const id = 'herdr-agent-usage';
const account = 'test-private-account';
const login = { auth_mode: 'chatgpt', tokens: { account_id: account } };
const write = (path, value) => fs.writeFileSync(path, JSON.stringify(value));
const dirs = path => fs.mkdirSync(path, { recursive: true });

function lab(t) {
  const tmp = fs.mkdtempSync(join(tmpdir(), 'phu-refresh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const HOME = join(tmp, 'home with $; spaces');
  const state = join(tmp, 'state', 'herdr', 'plugins');
  const config = join(tmp, 'config', 'herdr', 'plugins', 'config');
  const bin = join(tmp, 'bin');
  const HERDR_BIN_PATH = join(bin, 'herdr');
  const root = join(tmp, 'registered legacy; $(ignored)');
  const binary = join(root, 'target', 'release', id);
  const log = join(tmp, 'legacy.json');
  const listing = join(tmp, 'list.json');
  const auth = join(HOME, '.codex', 'auth.json');
  [dirname(auth), bin, dirname(binary), join(state, id), join(config, id)].forEach(dirs);
  fs.symlinkSync(process.execPath, join(bin, 'node'));
  write(auth, login);
  const response = { result: { type: 'plugin_list', plugins: [
    { plugin_id: id, enabled: true, version: '1.7.0', plugin_root: root },
  ] } };
  write(listing, response);
  fs.writeFileSync(HERDR_BIN_PATH, `#!/bin/sh
[ "$#" = 5 ] && [ "$*" = 'plugin list --plugin herdr-agent-usage --json' ] || exit 3
printf x >> "$TEST_LIST_CALLS"
if [ -n "$TEST_RACED_SNAPSHOT" ]; then /bin/mv "$TEST_RACED_SNAPSHOT" "$TEST_SNAPSHOT"; fi
/bin/cat "$TEST_LISTING"
`, { mode: 0o700 });
  fs.writeFileSync(binary, `#!/bin/sh
exec node -e 'const fs = require("node:fs"); const { env } = process;
  const keys = ["HERDR_PLUGIN_ID", "HERDR_PLUGIN_ROOT", "HERDR_PLUGIN_STATE_DIR", "HERDR_PLUGIN_CONFIG_DIR", "HERDR_BIN_PATH", "HERDR_SOCKET_PATH"];
  fs.writeFileSync(env.TEST_LOG, JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd(), env: keys.map(k => env[k]) }));
  console.log("private child stdout"); console.error("private child stderr");
  process.exit(Number(env.TEST_EXIT ?? 0));' -- "$@"
`, { mode: 0o700 });
  const env = {
    PATH: bin, HOME, XDG_STATE_HOME: join(tmp, 'state'), HERDR_BIN_PATH,
    HERDR_SOCKET_PATH: join(tmp, 'test.sock'), HERDR_PLUGIN_ROOT: pkg,
    HERDR_PLUGIN_ID: 'pi-herdr-usage', HERDR_PLUGIN_ACTION_ID: 'refresh-codex',
    HERDR_PLUGIN_STATE_DIR: join(state, 'pi-herdr-usage'), HERDR_PLUGIN_CONFIG_DIR: join(config, 'pi-herdr-usage'),
    TEST_LOG: log, TEST_LISTING: listing, TEST_LIST_CALLS: join(tmp, 'list-calls'),
  };
  const run = (override = {}) => {
    const [cmd, ...args] = action.command;
    return spawnSync(cmd, args, { cwd: pkg, env: { ...env, ...override }, encoding: 'utf8', timeout: 5000 });
  };
  const base = join(state, id, 'codex-app-server');
  const publish = async ({ expired = false, loginAccount = account } = {}) => {
    // Real file generations, not just timestamps stored in fixture content.
    const now = Math.floor(Date.now() / 1000);
    if (now === Math.floor(fs.statSync(auth).ctimeMs / 1000)) await sleep(1010 - Date.now() % 1000);
    const started = Math.floor(Date.now() / 1000);
    write(`${base}.refresh`, started);
    await sleep(4);
    write(`${base}.refresh-account`, loginAccount);
    await sleep(4);
    const fetched = Math.floor(Date.now() / 1000);
    write(`${base}.json`, { provider: 'codex', source: 'codex-app-server', account_id: loginAccount,
      fetched_at_unix: fetched, windows: [{ kind: 'weekly', remaining_percent: 67, resets_at: fetched + (expired ? -1 : 600) }] });
  };
  return { env, response, run, publish, auth, binary, root, log, calls: env.TEST_LIST_CALLS,
    state: join(state, id), config: join(config, id), listing, conf: join(dirname(auth), 'config.toml') };
}

const readForRefresh = env => readUsage(env, Date.now() + 1000, { verifyMissingProfile: true });
const verdict = (result, status) => {
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private|Error:| at file:/);
};

test('缺缓存仍需核验明确的默认 ChatGPT 文件登录；弹窗读取不打开凭据', t => {
  const x = lab(t);
  assert.equal(readForRefresh(x.env).kind, 'missing');
  write(x.auth, { ...login, auth_mode: 'apikey' });
  assert.equal(readUsage(x.env).kind, 'missing');
  assert.equal(readForRefresh(x.env).kind, 'unverified');
  fs.unlinkSync(x.auth);
  assert.equal(readForRefresh(x.env).kind, 'unverified');
  write(x.auth, login);
  fs.writeFileSync(x.conf, 'cli_auth_credentials_store = "keyring"');
  assert.equal(readForRefresh(x.env).kind, 'unsupported');
});

test('真实 manifest 入口只在缺失或过期时，按 argv 执行已登记旧插件的 Codex 定向刷新', async t => {
  const x = lab(t);
  await x.publish();
  assert.equal(readUsage(x.env).kind, 'verified');
  verdict(x.run(), 0);
  assert.equal(fs.existsSync(x.calls), false);
  assert.equal(fs.existsSync(x.log), false);
  await x.publish({ expired: true });
  assert.equal(readUsage(x.env).kind, 'stale');
  verdict(x.run(), 0);
  const expected = { args: ['refresh', '--provider', 'codex', '--json'], cwd: fs.realpathSync(x.root),
    env: [id, fs.realpathSync(x.root), x.state, x.config, x.env.HERDR_BIN_PATH, x.env.HERDR_SOCKET_PATH] };
  assert.deepEqual(JSON.parse(fs.readFileSync(x.log, 'utf8')), expected);
  fs.unlinkSync(x.log);
  fs.unlinkSync(join(x.state, 'codex-app-server.json'));
  verdict(x.run(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(x.log, 'utf8')), expected);
  assert.equal(fs.readFileSync(x.calls, 'utf8'), 'xx');
  const failed = x.run({ TEST_EXIT: '1' });
  verdict(failed, 1);
  assert.match(failed.stderr, /Codex 采集未完成/);
});

test('查登记期间已有采集器发布有效快照时，二次核验阻止重复启动', async t => {
  const x = lab(t);
  await x.publish();
  const snapshot = join(x.state, 'codex-app-server.json');
  const staged = join(x.state, 'staged.json');
  fs.renameSync(snapshot, staged);
  assert.equal(readForRefresh(x.env).kind, 'missing');
  verdict(x.run({ TEST_RACED_SNAPSHOT: staged, TEST_SNAPSHOT: snapshot }), 0);
  assert.equal(readUsage(x.env).kind, 'verified');
  assert.equal(fs.readFileSync(x.calls, 'utf8'), 'x');
  assert.equal(fs.existsSync(x.log), false);
});

test('动作拒绝无法证明的身份、非 Herdr 上下文和不匹配的状态目录', async t => {
  const x = lab(t);
  await x.publish({ loginAccount: 'previous-account' });
  for (const override of [{}, { HERDR_PLUGIN_ACTION_ID: 'other' }, { HERDR_BIN_PATH: 'herdr' },
    { HERDR_PLUGIN_STATE_DIR: 'relative/pi-herdr-usage' }, { HERDR_SOCKET_PATH: '' }]) verdict(x.run(override), 1);
  fs.unlinkSync(join(x.state, 'codex-app-server.json'));
  verdict(x.run({ HERDR_PLUGIN_STATE_DIR: join(x.root, 'pi-herdr-usage') }), 1);
  assert.equal(fs.existsSync(x.calls), false);
  assert.equal(fs.existsSync(x.log), false);
});

test('只接受唯一、启用、ID 与 1.7.0 版本匹配且固定可执行文件在安装根内的 registry 记录', async t => {
  const x = lab(t);
  await x.publish({ expired: true });
  const valid = x.response.result.plugins[0];
  for (const plugins of [[], [valid, valid], [{ ...valid, enabled: 'true' }], [{ ...valid, enabled: false }],
    [{ ...valid, plugin_id: 'herdr-agent-quota' }], [{ ...valid, version: '1.8.0' }],
    [{ ...valid, plugin_root: relative(pkg, x.root) }], [{ ...valid, plugin_root: x.state }]]) {
    write(x.listing, { result: { plugins } });
    verdict(x.run(), 1);
  }
  fs.writeFileSync(x.listing, 'not JSON: private text');
  verdict(x.run(), 1);
  write(x.listing, x.response);
  fs.chmodSync(x.binary, 0o600);
  verdict(x.run(), 1);
  const external = join(dirname(x.root), 'outside registry root');
  fs.renameSync(x.binary, external);
  fs.chmodSync(external, 0o700);
  fs.symlinkSync(external, x.binary);
  verdict(x.run(), 1);
  assert.equal(fs.existsSync(x.log), false);
});
