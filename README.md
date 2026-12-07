# 在 Pi 和 Herdr 中查看 Codex 额度

这是一个第三方配套工具，不是 Pi、Herdr 或下列上游项目的官方组件。Pi 的 `/codex-usage` 和 Herdr 弹窗依赖 Levi Qiao 的 [Herdr Agent Usage](https://github.com/levi-qiao/herdr-agent-usage) 提供 **Codex CLI 登录账号**的本地额度快照；采集由该上游项目完成（[MIT 许可](https://github.com/levi-qiao/herdr-agent-usage/blob/ceae764c06cf10b8148799644e6e620f15fddaad/LICENSE)），本项目不包含采集器。Pi 卡片的界面交互另外参考了 Alan Hagedorn 的原版 [pi-codex-usage](https://github.com/avhagedorn/pi-codex-usage)，它不是运行依赖。查看端不使用 Pi 登录，不直接启动 Codex CLI、联网或写快照。

## 安装

### 前置条件：安装上游采集器

需要已用 ChatGPT 登录的 Codex CLI，以及正在运行的 Herdr。当前桥接依赖上游官方仓库 [`levi-qiao/herdr-agent-usage` 的固定提交](https://github.com/levi-qiao/herdr-agent-usage/commit/ceae764c06cf10b8148799644e6e620f15fddaad)，该提交的 Herdr 插件清单版本为 **1.7.0**。上游最新带标签的 Release **v1.6.2 不受当前桥接支持**，请使用固定提交而不是该 Release。安装需要 `git` 和上游指定的 Rust/Cargo 工具链（1.95.0）。

```fish
herdr plugin install --ref ceae764c06cf10b8148799644e6e620f15fddaad levi-qiao/herdr-agent-usage
herdr plugin list --plugin herdr-agent-usage
```

确认 `herdr-agent-usage` 已启用。此公开版本支持读取基础周额度，但不导出 `banked_resets`。只有已安装采集器确实提供了可核验的重置卡数据，界面才显示重置卡行；使用基础功能不需要任何补丁。

### 安装 Pi 扩展和 Herdr 插件

已验证 macOS、Pi 1.8.0、Herdr 0.9.5 和 Node.js 26。Herdr 插件只声明支持 macOS。安装前确认 `PATH` 中有 `npm` 和 `node`。如果你已安装 `pi-codex-usage`，先停用它，以免两个扩展注册同一个命令。

```fish
pi install npm:pi-herdr-usage
herdr plugin install codenum137/pi-herdr-usage
```

如果 npm 版本尚不可用，用 `pi install git:github.com/codenum137/pi-herdr-usage` 替代第一条命令。Pi 的两个安装来源选一个即可。

Pi 扩展负责 `/codex-usage`。Herdr 插件提供弹窗，并在缓存缺失或过期时把刷新请求交给上游采集器。Herdr 在安装时会按锁文件安装本项目的 TOML 解析器。

如果要从本地源码开发，在仓库根目录运行：

```fish
npm ci --ignore-scripts --no-audit --no-fund
pi install (pwd)
herdr plugin link (pwd)
```

`herdr plugin link` 不运行清单里的构建命令，因此本地链接前要先执行 `npm ci`。它只安装本项目锁定的 TOML 解析器，不需要全局安装。

## 使用

在已打开的 Pi 中执行 `/reload` 后，使用 **`/codex-usage`**（无参数）。有已核验的快照时，输入框上方立即显示周额度（以及采集器提供的有效重置卡数据），不请求采集；窄窗格改为上下排列或省略边框。没有加载行，也不抢占输入焦点。发送下一条消息或执行 `/reload` 会关闭卡片并停止等待。

快照缺失或过期且能核验当前登录时，这条 Pi 终端界面（TUI）命令只请求一次 `pi-herdr-usage` 的 `refresh-codex` 动作，最多等待约 14 秒；等待时保持空白，只有新的可核验数据才显示。请求失败、超时或无法核验登录时，只提示如何检查，不显示旧额度。远程过程调用（RPC）仍只发送一次本地结果通知，不启动后台等待。

打开 Herdr 弹窗：

```fish
herdr plugin pane open --plugin pi-herdr-usage --entrypoint dashboard --focus
```

按 Esc 关闭弹窗。弹窗仅查看，不请求刷新。Herdr 后台的 `PATH` 找不到 Node.js 时，弹窗和动作还会检查 Homebrew 和 `~/.local/bin`。弹窗和 Pi 卡片每秒重读本地文件；时间均为查看端本地时间，Pi 卡片显示到分钟。

`refresh-codex` 在 Herdr 后台再次核验快照和登录，只委托已安装并启用的 Herdr Agent Usage 1.7.0 执行 `refresh --provider codex --json`。该动作沿用旧采集器的锁和 60 秒防抖，不会调用可能重新应用 Herdr 侧栏的全量 **Refresh agent quota** 动作。

## 哪些数据会显示

- 只支持 1.7.0 的 `codex-app-server` 共享快照。两个界面和采集器必须使用相同的 `HOME` 与 `XDG_STATE_HOME`。只支持默认 `$HOME/.codex`；绝对 `CODEX_HOME` 若解析到同一目录也可用。不支持 `CODEX_AUTH_FILE`、配置档（profile）覆盖或非文件凭据存储。
- 只从默认 Codex `auth.json` 核对 `auth_mode = "chatgpt"` 与 `tokens.account_id`。`config.toml` 可缺失；如果存在，凭据存储设置必须省略或明确为 `file`。账号 ID 和令牌不会出现在界面、日志或远程过程调用（RPC）通知里，也不会写入新文件。
- 预查询账号标记、快照和当前 CLI 登录三者必须匹配。旧采集器在 RPC 之后给快照标注账号，因此快照里的账号不是服务端独立证明；还要核验文件代际和时间顺序。登录或配置更改后，需要旧采集器重新取得结果。缺少文件、顺序不明确或正在更新时，不显示未经核验的数字。无配置文件时，`.codex` 目录也必须早于本次尝试，以避免误用在查询后被删除的配置。
- 快照最多有效 **15 分钟**。到周重置时间后隐藏旧周额度；到已知最近一张重置卡的到期时间后隐藏整个卡数，不推算余额。未采集的字段不显示；明确的 `0` 才显示为零。旧采集器可能省略零张重置卡，不以此推断为零。

## 缓存契约与隔离测试

目录为 `$XDG_STATE_HOME/herdr/plugins/herdr-agent-usage/`，未设置或为空时使用 `$HOME/.local/state/herdr/plugins/herdr-agent-usage/`。

| 文件 | 读者核对的内容 |
| --- | --- |
| `codex-app-server.refresh` | 尝试开始的 Unix 秒数，十进制文本 |
| `codex-app-server.refresh-account` | 尝试开始、查询之前写入的账号 ID，非空 JSON 字符串 |
| `codex-app-server.json` | `provider: "codex"`、`source: "codex-app-server"`、`account_id`、`fetched_at_unix`、`windows`，以及可选 `banked_resets` |

周窗口使用 `kind: "weekly"`、`remaining_percent` 和 `resets_at`；重置卡使用 `available` 与可选 `next_expiry`。文件中的时间都是 Unix 秒。`five_hour` 等其他窗口不显示。

构造隔离样本时，先创建假 `HOME`、`.codex/auth.json` 和可选 `config.toml`，跨过一个 Unix 秒边界后再写两个标记（先 `.refresh`，再 `.refresh-account`）。最后写快照；其采集时间取发布前的当前 Unix 秒。标记文件的实际纳秒时间必须早于快照文件，且不得晚于采集秒；不要在快照写完后回写标记。测试过期时，单元测试可将读者时钟移到 `fetched_at_unix + 900` 秒，而不是单独修改快照的采集时间。

```fish
npm test
npm pack --dry-run
python3 tests/hosts.py
```

宿主测试另需 Pi、Herdr 和 tmux。它用模拟 CLI 登录和快照，不读取实际账号。`--legacy-bin /path/to/herdr-agent-usage` 在隔离 Herdr 中运行真实采集器，用模拟 Codex CLI 验证定向刷新。`--upgrade-from /path/to/old-package` 验证从旧包热重载。运行 `python3 tests/hosts.py --help` 查看从独立安装目录验证的参数。

## 许可

本项目采用 [MIT 许可证](LICENSE)。上游采集器不随本项目分发。
