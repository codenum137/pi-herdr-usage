import test from 'node:test';
import assert from 'node:assert/strict';
import * as module from 'node:module';

// Stub the reader and host theme; exercise the real command, watcher and card.
const state = globalThis[Symbol.for('pi-herdr-usage.test-view')] = {};
const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');
// Fixtures use ASCII, box drawing and CJK. Pi owns ANSI-aware wrapping in production.
const cells = text => [...plain(text)].reduce((width, char) => width + (char >= '\u3000' ? 2 : 1), 0);
const mocks = {
  '@earendil-works/pi-tui': `
    const plain = ${plain};
    const cells = ${cells};
    export { cells as visibleWidth };
    export function wrapTextWithAnsi(text, width) {
      if (cells(text) <= width) return [text];
      const lines = [''];
      for (const char of plain(text)) {
        if (cells(lines.at(-1) + char) > width) lines.push('');
        lines[lines.length - 1] += char;
      }
      return lines;
    }`,
  '@earendil-works/pi-coding-agent': 'throw new Error("must not import Pi auth host");',
  'node:child_process': `
    export { execFileSync } from 'child_process';
    export const execFile = (...args) => globalThis[Symbol.for('pi-herdr-usage.test-view')].exec(...args);`,
  '../lib/codex-cache.js': `
    export { needsRefresh, usageLines, usageMessage } from ${JSON.stringify(new URL('../lib/codex-cache.js', import.meta.url).href)};
    export const readUsage = (...args) => globalThis[Symbol.for('pi-herdr-usage.test-view')].read(...args);`,
  '../lib/view.js': `
    import { watchUsage as watch } from ${JSON.stringify(new URL('../lib/view.js', import.meta.url).href)};
    const state = globalThis[Symbol.for('pi-herdr-usage.test-view')];
    export const readUsage = () => { throw new Error('must not use the retained reader'); };
    export const usageLines = () => { throw new Error('must not use the retained formatter'); };
    export function watchUsage(...args) {
      if (!state.legacyWatcher) return watch(...args);
      if (args.length !== 2 || !args[1]) throw new Error('legacy watchUsage expects (show, read)');
      let previous;
      function update() {
        const text = JSON.stringify(args[1]()) + '\\n在 Pi 中刷新：/codex-usage';
        if (previous !== text) { previous = text; args[0](text); }
      }
      update();
      const timer = setInterval(update, 1000);
      return () => clearInterval(timer);
    }`,
};
function resolve(specifier, context, next) {
  if (!Object.hasOwn(mocks, specifier)) return next(specifier, context);
  return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true };
}
const hooks = module.registerHooks?.({ resolve });
// registerHooks was added during Node 22; keep tests runnable on early 22.x.
if (!hooks) module.register(`data:text/javascript,${encodeURIComponent(`const mocks = ${JSON.stringify(mocks)}; export ${resolve}`)}`);
const { default: codexUsage } = await import('../extensions/codex-usage.js');
const { renderCard } = await import('../lib/card.js');
hooks?.deregister();

const at = (year, month, day, hour, minute) => new Date(year, month - 1, day, hour, minute, 53).getTime();
const now = new Date(at(2026, 12, 4, 17, 58));
const verified = remaining => ({
  kind: 'verified', fetchedAt: at(2026, 12, 4, 17, 57),
  weekly: { remaining, resetsAt: at(2026, 12, 10, 15, 27) },
  cards: { count: 2, earliest: at(2026, 12, 13, 6, 33) },
});
const colors = { muted: 37, dim: 90, accent: 34, success: 32, error: 31 };
const theme = {
  fg: (color, text) => `\x1b[${colors[color]}m${text}\x1b[39m`,
  bold: text => `\x1b[1m${text}\x1b[22m`,
};
const lines = (model, width = 90) => renderCard(model, theme, width, now).map(plain);
function lab(t, mode = 'tui') {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const handlers = {}, widgets = [], notices = [], overlays = [], requests = [], options = [];
  let view = { kind: 'missing' }, reads = 0, component;
  state.read = (_env, _now, opts) => { reads++; options.push(opts); return view; };
  state.exec = (...args) => requests.push(args);
  const ctx = {
    mode, hasUI: true,
    ui: {
      setWidget(...args) { widgets.push(args); component = args[1]?.({}, theme); },
      notify: (...args) => notices.push(args), custom: (...args) => overlays.push(args),
    },
    get modelRegistry() { assert.fail('must not use Pi auth'); },
  };
  codexUsage({
    registerCommand(name, command) { assert.equal(name, 'codex-usage'); handlers.command = command.handler; },
    on(name, handler) { handlers[name] = handler; },
  });
  const emit = (name, event = {}) => handlers[name]?.(event, ctx);
  t.after(() => emit('session_shutdown'));
  return {
    invoke: (args = '') => handlers.command(args, ctx), emit, widgets, notices, overlays, requests, options,
    reply(index = -1, error = null, status = 'running') {
      requests.at(index)[3](error, JSON.stringify({ result: { type: 'plugin_action_invoked',
        log: { plugin_id: 'pi-herdr-usage', action_id: 'refresh-codex', status } } }));
    },
    set view(value) { view = value; }, get reads() { return reads; },
    get component() { return component; },
    get text() { return component?.render(90).map(plain).join('\n'); },
  };
}

