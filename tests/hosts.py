#!/usr/bin/env python3
import argparse
from datetime import datetime, timezone
import json
import os
import re
import shlex
import shutil
import subprocess as sp
import tempfile
import time
from pathlib import Path
import sys

PACKAGE = Path(__file__).resolve().parents[1]
HERDR, PI, TMUX, NODE = (shutil.which(name) for name in ('herdr', 'pi', 'tmux', 'node'))
PLUGIN = 'pi-herdr-usage'
TITLE = 'Codex 额度'
DRAFT = 'PHU_WIDGET_DRAFT'


def wait(check, what, seconds=10):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if result := check():
            return result
        time.sleep(0.08)
    raise AssertionError(f'等待超时：{what}。证据目录见首行。')


def main(previous, legacy_binary, pi_package=None, herdr_package=None, expect_no_banked_resets=False):
    if None in (HERDR, PI, TMUX, NODE):
        raise SystemExit('需要 Herdr、Pi、tmux 和 Node.js。')
    lab = Path(tempfile.mkdtemp(prefix='phu-shared-', dir='/var/tmp'))
    print('证据目录：', lab, flush=True)
    dirs = {key: lab / key for key in ('home', 'config', 'state', 'data', 'cache', 'pi', 'bin')}
    for directory in dirs.values():
        directory.mkdir()
    (dirs['bin'] / 'node').symlink_to(NODE)
    (dirs['bin'] / 'herdr').symlink_to(HERDR)
    (dirs['bin'] / 'python3').symlink_to(sys.executable)
    (dirs['home'] / '.codex').mkdir()
    trace = lab / 'codex.log'
    fixture = lab / 'fixture-codex'
    shutil.copyfile(PACKAGE / 'tests/fixtures/codex-stdio', fixture)
    fixture.chmod(0o700)

    def calls():
        return trace.read_text().splitlines() if trace.exists() else []
    store = dirs['state'] / 'herdr/plugins/herdr-agent-usage'
    store.mkdir(parents=True)
    base = store / 'codex-app-server'
    snapshot = base.with_suffix('.json')
    auth = dirs['home'] / '.codex/auth.json'
    staged = lab / 'package'
    staged.mkdir()

    def write(path, data):
        tmp = path.with_name(path.name + '.tmp')
        tmp.write_text(json.dumps(data))
        tmp.chmod(0o600)
        tmp.replace(path)

    def sign_in(identity):
        write(auth, {'auth_mode': 'chatgpt', 'tokens': {
            'account_id': identity, 'access_token': 'fixture-must-not-render',
        }})

    def attempt(identity, now):
        write(base.with_suffix('.refresh'), now)
        write(base.with_suffix('.refresh-account'), identity)

    def publish(identity, percent=69, expired=False):
        generation = max(auth.stat().st_ctime_ns, auth.stat().st_mtime_ns)
        wait(lambda: int(time.time()) > generation // 1_000_000_000, '登录早于采集开始秒')
        now = int(time.time())
        attempt(identity, now)
        reset, expires = (now - 1, now - 1) if expired else (now + 2400, now + 4800)
        write(snapshot, {'provider': 'codex', 'source': 'codex-app-server', 'account_id': identity,
                         'fetched_at_unix': int(time.time()), 'windows': [{'kind': 'weekly',
                             'remaining_percent': percent, 'used_percent': 100 - percent, 'resets_at': reset}],
                         'banked_resets': {'available': 2, 'next_expiry': expires}})
        return [datetime.fromtimestamp(t, timezone.utc).strftime('%m/%d %H:%M') for t in (reset, expires)]

    def stage(src):
        for name in ('lib', 'extensions'):
            shutil.copytree(src / name, staged / name, dirs_exist_ok=True)
        shutil.copy2(src / 'package.json', staged / 'package.json')
        (staged / 'extensions/codex-usage.js').touch()

    stage(previous or PACKAGE)
    shutil.copy2(PACKAGE / 'herdr-plugin.toml', staged / 'herdr-plugin.toml')
    if (PACKAGE / 'node_modules').is_dir():
        (staged / 'node_modules').symlink_to(PACKAGE / 'node_modules', target_is_directory=True)
    sign_in('fixture-alpha')
    local_times = publish('fixture-alpha')
    state_before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in store.iterdir()}
    config = lab / 'config.toml'
    config.write_text('onboarding = false\n[terminal]\nshell_mode = "non_login"\n')
    socket, log = lab / 'h.sock', lab / 'io'
    env = {
        'PATH': f"{dirs['bin']}:/usr/bin:/bin:/usr/sbin:/sbin",
        'HOME': str(dirs['home']), 'SHELL': '/bin/bash', 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8',
        'XDG_CONFIG_HOME': str(dirs['config']), 'XDG_STATE_HOME': str(dirs['state']),
        'XDG_DATA_HOME': str(dirs['data']), 'XDG_CACHE_HOME': str(dirs['cache']),
        'PI_CODING_AGENT_DIR': str(dirs['pi']), 'HERDR_CONFIG_PATH': str(config),
        'HERDR_SOCKET_PATH': str(socket), 'BASH_SILENCE_DEPRECATION_WARNING': '1', 'PI_OFFLINE': '1',
        'HTTP_PROXY': 'http://127.0.0.1:1', 'HTTPS_PROXY': 'http://127.0.0.1:1',
        'NO_PROXY': '', 'NODE_USE_ENV_PROXY': '1', 'TZ': 'UTC',
        'CODEX_BIN_PATH': str(fixture), 'PHU_CODEX_TRACE': str(trace),
    }
    assert shutil.which('codex', path=env['PATH']) is None
    assert not (dirs['pi'] / 'auth.json').exists()
    pi_cmd = shlex.join(('env', f'PHU_TEST_LOG={log}', PI, '--offline', '--no-approve', '--no-session'))

    def run(*cmd):
        return sp.check_output(cmd, cwd=lab, env=env, text=True, timeout=15)

    def herdr(*args):
        return run(HERDR, *args)

    def api(*args):
        return json.loads(herdr(*args))['result']

    def tmux(*args):
        return run(TMUX, '-f', '/dev/null', '-S', str(lab / 't.sock'), *args)

    def terminal():
        return tmux('capture-pane', '-p')

    def save(name, value):
        (lab / f'{name}.txt').write_text(value)
        return value

    def text(pid):
        crashes = dirs['pi'] / 'crashes.json'
        if crashes.exists():
            crash = json.loads(crashes.read_text())[-1]
            raise AssertionError(f'Pi 崩溃：{crash["message"]}')
        return herdr('pane', 'read', '--source', 'visible', pid)

    def submit(pid, line):
        herdr('pane', 'send-text', pid, line)
        herdr('pane', 'send-keys', pid, 'enter')

    def panel():
        frame = terminal()
        if '┌Codex 额度' not in frame:
            return ''
        whole = frame.split('┌Codex 额度', 1)[1].split('└', 1)[0].splitlines()[1:]
        return '\n'.join(line.rsplit('│', 2)[-2].strip() for line in whole if line.count('│') >= 2).strip()

    def open_popup():
        herdr('plugin', 'pane', 'open', '--plugin', PLUGIN, '--entrypoint', 'dashboard', '--focus')
        wait(lambda: 'Codex CLI 登录账号' in panel(), '弹窗正文已渲染')

    def close_popup():
        tmux('send-keys', 'Escape')
        wait(lambda: not panel(), '弹窗关闭')

    herdr('config', 'check')
    herdr('plugin', 'link', str(herdr_package or staged))
    if legacy_binary:
        legacy = lab / 'legacy'
        target = legacy / 'target/release/herdr-agent-usage'
        target.parent.mkdir(parents=True)
        shutil.copy2(legacy_binary.resolve(strict=True), target)
        (legacy / 'herdr-plugin.toml').write_text(
            'id = "herdr-agent-usage"\nname = "Fixture collector"\nversion = "1.7.0"\n'
            'min_herdr_version = "0.9.0"\nplatforms = ["macos", "linux"]\n')
        herdr('plugin', 'link', str(legacy))
        config_dir = Path(herdr('plugin', 'config-dir', 'herdr-agent-usage').strip())
        (config_dir / 'agents').write_text('only,codex\n')
    run(PI, 'install', str(pi_package or staged))
    run(PI, 'install', str(PACKAGE / 'tests/fixtures/cache-only.mjs'))
    with (lab / 'server.log').open('w') as server_log:
        server = sp.Popen((HERDR, 'server'), cwd=lab, env=env, stdin=sp.DEVNULL, stdout=server_log, stderr=server_log)
        ids = []
        try:
            wait(socket.is_socket, '独立 Herdr 套接字')
            assert str(socket) in herdr('status', 'server')
            tmux('new-session', '-d', '-x', '118', '-y', '36', HERDR)
            for i in range(2):
                ws = api('workspace', 'create', '--cwd', str(lab), '--label', f'Pi {i + 1}', '--focus')
                pid = ws['root_pane']['pane_id']
                ids.append(pid)
                herdr('pane', 'run', pid, 'command -v codex || echo NO_CODEX_CLI')
                wait(lambda: any(line.strip() == 'NO_CODEX_CLI' for line in text(pid).splitlines()), '窗格无 Codex CLI')
                herdr('pane', 'run', pid, pi_cmd)
                wait(lambda: '/ commands' in text(pid), 'Pi 启动')
                if i == 0:
                    if not pi_package:
                        stage(PACKAGE)
                    submit(pid, '/reload')
                    wait(lambda: log.with_suffix('.reload').is_file(), 'Pi 完成热重载')
                submit(pid, '/codex-usage')
                wait(lambda: TITLE in text(pid) and '69%' in text(pid), '首次命令直接显示现有快照')
                screen = save(f'{pid}-fresh', text(pid))
                assert '正在刷新' not in screen and all(stamp in screen for stamp in local_times), screen
                assert any('周额度' in line and '重置卡' in line for line in screen.splitlines()), screen

            open_popup()
            assert '69%' in save('fresh-popup', panel())
            close_popup()
            assert {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in store.iterdir()} == state_before
            assert not log.with_suffix('.network').exists() and not calls()
            print('通过：没有 Codex CLI 和 Pi OAuth 的观察端，冷启动与热重载均直接显示已采集数据；未联网、未改写源快照。', flush=True)

            observer = ids[-1]
            herdr('pane', 'send-text', observer, DRAFT)
            wait(lambda: DRAFT in text(observer) and '69%' in text(observer), '显示卡片时编辑器仍接收输入')
            herdr('pane', 'send-keys', observer, 'enter')
            wait(lambda: TITLE not in text(observer), '发送下一条消息后收起')
            submit(observer, '/codex-usage')
            wait(lambda: '69%' in text(observer), '重新显示')
            tmux('resize-window', '-x', '75', '-y', '36')
            narrow = wait(lambda: text(observer) if re.search(r'周额度重置.*\d\d:\d\d', text(observer)) else None, '窄窗堆叠')
            assert all(stamp in save('narrow', narrow) for stamp in local_times)
            tmux('resize-window', '-x', '118', '-y', '36')

            open_popup()
            sign_in('fixture-beta')
            wait(lambda: TITLE in panel() and '69%' not in panel(), 'Herdr 拒绝旧账号额度')
            close_popup()
            for pid in ids:
                wait(lambda: '69%' not in text(pid), 'Pi 拒绝旧账号额度')
            publish('fixture-beta', 42)
            for pid in ids:
                wait(lambda: '42%' in text(pid), '仅展示已重新采集的账号')
            open_popup()
            wait(lambda: '42%' in panel(), 'Herdr 复用换号后的快照')
            close_popup()
            publish('fixture-beta', 42, expired=True)
            for pid in ids:
                wait(lambda: '42%' not in text(pid), 'Pi 隐藏过期快照')
            open_popup()
            assert '42%' not in save('stale-popup', panel())
            assert not log.with_suffix('.network').exists()
            close_popup()
            assert not calls(), '弹窗与只读观察不得启动采集'
            if legacy_binary:
                hold = trace.with_suffix('.hold')
                hold.touch()
                for pid in ids:
                    submit(pid, '/codex-usage')
                want = ['spawn', 'initialize', 'initialized', 'account/read', 'account/rateLimits/read']
                wait(lambda: calls() == want, '过期入口通知 Herdr 定向刷新')
                for pid in ids:
                    screen = save(f'{pid}-while-getting', text(pid))
                    assert '额度快照已过期' not in screen and '正在刷新' not in screen and '42%' not in screen, screen
                hold.unlink()
                want += ['thread/list']
                for pid in ids:
                    wait(lambda: '73%' in text(pid), '两会话收到同一份新结果')
                assert calls() == want, calls()
                refreshed = save('expired-then-fresh', text(observer))
                if expect_no_banked_resets:
                    assert not json.loads(snapshot.read_text()).get('banked_resets')
                    assert '重置卡' not in refreshed
                    print('通过：未打补丁的公开采集器只给周额度，界面省略重置卡。', flush=True)
                print('通过：两窗格从过期快照触发同一个真实 Herdr 采集器，只查一次，期间不显示过期或加载行。', flush=True)

                snapshot.unlink()
                base.with_suffix('.refresh').unlink(missing_ok=True)
                base.with_suffix('.refresh-account').unlink(missing_ok=True)
                wait(lambda: '73%' not in text(observer), '删除模拟快照后旧数字消失')
                open_popup()
                assert '73%' not in save('missing-popup', panel())
                close_popup()
                assert calls() == want, '打开弹窗没有触发查询'
                submit(observer, '/codex-usage')
                wait(lambda: calls() == want + want and '73%' in text(observer), '缺缓存也能由 Herdr 取得额度')
                assert not log.with_suffix('.network').exists(), 'Pi 不直接联网'
                print('通过：缺缓存时同一命令也会取得数据；Herdr 弹窗仍只读。', flush=True)
            else:
                snapshot.unlink()
                open_popup()
                assert '42%' not in save('missing-popup', panel())
            print('通过：缩窄和继续输入不影响使用，换号和过期不会曝光旧额度。', flush=True)
        except Exception:
            try:
                save('last-terminal', terminal())
                save('plugin-log', herdr('plugin', 'log', 'list', '--plugin', PLUGIN, '--limit', '15'))
                for pid in ids:
                    save(f'{pid}-failure', herdr('pane', 'read', '--source', 'visible', pid))
            except (sp.SubprocessError, OSError):
                pass
            raise
        finally:
            try:
                herdr('server', 'stop')
            except (sp.SubprocessError, OSError):
                pass
            try:
                server.wait(timeout=3)
            except sp.TimeoutExpired:
                server.terminate()
                server.wait(timeout=3)
            if (lab / 't.sock').exists():
                sp.run((TMUX, '-S', str(lab / 't.sock'), 'kill-server'), env=env, capture_output=True, timeout=5)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--upgrade-from', type=Path, help='可选：先加载这个旧版包，再热重载到当前实现')
    parser.add_argument('--legacy-bin', type=Path, help='可选：用已构建的 Herdr Agent Usage 1.7.0 验证定向刷新')
    parser.add_argument('--pi-package', type=Path, help='用独立安装好的 Pi 发布包作为入口')
    parser.add_argument('--herdr-package', type=Path, help='用独立安装好依赖的 Herdr 源目录作为入口')
    parser.add_argument('--expect-no-banked-resets', action='store_true', help='核对公开上游不提供重置卡时只展示周额度')
    args = parser.parse_args()
    if args.upgrade_from and args.pi_package:
        parser.error('--upgrade-from 与 --pi-package 不同用')
    if args.expect_no_banked_resets and not args.legacy_bin:
        parser.error('--expect-no-banked-resets 需要 --legacy-bin')
    main(args.upgrade_from, args.legacy_bin, args.pi_package, args.herdr_package, args.expect_no_banked_resets)
