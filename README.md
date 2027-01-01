# AI Usage Dashboard

[English](README.en.md)

在 Windows 上查看 AI 编程 Agent 的 Token 用量和参考费用。自动识别 Claude Code、Codex、Gemini CLI 等 [20 种 Agent](#支持的-agent)，只读取本机已有的记录，不需要登录、API 密钥或任何设置。

![完整看板](docs/images/dashboard.png)

<img src="docs/images/monitor.png" alt="桌面监视器" width="354">

截图中的数字都是合成数据。

- **桌面监视器**：小浮窗显示今天、近 3 天、近 7 天、近 30 天或任意一天的用量，可以置顶，也可以停靠到屏幕顶部自动收起。
- **完整看板**：每日趋势、来源与模型占比、每日明细、最近两周对比和全部历史会话。
- **保留历史**：很多 Agent 会自动清理旧日志，看板会保留采集过的用量。
- **数据留在本机**：没有上传、遥测或账号。

目前只有中文界面。

## 下载和使用

1. 打开[最新发布页](../../releases/latest)，下载 `AIUsageDashboard.zip`。
2. 解压到一个可写的文件夹，双击里面的 **AI Usage Dashboard.exe**。整个文件夹要放在一起，不能只移动 exe。
3. 监视器会马上开始采集，之后每五分钟更新一次。

需要 64 位 Windows 10 或 11，在 Windows 11 上测试过。没有安装过程，也不会设置开机启动。

如果窗口提示缺少微软 Visual C++ 运行库，请安装微软官方的 [x64 版](https://aka.ms/vc14/vc_redist.x64.exe)，然后重新启动程序。

想核对下载是否完整，可以在 PowerShell 中运行下面的命令，和发布页 `.sha256` 文件里的值比较，字母大小写不影响：

```powershell
Get-FileHash .\AIUsageDashboard.zip
```

### Windows 的拦截提示

程序没有代码签名，Windows 不认识它的发布者。

- 出现「Windows 已保护你的电脑」时，确认文件是从本仓库的发布页下载的，再点「更多信息」→「仍要运行」。
- 开启了「智能应用控制」的 Windows 11 可能直接阻止，而且[不能单独放行某一个程序](https://support.microsoft.com/windows/smart-app-control-faq-285ea03d-fa88-4d56-882e-6698afdb7003)。不建议为了本程序关闭这项保护。从源码运行用到的程序同样没有签名，很可能也会被阻止，所以这类电脑目前可能无法使用。

### 更新程序

历史记录和设置在程序文件夹的 `data` 里，更新时要带过去：

1. 右键旧监视器选「关闭应用」，等待约 20 秒。
2. 把新的 ZIP 解压到一个**新文件夹**，先不要启动。
3. 把旧文件夹里的整个 `data` 复制到新的 `AI Usage Dashboard` 文件夹里。
4. 启动新程序，确认历史还在，再删除旧文件夹。

不要先删旧文件夹。各种 Agent 会清理旧日志，已清理的那部分用量只存在于 `data` 里，删掉就找不回来了。

想知道有没有新版本，看发布页的日期即可。程序不会自动检查更新。

## 支持的 Agent

以下是默认位置。数据在别处时，设置对应的环境变量后重新启动程序。

| Agent | Windows 默认位置 | 环境变量 |
| --- | --- | --- |
| Claude Code | `%USERPROFILE%\.claude`、`.config\claude` | `CLAUDE_CONFIG_DIR` |
| Codex | `%USERPROFILE%\.codex` | `CODEX_HOME` |
| Hermes | `%USERPROFILE%\.hermes`，其次 `%LOCALAPPDATA%\hermes` | `HERMES_HOME` |
| Gemini CLI | `%USERPROFILE%\.gemini\tmp` | `GEMINI_DATA_DIR` |
| Antigravity | `%USERPROFILE%\.gemini\antigravity*`、`.config\antigravity` | `ANTIGRAVITY_DATA_DIR` |
| Copilot CLI | `%USERPROFILE%\.copilot` | `COPILOT_HOME` |
| OpenCode | `%USERPROFILE%\.local\share\opencode` | `OPENCODE_DATA_DIR` |
| Cline | `%USERPROFILE%\.cline`，以及 VS Code、Cursor、Windsurf、VSCodium 中的扩展数据 | `CLINE_DATA_DIR` |
| Kilo | `%USERPROFILE%\.local\share\kilo` | `KILO_DATA_DIR` |
| OpenClaw | `%USERPROFILE%\.openclaw` | `OPENCLAW_DIR` |
| Goose | `%APPDATA%\Block\goose` | `GOOSE_PATH_ROOT` |
| Qwen Code | `%USERPROFILE%\.qwen` | `QWEN_DATA_DIR` |
| Kimi Code | `%USERPROFILE%\.kimi`、`.kimi-code` | `KIMI_DATA_DIR` |
| Grok Build | `%USERPROFILE%\.grok` | `GROK_HOME` |
| ZCode | `%USERPROFILE%\.zcode` | `ZCODE_HOME` |
| Droid | `%USERPROFILE%\.factory\sessions` | `DROID_SESSIONS_DIR` |
| Amp | `%USERPROFILE%\.local\share\amp` | `AMP_DATA_DIR` |
| Codebuff | `%USERPROFILE%\.config\manicode` | `CODEBUFF_DATA_DIR` |
| Pi | `%USERPROFILE%\.pi\agent\sessions` | `PI_AGENT_DIR` |
| DeepSeek Harness | `%USERPROFILE%\.dsh` | `DSH_HOME` |

- **验证程度不同**：Claude Code、Codex 和 Hermes 用真实数据核对过。其余 17 种只用合成记录测试过，第一次看到数字时，请先和该工具自己的统计对一次。发现不一致欢迎[反馈](../../issues)。
- **没有计入**：WSL、云端会话，以及 Claude 桌面版 Cowork 放在独立目录中的会话。
- **不在表中的工具不会出现**，例如 Cursor 自带的 Agent 和 Junie。

## 怎样看懂数字

- **原始总量**包含缓存读取和缓存创建。**新鲜**只算输入加输出。缓存通常占大头，所以两者可能差很多。
- **参考费用**是按模型 API 价格的估算，或来源自己记录的金额，**不是订阅账单**，也不表示剩余额度。没有价格的用量显示「未知」，不表示免费。
- 清理、删除或撤销过的会话仍会计入，所以总量可能大于该工具自己的统计。
- Hermes、Goose 和 Codebuff 把整个会话计入开始那天。Droid 把整个会话计入同一天。Copilot CLI 默认在会话结束时才写入用量。
- Qwen Code 的数值偏高，因为当前的采集器会把缓存读取重复计入输入，界面上有标注。
- 会话列表总是显示全部历史，不随日期筛选变化。
- 日期按电脑的时区划分。更换时区后，程序会重新读取日志并切换。有些旧记录无法重建时沿用原来的时区，界面会写明。

更完整的规则见[数据模型与核算约定](docs/DATA_MODEL.md)。

## 隐私

- **读取**：上表中各 Agent 的本机日志，由固定版本的 [ccusage](https://github.com/ccusage/ccusage) 解析。
- **保存**：日期、来源、模型、Token 数量、费用和会话编号，存在程序旁的 `data/usage.sqlite`。不保存对话内容和登录信息。
- **联网**：程序不上传数据，也不检查更新。价格表随程序附带。ccusage 自带的使用统计已关闭，浏览器内核自己的后台请求也已拦截。
- 页面由本机服务提供，只监听 `127.0.0.1`。服务没有密码，同一台电脑上的其他程序和其他登录用户可以读到用量数字。数据库没有加密。
- 不要把运行过的程序文件夹发给别人，里面的 `data` 有你的用量记录。

## 遇到问题

- **某个 Agent 没有出现**：确认它在本机运行过并产生了用量。完整看板底部的「来源状态」列出了尚未发现的 Agent。
- **来源显示异常**：点「自检与修复」，或点来源旁的「详情」看原因。那里的「复制脱敏摘要」可以直接贴到反馈里。
- **已同步 · 历史待核对**：能核实的用量已经更新，对不上的旧记录仍保留着。Claude Code 清理旧会话后常会这样，Codex 少了旧会话时也会，属于正常情况。
- **Codex 显示「采集异常」**：正在使用 Codex 时偶尔会有一轮这样，通常下一轮就会恢复，也可以点「自检与修复」。如果一直不恢复，请点「详情」看原因。原因是用量减少或记录消失时，说明旧会话文件不见了，而且缺少的用量无法核对，看板会保留旧数据，暂停计入新的 Codex 用量。所以请不要删除 Codex 的会话文件，归档不受影响。文件找不回来时，可以把程序解压到一个新文件夹重新开始，旧文件夹留着查看以前的历史。新文件夹只能读到现存的日志，其他 Agent 已被清理的历史也不会带过来。
- **找不到窗口**：在系统托盘图标上右键，选「找回到鼠标所在屏幕」。

反馈问题时**不要附上原始日志、`data` 文件夹或数据库**，它们包含你的私人记录。安全问题请看 [SECURITY.md](SECURITY.md)。

## 从源码运行

需要 Windows x64 和 [Node.js](https://nodejs.org/) 22.23 以上的 22.x，或 24 以上。

```powershell
npm ci
npm run build
npm run desktop
```

只用网页版时，把最后一条换成 `npm start`，再打开 http://127.0.0.1:4387。端口被占用时先设置 `$env:PORT = '4388'`。

| 命令 | 作用 |
| --- | --- |
| `npm test` | 用合成记录测试，不读取你的用量 |
| `npm run validate` | 用本机真实数据对账，结果只写入 `data/validation.json` |
| `npm run collect` | 手动采集一次并打印汇总 |
| `npm run desktop:build` | 生成 `release/AI Usage Dashboard` |
| `npm run desktop:zip` | 打包成 `release/AIUsageDashboard.zip` |

桌面版的实现见 [docs/DESKTOP.md](docs/DESKTOP.md)，开发约定见 [AGENTS.md](AGENTS.md)。

## 致谢与声明

- 日志解析和大部分价格估算来自 [ccusage](https://github.com/ccusage/ccusage)。
- 界面参考了 [Token Monitor](https://github.com/Javis603/token-monitor)。
- 本项目是独立的个人项目，与 Anthropic、OpenAI、Google 及表中其他产品的公司没有隶属或合作关系。产品名称归各自所有者。

## 许可证

[MIT](LICENSE)。程序包附带的开源组件许可在 `licenses` 文件夹、`LICENSE` 和 `LICENSES.chromium.html` 中。