test('C 卡片按可用列宽并列、堆叠或去边框，宽屏最多占 70 格', () => {
  const view = verified(62);
  const wide = lines(view);
  assert.equal(wide.length, 5);
  assert.ok(wide.every(line => cells(line) === 70));
  assert.match(wide[0], /^╭─ Codex 额度 .*12\/04 17:57 更新 ╮$/);
  assert.match(wide[1], /^│ 周额度 +│ 重置卡 +│$/);
  assert.match(wide[2], /^│ 62% 剩余 +│ 2 张 可用 +│$/);
  assert.match(wide[3], /^│ 重置 12\/10 15:27 +│ 最早到期 12\/13 06:33 +│$/);
  assert.match(wide[4], /^╰─+╯$/);
  assert.equal(lines(view, 59).length, 5);
  const stacked = lines(view, 50);
  assert.equal(stacked.length, 6);
  assert.ok(stacked.every(line => cells(line) === 50));
  assert.match(stacked[1], /^│ 周额度  62% 剩余 +│$/);
  assert.match(stacked[2], /^│ 周额度重置 12\/10 15:27 +│$/);
  assert.match(stacked[3], /^│ 重置卡  2 张 可用 +│$/);
  assert.match(stacked[4], /^│ 最早到期 12\/13 06:33 +│$/);
  const narrow = lines(view, 9);
  assert.doesNotMatch(narrow.join(''), /[╭╮╰╯│]/);
  assert.match(narrow.join(''), /最早到期.*12\/13 06:33/);
});

test('只展示已核验的区块；零不是缺失，未知到期时间不占一行', () => {
  const { fetchedAt, weekly } = verified(0);
  const onlyWeek = lines({ kind: 'verified', fetchedAt, weekly });
  assert.match(onlyWeek[1], /^│ 周额度  0% 剩余 +│$/);
  assert.match(onlyWeek[2], /^│ 周额度重置 12\/10 15:27 +│$/);
  assert.doesNotMatch(onlyWeek.join('\n'), /重置卡/);
  const onlyCards = lines({ kind: 'verified', fetchedAt, cards: { count: 0 } });
  assert.equal(onlyCards.length, 3);
  assert.match(onlyCards[1], /^│ 重置卡  0 张 可用 +│$/);
  assert.doesNotMatch(onlyCards.join('\n'), /周额度|到期|undefined|NaN/);
  const noExpiry = lines({ kind: 'verified', fetchedAt, weekly, cards: { count: 2 } });
  assert.match(noExpiry[2], /0% 剩余 +│ 2 张 可用/);
  assert.match(noExpiry[3], /重置 12\/10 15:27 +│ +│$/);
});

test('本地时间到分钟；跨年更新和到期日期保留年份', () => {
  const view = verified(62);
  view.fetchedAt = at(2025, 12, 31, 23, 59);
  view.cards.earliest = at(2027, 1, 2, 0, 5);
  const wide = lines(view).join('\n');
  assert.match(wide, /2025\/12\/31 23:59 更新/);
  assert.match(wide, /重置 12\/10 15:27 /);
  assert.match(wide, /最早到期 2027\/01\/02 00:05 /);
  assert.doesNotMatch(wide, /:\d{2}:/);
  const stacked = lines(view, 35);
  assert.match(stacked[1], /^│ 2025\/12\/31 23:59 更新 +│$/);
  assert.match(stacked.at(-2), /最早到期 2027\/01\/02 00:05/);
});

