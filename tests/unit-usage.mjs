import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readUsage, usageLines } from '../lib/codex-cache.js';
import { watchUsage } from '../lib/view.js';

const id = 'private-test-account';
const fixtureToken = 'private-test-token';
const login = { auth_mode: 'chatgpt', tokens: { account_id: id, access_token: fixtureToken } };
const put = (path, data) => fs.writeFileSync(path, JSON.stringify(data));
const tick = () => Math.floor(Date.now() / 1000);

async function lab(t, { config = 'cli_auth_credentials_store = "file"\n', xdg = true, collect = true, authData = login, prefetchId = id } = {}) {
  const home = fs.mkdtempSync(join(tmpdir(), 'quota-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, ...(xdg ? { XDG_STATE_HOME: join(home, 'state') } : {}) };
  const root = join(env.XDG_STATE_HOME ?? join(home, '.local', 'state'), 'herdr', 'plugins', 'herdr-agent-usage');
  const codex = join(home, '.codex');
  fs.mkdirSync(codex);
  fs.mkdirSync(root, { recursive: true });
  const auth = join(codex, 'auth.json'), conf = join(codex, 'config.toml');
  const base = join(root, 'codex-app-server');
  const saved = `${base}.json`, refresh = `${base}.refresh`, stamp = `${base}.refresh-account`;
  put(auth, authData);
  if (config !== null) fs.writeFileSync(conf, config);
  if (collect) await sleep(1010 - Date.now() % 1000); // Auth/config generations predate the attempt second.
  const started = tick();
  if (collect) {
    fs.writeFileSync(refresh, String(started));
    await sleep(3);
    put(stamp, prefetchId);
    await sleep(3);
  }
  const fetched = tick();
  const snapshot = {
    provider: 'codex', source: 'codex-app-server', account_id: id, fetched_at_unix: fetched,
    windows: [
      { kind: 'five_hour', remaining_percent: 5, resets_at: fetched + 20 },
      { kind: 'weekly', remaining_percent: 69.5, resets_at: fetched + 300 },
      { kind: 'monthly', remaining_percent: 8, resets_at: fetched + 800 },
    ],
    banked_resets: { available: 2, next_expiry: fetched + 600 },
    session_summaries: { ignored: fixtureToken },
  };
  const save = (s = snapshot) => put(saved, s);
  if (collect) save();
  return { env, root, codex, auth, conf, saved, refresh, stamp, started, fetched, snapshot, save,
    read: (at, override) => readUsage({ ...env, ...override }, at) };
}

const noData = (view, kind) => assert.deepEqual(view, { kind });
const tree = home => fs.readdirSync(home, { recursive: true }).sort().map(entry => {
  const path = join(home, entry);
  const s = fs.lstatSync(path, { bigint: true });
  return [entry, s.ino, s.mtimeNs, s.ctimeNs, s.isFile() ? fs.readFileSync(path, 'utf8') : null];
});

test('只传出规范额度字段；查看和轮询不发送请求或写入磁盘', async t => {
  const x = await lab(t);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('passive reader must not fetch'));
  const files = tree(x.env.HOME);
  const view = { kind: 'verified', fetchedAt: x.fetched * 1000,
    weekly: { remaining: 69.5, resetsAt: (x.fetched + 300) * 1000 },
    cards: { count: 2, earliest: (x.fetched + 600) * 1000 } };
  assert.deepEqual(x.read(), view);
  assert.deepEqual(x.read(undefined, { PI_CODING_AGENT_DIR: '/must-not-read' }), view);
  const output = usageLines(view).join('\n');
  assert.match(output, /Codex CLI 登录账号\n周额度剩余 69\.5%.*\n可用重置卡 2 张.*最近到期/);
  assert.doesNotMatch(output, /private-test|Pi 登录/);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let reads = 0;
  const shown = [];
  const stop = watchUsage(text => shown.push(text), () => {
    const at = x.fetched * 1000 + (reads++ === 0 ? 0 : 15 * 60_000);
    return x.read(at);
  });
  assert.deepEqual(shown, [output]);
  t.mock.timers.tick(1000);
  assert.match(shown[1], /已过期/);
  stop(); t.mock.timers.tick(2000);
  assert.equal(reads, 2);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(tree(x.env.HOME), files);
});

test('没有缓存时不打开登录凭据、不创建状态；默认 XDG 路径可以用于 Herdr', async t => {
  const x = await lab(t, { config: null, xdg: false, collect: false });
  fs.rmSync(x.root, { recursive: true });
  const open = t.mock.method(fs, 'openSync', fs.openSync);
  syncBuiltinESMExports();
  try { noData(x.read(), 'missing'); }
  finally { open.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(open.mock.calls.map(call => call.arguments[0]), [x.saved]);
  assert.ok(!fs.existsSync(x.root));
});

test('实际 Herdr 入口仅显示默认状态目录中的 CLI 缓存', async t => {
  const x = await lab(t, { config: null, xdg: false });
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('dashboard must not fetch'));
  const log = t.mock.method(console, 'log', () => {});
  const files = tree(x.env.HOME);
  const orig = process.env;
  process.env = { ...x.env, XDG_STATE_HOME: '', HERDR_PLUGIN_STATE_DIR: join(x.env.HOME, 'not-the-collector') };
  try { await import('../lib/dashboard.js'); }
  finally { process.env = orig; log.mock.restore(); }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(tree(x.env.HOME), files);
  assert.deepEqual(log.mock.calls.map(call => call.arguments[0]), [usageLines(x.read()).join('\n')]);
});

test('真实零不是缺失；仅识别有效周窗口和已知卡数，分别处理截止时间', async t => {
  const x = await lab(t);
  const inspect = (snapshot, at = x.fetched * 1000) => { x.save(snapshot); return x.read(at); };
  const fetched = x.fetched * 1000;
  const r = x.snapshot;
  noData(x.read(fetched - 1), 'unverified');
  assert.ok(x.read(fetched + 299_999).weekly);
  assert.equal(x.read(fetched + 300_000).weekly, undefined);
  assert.equal(x.read(fetched + 300_000).cards.count, 2);
  noData(x.read(fetched + 600_000), 'stale');
  const { banked_resets, ...noCards } = r;
  const omitted = inspect(noCards);
  assert.equal(omitted.cards, undefined);
  assert.doesNotMatch(usageLines(omitted).join('\n'), /重置卡|undefined/);
  const weekly = { ...r.windows[1], resets_at: x.fetched + 3600, remaining_percent: 0 };
  const lateWeek = { ...r, windows: [weekly] };
  const zero = inspect({ ...lateWeek, banked_resets: { available: 0, next_expiry: null } });
  assert.equal(zero.weekly.remaining, 0);
  assert.deepEqual(zero.cards, { count: 0 });
  assert.match(usageLines(zero).join('\n'), /周额度剩余 0%.*\n可用重置卡 0 张/);
  assert.deepEqual(inspect({ ...r, banked_resets: { available: 3 } }).cards, { count: 3 });
  const badWeek = inspect({ ...r, windows: [{ ...weekly, remaining_percent: '5' }] });
  assert.equal(badWeek.weekly, undefined);
  assert.deepEqual(badWeek.cards, { count: 2, earliest: (x.fetched + 600) * 1000 });
  for (const bad of [{ available: -1 }, { available: '0' }, { available: 2, next_expiry: '2026-01-01' }, { available: 0, next_expiry: x.fetched + 30 }]) {
    assert.equal(inspect({ ...r, banked_resets: bad }).cards, undefined);
  }
  for (const windows of [[r.windows[0]], [{ ...weekly, resets_at: null }], [weekly, weekly], [{ ...weekly, remaining_percent: 101 }]]) {
    noData(inspect({ ...noCards, windows }), 'unsupported');
  }
  assert.equal(inspect(lateWeek, fetched + 600_000).cards, undefined);
  assert.equal(x.read(fetched + 899_999).weekly.remaining, 0);
  noData(x.read(fetched + 900_000), 'stale');
});

test('认证来源保守：同一默认目录别名可以读，拒绝自定义目录和认证文件', async t => {
  const x = await lab(t, { config: '[example]\ncli_auth_credentials_store = "keyring" # 非顶层字段\n' });
  assert.equal(x.read().kind, 'verified');
  const alias = join(x.env.HOME, 'alias');
  fs.symlinkSync(x.codex, alias);
  assert.equal(x.read(undefined, { CODEX_HOME: alias }).kind, 'verified');
  for (const override of [
    { CODEX_HOME: x.env.HOME }, { CODEX_HOME: '.codex' }, { CODEX_HOME: null },
    { CODEX_AUTH_FILE: x.auth }, { CODEX_AUTH_FILE: '' }, { XDG_STATE_HOME: 1 }, { XDG_STATE_HOME: 'relative' },
  ]) noData(x.read(undefined, override), 'unsupported');
});

test('TOML 解析识别真正的顶层选择，不接受额外登录存储或配置覆盖', async t => {
  const configs = [
    '"cli_auth_credentials_store" = "keyring" # hidden',
    'cli_auth_credentials_store = "auto"', 'cli_auth_credentials_store = "ephemeral"',
    'cli_auth_credentials_store = true', 'cli_auth_credentials_store = "unknown"',
    'profile = "work"', '[profiles.work]\ncli_auth_credentials_store = "file"', 'profiles.work.enabled = true',
    'include = ["custom.toml"]',
  ];
  // Place every config on disk before a shared subsequent clock boundary.
  const fixtures = await Promise.all([...configs, 'cli_auth_credentials_store = ['].map(config => lab(t, { config })));
  for (const x of fixtures.slice(0, -1)) noData(x.read(), 'unsupported');
  noData(fixtures.at(-1).read(), 'unverified');
});

test('拒绝无标记、错误来源、账号三者不一致和新的尝试复用旧数据（包括同秒）', async t => {
  const fixtures = await Promise.all([
    ...Array.from({ length: 6 }, () => lab(t)),
    ...[null, '', 'a-different-account', { id }].map(prefetchId => lab(t, { prefetchId })),
  ]);
  const [x, missingAttempt, missingStamp, newAttempt, newStamp, rewoundStamp, ...badStamps] = fixtures;
  for (const fixture of badStamps) noData(fixture.read(), 'unverified');
  for (const extra of [{ source: 'codex-statusline' }, { provider: 'pi' }, { session_quota_only: true }]) {
    x.save({ ...x.snapshot, ...extra }); noData(x.read(), 'unsupported');
  }
  for (const account_id of ['other', null, '', ' ']) {
    x.save({ ...x.snapshot, account_id }); noData(x.read(), 'unverified');
  }
  x.save();
  fs.rmSync(missingAttempt.refresh); noData(missingAttempt.read(), 'unverified');
  fs.rmSync(missingStamp.stamp); noData(missingStamp.read(), 'unverified');
  await sleep(3);
  put(newStamp.stamp, id); noData(newStamp.read(), 'unverified');
  const { atime, mtime } = fs.statSync(rewoundStamp.stamp);
  fs.utimesSync(rewoundStamp.stamp, atime, mtime); // Even a preserved mtime has a newer ctime.
  noData(rewoundStamp.read(), 'unverified');
  fs.writeFileSync(newAttempt.refresh, String(newAttempt.started));
  put(newAttempt.stamp, id);
  noData(newAttempt.read(), 'unverified');
  for (const marker of ['1.2', 'NaN', '0', String(x.fetched + 1)]) {
    fs.writeFileSync(x.refresh, marker); noData(x.read(), 'unverified');
  }
});

test('拒绝身份或配置写入晚于尝试开始，包括同秒改动与配置文件删除', async t => {
  const [x, configChanged, removedConfig, sameSecond] = await Promise.all(Array.from({ length: 4 }, () => lab(t)));
  put(x.auth, login); // Even a later generation with the same account is not proof.
  noData(x.read(), 'unverified');
  fs.writeFileSync(configChanged.conf, 'cli_auth_credentials_store = "file" # changed');
  noData(configChanged.read(), 'unverified');
  fs.rmSync(removedConfig.conf); noData(removedConfig.read(), 'unverified');
  put(sameSecond.auth, login);
  const attempted = fs.statSync(sameSecond.auth, { bigint: true }).mtimeNs / 1_000_000_000n;
  await sleep(3);
  fs.writeFileSync(sameSecond.refresh, String(attempted));
  await sleep(3); put(sameSecond.stamp, id);
  await sleep(3); sameSecond.save({ ...sameSecond.snapshot, fetched_at_unix: tick() });
  noData(sameSecond.read(), 'unverified');
});

test('只接受预先存在的明确 ChatGPT 文件登录和非空账号 ID', async t => {
  const cases = [{ ...login, auth_mode: 'apikey' }, { ...login, auth_mode: null },
    { ...login, tokens: { account_id: '' } }, { ...login, tokens: { account_id: 'other-account' } },
    { ...login, tokens: { access_token: fixtureToken } }];
  const fixtures = await Promise.all(cases.map(authData => lab(t, { authData })));
  for (const x of fixtures) noData(x.read(), 'unverified');
});

test('打开文件有字节上限，拒绝过大或非普通文件以及解析错误', async t => {
  const [x, auth, conf, stamp] = await Promise.all(Array.from({ length: 4 }, () => lab(t)));
  fs.writeFileSync(auth.auth, ' '.repeat(65_537)); noData(auth.read(), 'unverified');
  fs.writeFileSync(conf.conf, ' '.repeat(65_537)); noData(conf.read(), 'unverified');
  fs.writeFileSync(stamp.stamp, ' '.repeat(1025)); noData(stamp.read(), 'unverified');
  fs.writeFileSync(x.saved, ' '.repeat(524_289)); noData(x.read(), 'unverified');
  fs.writeFileSync(x.saved, '{'); noData(x.read(), 'unverified');
  fs.rmSync(x.saved); fs.mkdirSync(x.saved); noData(x.read(), 'unverified');
  fs.rmdirSync(x.saved); fs.symlinkSync(x.auth, x.saved); noData(x.read(), 'unverified');
});

test('收集完输入时重新核验代际，拒绝读取过程中换文件或改标记，即使内容相同', async t => {
  const labs = await Promise.all(Array.from({ length: 4 }, () => lab(t)));
  for (const [i, key] of ['auth', 'conf', 'saved', 'stamp'].entries()) {
    const x = labs[i], path = x[key];
    const text = fs.readFileSync(path, 'utf8');
    const readSync = fs.readSync;
    let changed = false;
    const read = t.mock.method(fs, 'readSync', (...args) => {
      const n = readSync(...args);
      if (!changed && args[1].toString().includes('"auth_mode"')) {
        changed = true;
        fs.writeFileSync(path + '.new', text);
        fs.renameSync(path + '.new', path);
      }
      return n;
    });
    syncBuiltinESMExports();
    try { noData(x.read(), 'unverified'); assert.ok(changed); }
    finally { read.mock.restore(); syncBuiltinESMExports(); }
  }
});
