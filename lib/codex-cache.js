import { execFileSync } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import TOML from '@iarna/toml';

const MAX_SNAPSHOT = 512 * 1024;
const MAX_METADATA = 64 * 1024;
const TTL = 15 * 60_000;
const NS_PER_SECOND = 1_000_000_000n;
const legacyId = 'herdr-agent-usage';
const pluginId = 'pi-herdr-usage';
const absolute = path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0');
const stateHome = env => env.XDG_STATE_HOME === '' || env.XDG_STATE_HOME === undefined
  ? join(env.HOME, '.local', 'state') : env.XDG_STATE_HOME;
const legacyState = env => join(stateHome(env), 'herdr', 'plugins', legacyId);
export const needsRefresh = view => view.kind === 'missing' || view.kind === 'stale';
const invalid = { kind: 'unverified' };
const unsupported = { kind: 'unsupported' };
const absent = error => error.code === 'ENOENT';
const generation = stat => stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
const fingerprint = stat => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const same = (a, b) => a && b ? fingerprint(a) === fingerprint(b) : a === b;

function pathStat(path) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) { if (!absent(error)) throw error; }
}

// Read at most limit + 1 bytes even if a writer grows the file after fstat.
// Compare the opened generation to the path again after reading all inputs.
function localFile(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > limit) throw new Error('Unsupported file');
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (BigInt(used) !== stat.size || !same(stat, fstatSync(fd, { bigint: true }))) throw new Error('Unstable file');
    return { path, stat, text: bytes.toString('utf8', 0, used) };
  } finally { closeSync(fd); }
}

const unchanged = ({ path, stat }) => same(stat, pathStat(path));
const account = x => typeof x === 'string' && x.length <= 512 && x.trim() !== '';
const seconds = x => Number.isSafeInteger(x) && x > 0 && x <= 8.64e12;
const toNs = value => BigInt(value) * NS_PER_SECOND;

function readProfile(env, codex, attempt) {
  const directory = { path: codex, stat: pathStat(codex) };
  if (!directory.stat?.isDirectory()) return invalid;
  if (env.CODEX_HOME !== undefined && realpathSync(env.CODEX_HOME) !== realpathSync(codex)) return unsupported;
  const path = join(codex, 'config.toml');
  let config;
  try { config = localFile(path, MAX_METADATA); }
  catch (error) { if (!absent(error)) throw error; config = { path }; }
  if (!config.stat && pathStat(path)) return invalid; // Includes a dangling symlink.
  // Without a config file, the directory generation is the evidence that a
  // config was not removed after the attempt started.
  if (generation(config.stat ?? directory.stat) >= attempt) return invalid;
  if (config.stat) {
    const values = TOML.parse(config.text);
    if (['profile', 'profiles', 'include', 'extends'].some(key => Object.hasOwn(values, key)) ||
        (Object.hasOwn(values, 'cli_auth_credentials_store') && values.cli_auth_credentials_store !== 'file')) return unsupported;
  }
  const auth = localFile(join(codex, 'auth.json'), MAX_METADATA);
  if (generation(auth.stat) >= attempt) return invalid;
  // No token fields or raw credential data leave this scope.
  const login = JSON.parse(auth.text);
  const id = login?.tokens?.account_id;
  if (login?.auth_mode !== 'chatgpt' || !account(id)) return invalid;
  return { kind: 'verified', id, files: [directory, config, { path: auth.path, stat: auth.stat }] };
}