test('卡片使用宿主主题，并以文字和实线边框区分内容', () => {
  const colored = renderCard(verified(62), theme, 80, now);
  assert.match(colored[0], /^\x1b\[90m╭─\x1b\[39m \x1b\[34m\x1b\[1mCodex 额度/);
  assert.match(colored[2], /\x1b\[32m\x1b\[1m62%\x1b\[22m\x1b\[39m 剩余/);
  assert.match(colored[2], /\x1b\[34m\x1b\[1m2 张\x1b\[22m\x1b\[39m 可用/);
});

test('状态行保留实际原因、不显示旧值；所有状态都适合分配到的列宽', () => {
  const statuses = ['暂无额度快照', '快照已过期', '无法核验账号或快照', '不支持当前配置或快照格式']
    .map(text => [{ kind: 'error', text }, text]);
  for (const [view, message] of statuses) {
    const output = lines(view);
    assert.equal(output.length, 3);
    assert.ok(output[1].includes(message));
    assert.doesNotMatch(output.join('\n'), /%| 张|更新|undefined|NaN/);
  }
  const view = verified(62);
  for (const model of [view, ...statuses.map(([view]) => view)]) {
    for (let width = 0; width <= 90; width++) {
      assert.ok(lines(model, width).every(line => cells(line) <= width), `${model.kind} at ${width}`);
    }
  }
});

test('冷启动不读取；命令立即展示原生卡片，仅随本地快照原位更新', t => {
  const x = lab(t);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('command must not fetch'));
  x.emit('session_start');
  t.mock.timers.tick(3000);
  assert.equal(x.reads, 0);
  assert.equal(x.widgets.length, 0);
  x.view = verified(69);
  x.invoke();
  assert.equal(x.overlays.length, 0, 'must not open a focus-capturing overlay');
  assert.deepEqual(x.widgets[0]?.[2], { placement: 'aboveEditor' });
  assert.equal(x.component.handleInput, undefined, 'widget does not capture input');
  assert.match(x.text, /^╭─ Codex 额度 .*\n│ 周额度 +│ 重置卡/);
  assert.match(x.text, /69% 剩余 +│ 2 张 可用/);
  assert.match(x.component.render(45).map(plain).join('\n'), /周额度  69% 剩余.*\n.*周额度重置/);
  x.view = verified(58);
  t.mock.timers.tick(1000);
  assert.match(x.text, /58% 剩余/);
  assert.doesNotMatch(x.text, /正在刷新|加载|69%/);
  assert.equal(new Set(x.widgets.map(([key]) => key)).size, 1);
  assert.equal(x.reads, 2);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(x.requests.length, 0);
});

test('过期命令只派发一次，采集写标记时保持空白，核验通过才展示卡片', t => {
  const x = lab(t);
  x.view = { kind: 'stale' };
  x.invoke();
  assert.equal(x.text, undefined, '不得展示过期提示或旧数据');
  assert.deepEqual(x.notices, []);
  assert.equal(x.widgets.length, 0);
  assert.equal(x.requests.length, 1);
  assert.deepEqual(x.requests[0][1], ['plugin', 'action', 'invoke', 'refresh-codex', '--plugin', 'pi-herdr-usage']);
  assert.deepEqual(x.options, [{ verifyMissingProfile: true }]);
  x.reply();
  x.view = { kind: 'unverified' };
  t.mock.timers.tick(1000);
  assert.equal(x.text, undefined);
  assert.deepEqual(x.notices, []);
  x.view = verified(62);
  t.mock.timers.tick(1000);
  assert.match(x.text, /62% 剩余 +│ 2 张 可用/);
  t.mock.timers.tick(15_000);
  assert.equal(x.requests.length, 1);
  assert.deepEqual(x.notices, []);
});

test('保留旧版双参数监听器也读取新缓存，过期或失效后撤下旧数字', t => {
  const x = lab(t);
  state.legacyWatcher = true;
  t.after(() => { state.legacyWatcher = false; });
  x.invoke();
  assert.equal(x.requests.length, 1);
  assert.equal(x.text, undefined);
  x.reply();
  x.view = verified(69);
  t.mock.timers.tick(1000);
  assert.match(x.text, /69% 剩余/);
  for (const kind of ['stale', 'unverified']) {
    x.view = { kind };
    t.mock.timers.tick(1000);
    assert.equal(x.text, undefined);
  }
  x.view = verified(71);
  t.mock.timers.tick(1000);
  assert.match(x.text, /71% 剩余/);
  assert.equal(x.requests.length, 1);
  assert.deepEqual(x.notices, []);
});

test('普通输入清空组件并停止轮询，后到的快照无法恢复组件', t => {
  const x = lab(t);
  x.invoke();
  assert.equal(x.text, undefined);
  assert.equal(x.requests.length, 1);
  assert.equal(x.emit('input', { text: '下一条消息', source: 'interactive' }), undefined);
  assert.equal(x.requests[0][2].signal.aborted, true);
  x.reply(0, new Error('late private failure'));
  const reads = x.reads, writes = x.widgets.length;
  x.view = verified(75);
  t.mock.timers.tick(15_000);
  assert.equal(x.text, undefined);
  assert.equal(x.reads, reads);
  assert.equal(x.widgets.length, writes);
  assert.deepEqual(x.notices, []);
});

test('重开只保留一个轮询，会话退出后不再呈现结果', t => {
  const x = lab(t);
  x.invoke();
  x.invoke();
  assert.equal(x.requests.length, 2);
  assert.equal(x.requests[0][2].signal.aborted, true);
  const reads = x.reads, writes = x.widgets.length;
  t.mock.timers.tick(1000);
  assert.equal(x.reads, reads + 1);
  assert.equal(x.widgets.length, writes);
  x.emit('session_shutdown', { reason: 'reload' });
  assert.equal(x.requests[1][2].signal.aborted, true);
  x.reply(1, new Error('late failure'));
  const cleared = x.widgets.length;
  assert.equal(x.text, undefined);
  x.view = verified(75);
  t.mock.timers.tick(15_000);
  assert.equal(x.reads, reads + 1);
  assert.equal(x.widgets.length, cleared);
  assert.deepEqual(x.notices, []);
});

test('已显示的卡片随普通输入关闭，不恢复', t => {
  const x = lab(t);
  x.view = verified(70);
  x.invoke();
  assert.match(x.text, /70% 剩余/);
  x.emit('input');
  assert.equal(x.text, undefined);
  x.view = verified(71);
  t.mock.timers.tick(1000);
  assert.equal(x.text, undefined);
  assert.equal(x.requests.length, 0);
});

test('启动失败只通知一次且屏蔽 Herdr 输出，晚到快照不出现', t => {
  const x = lab(t);
  x.invoke();
  x.reply(0, new Error('private child diagnostics'));
  assert.match(x.notices[0][0], /未能请求 Herdr 采集.*pi-herdr-usage/);
  assert.doesNotMatch(x.notices[0][0], /private/);
  assert.equal(x.notices[0][1], 'warning');
  x.view = verified(72);
  t.mock.timers.tick(15_000);
  assert.equal(x.text, undefined);
  assert.equal(x.notices.length, 1);
  assert.equal(x.reads, 1);

  x.view = { kind: 'missing' };
  x.invoke();
  x.reply(1, null, 'failed');
  assert.equal(x.notices.length, 2);
  assert.equal(x.notices[1][0], x.notices[0][0]);
  state.exec = () => { throw new Error('private synchronous exception'); };
  x.invoke();
  assert.equal(x.notices.length, 3);
  assert.equal(x.notices[2][0], x.notices[0][0]);
});

test('采集未产生可核验数据时等待有上限，之后不会派发或恢复卡片', t => {
  const x = lab(t);
  x.invoke();
  x.reply();
  x.view = { kind: 'unverified' };
  t.mock.timers.tick(13_999);
  assert.equal(x.text, undefined);
  assert.deepEqual(x.notices, []);
  t.mock.timers.tick(1);
  assert.match(x.notices[0][0], /未及时取得可核验额度.*Codex CLI 登录/);
  const reads = x.reads;
  x.view = verified(72);
  t.mock.timers.tick(10_000);
  assert.equal(x.reads, reads);
  assert.equal(x.notices.length, 1);
  assert.equal(x.requests.length, 1);
  assert.equal(x.text, undefined);
});

test('初始账号无法核验或配置不受支持时不采集，不显示卡片', t => {
  const x = lab(t);
  x.view = { kind: 'unverified' };
  x.invoke();
  assert.match(x.notices[0][0], /无法核验账号.*检查 Codex CLI 登录/);
  x.view = { kind: 'unsupported' };
  x.invoke();
  assert.match(x.notices[1][0], /不支持当前配置或快照格式/);
  t.mock.timers.tick(15_000);
  assert.equal(x.reads, 2);
  assert.equal(x.requests.length, 0);
  assert.equal(x.text, undefined);
});

test('RPC 保持单次本地通知，过期或缺失时也不发起后台采集；拒绝 refresh 参数', t => {
  const x = lab(t, 'rpc');
  x.invoke('refresh');
  assert.deepEqual(x.notices, [['用法：/codex-usage（无参数）', 'warning']]);
  assert.equal(x.reads, 0);
  x.view = verified(83);
  x.invoke();
  assert.equal(x.notices.length, 2);
  assert.match(x.notices[1][0], /Codex CLI 登录账号\n周额度剩余 83%/);
  assert.doesNotMatch(x.notices[1][0], /已刷新|Pi 登录账号/);
  assert.equal(x.notices[1][1], 'info');
  x.view = { kind: 'stale' };
  x.invoke();
  assert.match(x.notices[2][0], /快照已过期/);
  x.view = { kind: 'missing' };
  x.invoke();
  assert.match(x.notices[3][0], /暂无额度快照/);
  t.mock.timers.tick(15_000);
  assert.equal(x.widgets.length, 0);
  assert.equal(x.requests.length, 0);
  assert.equal(x.reads, 3);
});
