# AI Usage Dashboard

[中文](README.md)

See how many tokens your AI coding agents use on Windows, and roughly what that would cost. It finds Claude Code, Codex, Gemini CLI and [17 other agents](#supported-agents) on its own and only reads records already on your computer. No sign-in, API key or setup.

**The interface is in Chinese only for now.**

![Full dashboard](docs/images/dashboard.png)

<img src="docs/images/monitor.png" alt="Desktop monitor" width="354">

The numbers in these screenshots are synthetic.

- **Desktop monitor**: a small window with usage for today, the last 3, 7 or 30 days, or any single day. Keep it on top, or dock it to the top of the screen where it hides itself.
- **Full dashboard**: daily trend, share by agent and model, daily ledger, a comparison of the last two weeks, and every past session.
- **Keeps your history**: many agents delete old logs. Usage that was already collected stays.
- **Stays on your computer**: no uploads, telemetry or accounts.

## Download and run

1. Open the [latest release](../../releases/latest) and download `AIUsageDashboard.zip`.
2. Extract it to a folder you can write to and run **AI Usage Dashboard.exe**. Keep the whole folder together.
3. Collection starts right away and repeats every five minutes.

You need 64-bit Windows 10 or 11. It has been tested on Windows 11. Nothing is installed, and it does not start with Windows.

If the window says the Microsoft Visual C++ runtime is missing, install [Microsoft's x64 package](https://aka.ms/vc14/vc_redist.x64.exe) and start the app again.

To check your download, run this in PowerShell and compare the result with the `.sha256` file on the release page. Upper or lower case does not matter:

```powershell
Get-FileHash .\AIUsageDashboard.zip
```

### Windows warnings

The app is not code-signed, so Windows does not recognize its publisher.

- If you see "Windows protected your PC", make sure the file came from this repository's release page, then choose **More info** → **Run anyway**.
- Windows 11 with Smart App Control turned on may block it outright, and there is [no way to allow a single app](https://support.microsoft.com/windows/smart-app-control-faq-285ea03d-fa88-4d56-882e-6698afdb7003). Please don't turn that protection off for this app. Running from source uses unsigned programs too and will probably be blocked as well, so the app may not work on such a PC for now.

### Updating

Your history and settings are in the `data` folder next to the app. Bring it along:

1. Right-click the old monitor, choose 关闭应用 (close app), and wait about 20 seconds.
2. Extract the new ZIP to a **new folder**. Don't start it yet.
3. Copy the whole `data` folder from the old folder into the new `AI Usage Dashboard` folder.
4. Start the new app and check that your history is there. Only then delete the old folder.

Don't delete the old folder first. Agents clean up their logs, so older usage may exist only in `data`.

The app never checks for updates. Look at the date on the release page.

## Supported agents

Claude Code, Codex, Hermes, Gemini CLI, Antigravity, Copilot CLI, OpenCode, Cline, Kilo, OpenClaw, Goose, Qwen Code, Kimi Code, Grok Build, ZCode, Droid, Amp, Codebuff, Pi and DeepSeek Harness.

Default folders and the environment variables that change them are in the [table in the Chinese README](README.md#支持的-agent).

- **Not all are equally tested.** Claude Code, Codex and Hermes were checked against real data. The other 17 were only tested with synthetic records, so compare the first numbers you see with the tool's own statistics. [Reports](../../issues) are welcome.
- **Not counted**: WSL, cloud sessions, and Claude desktop Cowork sessions kept in a separate folder.

## Reading the numbers

- **Raw total** (原始总量) includes cache reads and cache writes. **Fresh** (新鲜) is input plus output only. Cache is usually the larger part.
- **Reference cost** (参考费用) is an estimate at API prices, or the amount the agent recorded. It is **not your subscription bill** and says nothing about remaining quota. Usage without a known price shows as 未知 (unknown), not free.
- Sessions you deleted or that were cleaned up still count, so totals can be higher than the tool's own.
- **Please keep your Codex session files.** When an old one goes missing, the dashboard keeps its saved usage and goes on counting, as long as the gap can be verified. If it cannot, Codex stays marked as 采集异常 (collection error) and **new Codex usage is not counted**. In that case, you can extract the app to a new folder to start over, and keep the old folder to look at earlier history. The new folder only sees logs that still exist, so history that other agents have already cleaned up will not carry over either. Archiving sessions is fine. The same mark can appear for one round while Codex is running, and usually clears on the next.
- Qwen Code numbers are too high because the current collector counts cache reads twice. The app says so next to them.
- Days follow your computer's time zone.

The full rules are in [docs/DATA_MODEL.md](docs/DATA_MODEL.md) (Chinese).

## Privacy

- **Reads** the local logs of the agents above, using pinned versions of [ccusage](https://github.com/ccusage/ccusage).
- **Stores** dates, agents, models, token counts, costs and session IDs in `data/usage.sqlite` next to the app. It does not store conversations or credentials.
- **Network**: it uploads nothing and does not check for updates. Prices ship with the app. The usage statistics built into ccusage are turned off, and the browser engine's own background requests are blocked.
- The pages come from a server that listens only on `127.0.0.1`. It has no password, so other programs and other users signed in to the same computer can read your usage numbers. The database is not encrypted.
- Don't share a folder you have already used. Its `data` folder holds your records.

When you report a problem, **don't attach raw logs, the `data` folder or the database**. For security issues see [SECURITY.md](SECURITY.md).

## Run from source

You need Windows x64 and [Node.js](https://nodejs.org/) 22.x from 22.23, or 24 and later.

```powershell
npm ci
npm run build
npm run desktop
```

For the web version only, use `npm start` as the last command and open http://127.0.0.1:4387. `npm test` uses synthetic records and never reads your own usage.

## Credits

- [ccusage](https://github.com/ccusage/ccusage) parses the logs and provides most of the price estimates.
- The interface was inspired by [Token Monitor](https://github.com/Javis603/token-monitor).
- This is an independent personal project. It is not affiliated with Anthropic, OpenAI, Google or the makers of the other products listed. Product names belong to their owners.

## License

[MIT](LICENSE). Licenses of the bundled components are in the `licenses` folder, `LICENSE` and `LICENSES.chromium.html` of the download.