function project(snapshot, now) {
  const fetchedAt = snapshot.fetched_at_unix * 1000;
  if (!Array.isArray(snapshot.windows)) return unsupported;
  if (now >= fetchedAt + TTL) return { kind: 'stale' };
  const view = { kind: 'verified', fetchedAt };
  const weeks = snapshot.windows.filter(w => w?.kind === 'weekly');
  const week = weeks.length === 1 ? weeks[0] : undefined;
  const validWeek = Number.isFinite(week?.remaining_percent) && week.remaining_percent >= 0 &&
    week.remaining_percent <= 100 && seconds(week.resets_at);
  if (validWeek && week.resets_at * 1000 > now) {
    view.weekly = { remaining: week.remaining_percent, resetsAt: week.resets_at * 1000 };
  }
  const { available, next_expiry } = snapshot.banked_resets ?? {};
  const validCards = Number.isSafeInteger(available) && available >= 0 &&
    (next_expiry == null || (available > 0 && seconds(next_expiry)));
  if (validCards && (next_expiry == null || next_expiry * 1000 > now)) {
    view.cards = { count: available };
    if (next_expiry != null) view.cards.earliest = next_expiry * 1000;
  }
  if (view.weekly || view.cards) return view;
  return validWeek || validCards ? { kind: 'stale' } : unsupported;
}

// The legacy collector annotates account_id after RPC; it is not serving-account
// proof. Require the collector's prefetch marker pair, the current CLI login,
// and their ordering to independently agree before displaying any numbers.
export function readUsage(env = process.env, now = Date.now(), { verifyMissingProfile = false } = {}) {
  if (!absolute(env.HOME) || env.CODEX_AUTH_FILE !== undefined ||
      (env.CODEX_HOME !== undefined && !absolute(env.CODEX_HOME)) || !absolute(stateHome(env))) return unsupported;
  const base = join(legacyState(env), 'codex-app-server');
  const codex = join(env.HOME, '.codex');
  const sameCodexHome = () => env.CODEX_HOME === undefined || realpathSync(env.CODEX_HOME) === realpathSync(codex);
  try {
    let saved;
    try { saved = localFile(`${base}.json`, MAX_SNAPSHOT); }
    catch (error) {
      if (!absent(error)) throw error;
      if (verifyMissingProfile) {
        // Missing data is not proof of a usable identity. Only the explicit
        // refresh path opens credentials here, before delegating collection.
        const profile = readProfile(env, codex, toNs(Math.floor(now / 1000)));
        if (profile.kind !== 'verified') return profile;
        if (!profile.files.every(unchanged) || !sameCodexHome()) return invalid;
      }
      return { kind: 'missing' };
    }
    const snapshot = JSON.parse(saved.text);
    if (snapshot?.provider !== 'codex' || snapshot.source !== 'codex-app-server' ||
        (snapshot.session_quota_only !== undefined && snapshot.session_quota_only !== false)) return unsupported;
    const fetched = snapshot.fetched_at_unix;
    if (!account(snapshot.account_id) || !seconds(fetched) || !Number.isFinite(now) || fetched * 1000 > now) return invalid;

    const refresh = localFile(`${base}.refresh`, 32);
    const stamp = localFile(`${base}.refresh-account`, 1024);
    if (JSON.parse(stamp.text) !== snapshot.account_id || !/^\d+$/.test(refresh.text.trim())) return invalid;
    const started = Number(refresh.text.trim());
    if (!seconds(started) || started > fetched) return invalid;
    const attempt = toNs(started);
    const fetchedSecond = toNs(fetched);
    // Epoch seconds alone cannot distinguish a same-second new attempt from
    // the attempt that published this snapshot. Compare file generations too.
    if (refresh.stat.mtimeNs < attempt || stamp.stat.mtimeNs < refresh.stat.mtimeNs ||
        generation(stamp.stat) < generation(refresh.stat) || saved.stat.mtimeNs < fetchedSecond ||
        [refresh, stamp].some(file => generation(file.stat) >= fetchedSecond + NS_PER_SECOND ||
          generation(file.stat) >= saved.stat.mtimeNs)) return invalid;

    const profile = readProfile(env, codex, attempt);
    if (profile.kind !== 'verified') return profile;
    if (profile.id !== snapshot.account_id || ![...profile.files, refresh, stamp, saved].every(unchanged) || !sameCodexHome()) return invalid;
    return project(snapshot, now);
  } catch { return invalid; }
}

