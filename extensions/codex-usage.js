import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { renderCard } from '../lib/card.js';
// A new module path keeps /reload from retaining the old read-only adapter API.
import { needsRefresh, readUsage, usageLines, usageMessage } from '../lib/codex-cache.js';
import { watchUsage } from '../lib/view.js';

const widgetKey = 'pi-herdr-usage';
const actionId = 'refresh-codex';
const waitMs = 14_000;

function requestRefresh(signal, complete) {
  const { HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: socket } = process.env;
  if ([herdr, socket].some(path => path !== undefined && (!isAbsolute(path) || path.includes('\0')))) {
    complete(false);
    return;
  }
  execFile(herdr ?? 'herdr', ['plugin', 'action', 'invoke', actionId, '--plugin', widgetKey],
    { signal, timeout: 3000, maxBuffer: 128 * 1024 }, (error, stdout) => {
      if (signal.aborted) return;
      let accepted = false;
      if (!error) {
        try {
          const { result } = JSON.parse(stdout);
          const log = result?.log;
          accepted = result?.type === 'plugin_action_invoked' && log?.plugin_id === widgetKey &&
            log?.action_id === actionId && ['running', 'succeeded'].includes(log.status);
        } catch { /* malformed response; never surface raw CLI output */ }
      }
      complete(accepted);
    });
}

export default function codexUsage(pi) {
  let active;
  function clear() {
    const previous = active;
    active = undefined;
    previous?.stop();
  }

  pi.on('input', clear);
  pi.on('session_shutdown', clear);
  pi.registerCommand('codex-usage', {
    description: '查看 Codex CLI 登录账号的额度',
    handler(args, ctx) {
      if (!ctx.hasUI) return;
      if (args.trim()) { ctx.ui.notify('用法：/codex-usage（无参数）', 'warning'); return; }
      clear();
      if (ctx.mode !== 'tui') {
        // RPC is a one-shot notification, without the TUI card's lifetime.
        const view = readUsage();
        ctx.ui.notify(usageLines(view).join('\n'), view.kind === 'verified' ? 'info' : 'warning');
        return;
      }

      let view = readUsage(undefined, undefined, { verifyMissingProfile: true });
      let waiting = needsRefresh(view);
      if (!waiting && view.kind !== 'verified') {
        ctx.ui.notify(usageMessage(view.kind), 'warning');
        return;
      }

      const controller = new AbortController();
      let first = true, visible = false, timeout;
      function hide() {
        if (!visible) return;
        visible = false;
        ctx.ui.setWidget(widgetKey, undefined);
      }
      function show() {
        if (view.kind !== 'verified') { hide(); return; }
        waiting = false;
        clearTimeout(timeout);
        const model = view;
        visible = true;
        ctx.ui.setWidget(widgetKey, (_tui, theme) => ({
          render: width => renderCard(model, theme, width),
          invalidate() {},
        }), { placement: 'aboveEditor' });
      }
      // /reload can retain the (show, read) watcher and its old formatter.
      const unwatch = watchUsage(show, () => {
        if (first) first = false;
        else view = readUsage();
        return view;
      });
      const current = active = { stop() {
        unwatch();
        clearTimeout(timeout);
        controller.abort();
        hide();
      } };
      if (!waiting) return;
      function fail(message) {
        if (active !== current || !waiting) return;
        clear();
        ctx.ui.notify(message, 'warning');
      }
      timeout = setTimeout(() => {
        view = readUsage();
        if (view.kind === 'verified') show();
        else fail('未及时取得可核验额度；请检查 Herdr Agent Usage 或 Codex CLI 登录后重试。');
      }, waitMs);
      const dispatched = accepted => {
        if (!accepted) fail('未能请求 Herdr 采集；请确认 Herdr 正在运行且已启用 pi-herdr-usage。');
      };
      try { requestRefresh(controller.signal, dispatched); }
      catch { dispatched(false); }
    },
  });
}