// Called only by Herdr's refresh-codex action. The packed reader is shared with
// Pi and the dashboard; neither reader calls this action or the legacy CLI.
export function refreshCodex(env = process.env) {
  const { HERDR_PLUGIN_STATE_DIR: state, HERDR_PLUGIN_CONFIG_DIR: config,
    HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: socket } = env;
  if (env.HERDR_PLUGIN_ID !== pluginId || env.HERDR_PLUGIN_ACTION_ID !== 'refresh-codex' ||
      ![env.HERDR_PLUGIN_ROOT, state, config, herdr, socket].every(absolute) ||
      basename(state) !== pluginId || basename(config) !== pluginId) {
    return '请从 Herdr 调用 pi-herdr-usage 的 refresh-codex 动作。';
  }
  const read = () => readUsage(env, Date.now(), { verifyMissingProfile: true });
  let view = read();
  if (view.kind === 'verified') return;
  if (!needsRefresh(view)) return usageMessage(view.kind);

  const legacyStateDir = join(dirname(state), legacyId);
  const legacyConfigDir = join(dirname(config), legacyId);
  let root, binary;
  try {
    if (legacyStateDir !== resolve(legacyState(env)) || legacyStateDir === legacyConfigDir ||
        ![legacyStateDir, legacyConfigDir].every(path => statSync(path).isDirectory())) throw new Error();
    const stdout = execFileSync(herdr, ['plugin', 'list', '--plugin', legacyId, '--json'], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: MAX_SNAPSHOT,
    });
    const response = JSON.parse(stdout);
    const plugins = response?.result?.plugins;
    const install = plugins?.[0];
    if (response?.error || !Array.isArray(plugins) || plugins.length !== 1 ||
        install?.plugin_id !== legacyId || install.enabled !== true || install.version !== '1.7.0' ||
        !absolute(install.plugin_root)) throw new Error();
    root = realpathSync(install.plugin_root);
    binary = join(root, 'target', 'release', legacyId);
    if (realpathSync(binary) !== binary || !statSync(binary).isFile()) throw new Error();
    accessSync(binary, constants.X_OK);
  } catch { return '无法使用旧采集器；请确认 Herdr Agent Usage 1.7.0 已安装并启用。'; }

  // Registry discovery takes time. Recheck before spawning; legacy still owns
  // its lock, debounce and provider timeout if another collector races this.
  view = read();
  if (view.kind === 'verified') return;
  if (!needsRefresh(view)) return usageMessage(view.kind);
  try {
    execFileSync(binary, ['refresh', '--provider', 'codex', '--json'], {
      cwd: root, stdio: 'ignore', env: { ...env, HERDR_PLUGIN_ID: legacyId, HERDR_PLUGIN_ROOT: root,
        HERDR_PLUGIN_STATE_DIR: legacyStateDir, HERDR_PLUGIN_CONFIG_DIR: legacyConfigDir },
    });
  } catch { return 'Codex 采集未完成；请检查旧采集器和 Codex CLI 登录。'; }
}

const messages = {
  missing: '暂无额度快照，可在旧 Herdr 插件中手动刷新。',
  stale: '额度快照已过期，等待 Herdr 采集。',
  unverified: '无法核验账号或快照，请检查 Codex CLI 登录。',
  unsupported: '不支持当前配置或快照格式。',
};
export const usageMessage = kind => messages[kind];
const local = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false });

export function usageLines(view = readUsage()) {
  const lines = ['Codex 额度 · Codex CLI 登录账号'];
  if (view.kind !== 'verified') lines.push(usageMessage(view.kind));
  else {
    if (view.weekly) lines.push(`周额度剩余 ${view.weekly.remaining}%　·　重置于 ${local(view.weekly.resetsAt)}`);
    if (view.cards) {
      const expiry = view.cards.earliest ? `　·　已知最近到期 ${local(view.cards.earliest)}` : '';
      lines.push(`可用重置卡 ${view.cards.count} 张${expiry}`);
    }
    lines.push(`采集时间 ${local(view.fetchedAt)}（本地时间）`);
  }
  return lines;
}
