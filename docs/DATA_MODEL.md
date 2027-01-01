# 数据模型与核算约定

## 日期与时区

- 一个用量库的全部日期属于同一个时区，名称存在 metadata 的 `timezone`。新库取 Node 报告的本机时区。没有这一项但已有数据的库来自公开发布之前的私有版本，那些版本固定按 Australia/Sydney 分日，因此沿用它。采集参数、历史保护规则、周期对比和接口都读这一项。涉及已存日期时，不要直接使用电脑当前的时区。`runJson` 没有收到时区会报错，不会退回电脑的时区。
- 已存的每日数据没有时刻，不能换算，只能按新时区重新读取。每次全量采集的最后一步，`followTimezone` 比较用量库与电脑的时区。
  - 必须先按原时区正常采集。两次采集之间消失的用量和换过的模型，要靠这一步的历史保护规则记下。顺序颠倒会悄悄丢掉它们。
  - 从最早的已存日期起逐小时比较两地钟点，始终一致时只改名称，也覆盖同一时区的新旧名称。
  - 否则按新时区再完整采集一次。`changeTimezone` 在一个事务内核对并替换全部来源，任何一个来源不满足条件就都不改变。
- 有些记录只存在于看板，包括有 `historyGaps` 或状态为 `absent` 的来源，以及带 `kept` 或 `reportedPricing` 的行。有这类记录时不做第二次采集，沿用原时区，原因记为 `history`。
- 替换时还要求每条已存会话都在且各项 Token 不减少（Codex 归档移动按原规则对应），Hermes 会话的模型不变，每个来源的合计不减少。费用按新报告写入。
- 已存来源采集失败，或新时区的采集超时、核对不符时，原因记为 `source`。每次尝试都要多扫一遍，所以同一时区在一次运行中最多尝试 3 次，重新启动后重新计数。Codex 缺少已存会话时，已核对并保留的归入 `history`，无法核对的仍属于这一类。原因只保存在内存中，经 `health.timezoneIssue` 显示在界面上。
- 采集结果写入时核对时区。另一个进程已经改变该库的时区时拒绝写入，按一致性检查失败处理。
- 环境变量 `TZ` 会改变 Node 和窗口看到的时区。`CST-8` 这类写法得到无效名称，`GMT+8` 得到 ccusage 不接受的偏移。`restoreTimezone` 在启动时另起一个不带 `TZ` 的进程，取得 Windows 的时区后写回 `TZ`。失败时已有库沿用原时区，新库用 UTC，界面提示检查 `TZ`。有效的 `TZ` 予以保留。
- 两个固定版本都接受 469 个时区名称，包括 UTC、`Etc/GMT±N` 和 Windows 会报告的旧名称，例如 Asia/Calcutta。用冬夏各一天、每 15 分钟一条的合成记录核对，分日结果与 Node 一致。
- 用得越久，越可能无法切换。Claude Code 默认只在本机保留 30 天会话，在 Claude 桌面版或 Cowork 中开始或继续的会话除外（[官方说明](https://code.claude.com/docs/en/data-usage)）。清理后的用量只存在于看板，换时区时会沿用原时区。
- 已知限制：在 Claude Code 中运行且跨过午夜的 OpenCode 用量，归属会随时区变化，合计可能略少而不能切换。程序运行中更换电脑时区能否立即生效没有实测，重新启动后会按新时区处理。界面按窗口自己报告的时区判断是否与电脑一致，网页版在隐藏真实时区的浏览器里会多显示一条说明。

## DeepSeek Harness

- 只有 ccusage 20.1.0 以上能读取 DeepSeek Harness（来源编号 `dsh`），而 20.1 同时改变 Hermes 推理量、Codex 分叉会话和多项定价规则，整体升级会使已存历史变少。因此另外固定一份 **20.1.3**，npm 别名 `ccusage-newer`，只读取 `agents.js` 中标记 `newer` 的来源。其他来源的程序、命令和口径没有改动。
- 每次采集在合并报告之后运行 `dsh daily` 和 `dsh session`。该版本的单来源命令不支持 `--sections`，两份报告各自加载，会话与每日合计对不上时只重读这一个来源一次。`normalizeFocused` 把它们转换为合并报告的结构，经过同样的检查。`capture` 返回的 sourceTotals 只覆盖合并报告。
- 这份程序缺失、版本不符、超时或报错时，其他来源的结果不变，最多等到命令超时。只要本机有它的已存记录、这次读到的用量、读取警告、`~/.dsh` 目录或 `DSH_HOME` 设置，就把 DeepSeek Harness 标为采集异常，否则不显示。
- 合并报告失败后的逐个扫描，只有全部失败时才算 ccusage 自身的问题。部分来源读不了而其余为空时，按来源标记，不影响 DeepSeek Harness。
- 20.1 默认在每个 UTC 日发送一次匿名使用统计。`execute` 对两个版本都设置 `CCUSAGE_TELEMETRY_DISABLED=1` 和 `DO_NOT_TRACK=1`，采集另带 `--offline`。`LOG_LEVEL` 固定为空，否则用户设为 0 时警告会消失，不完整的报告会被当成完整。依据是[官方说明](https://github.com/ccusage/ccusage/blob/v20.1.3/docs/guide/telemetry.md)和同版本源码。
- DeepSeek Harness 每次写入追加一个 zstd 帧。程序异常退出会留下残帧，它自己[到该会话下次写入时才截掉](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-07-19-zstandard-jsonl-session-logs.md)，ccusage 会一直警告。损坏的内容不会自己恢复，所以警告全部属于内容损坏（`invalid data`、`invalid timestamp`）时采用其余记录，在 source_state 的 `damaged` 记下日志份数。`unreadable`、`read interrupted` 及无法识别的警告可能是暂时的，仍按原规则拒收并保留上次记录。其他来源遇到任何警告仍会拒收。
  - 有损坏时再用 `--debug` 查一次原因，原因文本含路径，只在内存中判断。列出的全部是末尾没写完，状态保持 ok。否则可能漏计，例如日志换成了新格式，状态为 partial，合计标为不完整。ccusage 最多列出 5 份，超过时按 partial 处理。
  - 一条用量都没读到时，末尾没写完的日志按没有记录处理，其他损坏按采集异常处理。
  - 有损坏日志时，`--accept-decreases` 对该来源不生效，包括只剩损坏日志而读不到用量的情况，以免清掉已经无法重新读取的用量。
  - 已知偏差：分叉日志恰好在两个继承标记之间断开时，父会话的用量会重复计入。同一会话在两次采集之间先损坏又恢复并增长时，可能多计。两者都需要磁盘损坏这类少见情况。
- 字段、去重和分叉规则见[同版本适配器说明](https://github.com/ccusage/ccusage/blob/v20.1.3/rust/adapters/dsh/README.md)。输入不含缓存，四类用量互不重叠，来源总数更大时差额计入额外量。每次请求自带时间，所以不标记 `byStart` 或 `redates`，被清理或删除的会话按下节规则保留。会话报告没有最后活动时间，显示「未提供」。
- 费用是估算。DeepSeek 官方渠道按峰谷价，其他渠道按该渠道的模型价，没有价格的模型标为未定价。`estimatedPricing` 表示按同一模型最接近的付费价估算，存为 isFallback，界面显示「回退估算」。

## 来源检测

- `backend/app/agents.js` 是唯一的来源清单，与固定版本 ccusage 的子命令对应，测试会在两者不一致时失败。监视器、来源状态、自检和卡片链接显示 source_state 中已有的来源，没有任何来源时用「本机采集」说明结果。
- ccusage 的合并报告在任一来源读取失败时整体退出，也可能只给出警告而不说明是谁。遇到这两种情况，采集器把其他来源的目录变量指向临时空目录，逐个来源单独扫描。能读取的照常更新，读不了的单独标记。超时和程序缺失仍按整体失败处理。OpenCode 的用量要扣除 Claude 已计入的部分，因此始终与 Claude 一起扫描。
- 统一报告里某个来源的行无法通过检查时，只排除该来源。全部来源都可用时才核对跨来源合计。
- 除 Claude、Codex 和 Hermes 外，其他 Agent 的报告只反映仍在磁盘上的记录，而自动清理、删除会话和撤销对话都会去掉确实发生过的用量。因此已存历史等于新报告加上已经消失的用量。每次完整采集都由 `history-recovery.js` 的 keepVanished 重新计算，不会因为用量变少而停止更新。
  - 消失的部分按日期和模型存在 daily_models 行的 `kept`，推理等只有每日合计的额外量存在 daily_agents 行的 `kept`。整行减去 `kept` 就是上次报告的值。会话被撤销的部分存在 sessions 行的 `kept`，整个消失的会话标记 `cleared`，仍显示在会话列表。
  - 消失量先由会话得出，不再返回的会话计全部，变少的会话只计减少量，再定位到变少的日期和模型。记录自带时间的来源，某天变少就说明有记录被去掉，即使同一会话之后又有新用量，也全部保留。同一天内只是从一个模型移到另一个模型时不保留，例如 Goose 会话更换模型后，整段用量都会改记到新模型。
  - 以下情况说明用量可能改记到另一天，保留量以会话的消失量为限，避免两天都计入：来源在 `agents.js` 中标记 `redates`，已经结束的日期又出现增长，或少掉的量恰好等于某个仍在的会话的全部用量。
  - 消失量没有体现为某天变少时，说明被仍在增长的日期里的新用量盖住，记到那一天，且不超过那天原有的用量。若消失的会话在上次采集前一天或更早就已结束，那些日期不会再增长，说明用量改由另一个会话计入，例如它的分叉，此时不重复保留。
  - 会话重新出现时取回保留量，整个会话短暂读不到不会重复计入。逐一核对过这 16 个适配器的源码，会话编号来自数据库主键或固定的文件名，正常使用不会改变。编号改变而用量相同时仍认作同一会话。若换编号的同时又有新用量，或已清理的会话换了编号重新出现，可能重复计入。
  - 来源状态保持正常，详情说明有多少天含有该工具不再报告的用量，存为 source_state 的 keptDays。无法归到单一模型的保留量列为「未分配（已清理会话）」。
  - 已知偏差：两次采集之间同一会话既撤销又继续使用时，报告中看不出被撤销的部分，最多少算这段时间的新用量。OpenCode、Pi 等工具的会话分叉后，当天又删除原会话时，复制的部分会重复计入。来源短暂读不到且多个会话同时变化时，个别用量可能归到相邻日期。从未读到过的旧会话首次出现，同时又有别的会话消失时，可能少算。另有两种少见的重复：一个会话由多个文件组成，其中一部分短暂读不到；记录缺少时间而改用文件时间的来源，多个会话同时改期。
- 这些来源整体没有返回记录时状态为 absent，已存用量保留，不更新上次成功时间。ccusage 打不开某些数据库时同样返回空结果且没有警告，无法与卸载区分。因此上次成功采集在 7 天以内时，合计仍显示为不完整，超过 7 天才视为不再使用。从未产生记录的来源直接移除。
- 归日口径随来源而不同。Hermes、Goose 和 Codebuff 按会话开始日，其中 Codebuff 的[官方程序](https://github.com/CodebuffAI/codebuff/blob/main/cli/src/utils/helpers.ts)只写入时刻，不写入日期。Droid 只提供会话累计量，整个会话计入同一天。Copilot 默认在会话结束时写入 Token，并计入当天。
- OpenCode 通过 Claude Agent 产生的用量由 Claude 计入。ccusage 在每日部分按日期匹配，在会话部分按会话匹配，跨午夜的轮次会留在 OpenCode 的每日用量中，与 Claude 次日的记录重复。因此只有 OpenCode 允许每日合计大于会话合计，否则会一直无法更新。Claude 日志被清理后，ccusage 会改在 OpenCode 中报告这部分，而看板仍保留 Claude 的历史，两处可能重复。只影响使用该方式的 OpenCode。
- 同一天有多个模型且来源另报推理等额外量时，无法拆分到模型。模型的原始总数为 null，界面以「≥」显示四类已知用量之和，每日和来源合计仍精确。
- 20.0.50 对 Qwen Code 的缓存读取重复计数，推理量也可能重复，上游在 20.1.0 修正。报告中没有可用于还原的字段，因此保留来源值并在界面标明偏高。
- 20.1.x 还改变了 Hermes 推理量、Codex 分叉会话和多项定价规则。把这些来源升级过去会使已保存的历史变少，需要单独的核对与迁移，不能只改版本号。

## 官网参考费用

- `backend/app/official-pricing.js` 内置 [OpenAI 价表](https://developers.openai.com/api/docs/pricing.md) 2026-12-15 核对的 11 个模型。仅对来源明确标记缺价、金额为零且能确定模型和用量的分项估算。按精确名称匹配，另支持 [Hermes 的 10 个 -900k 选择器别名](https://github.com/NousResearch/hermes-agent/blob/main/agent/model_metadata.py)。界面保留别名。新型号或未核实的名称继续显示未知。
- 估算美元金额等于输入、输出、缓存读取、缓存创建四项的 Token 量分别乘以对应的每百万 Token 单价，再合计除以一百万。Hermes 的额外推理量按输出价计算，Codex 输出已含推理量。沿用来源组件，不重复扣缓存。无法从累计量识别逐请求上下文长度、服务速度和缓存时长，统一用 Standard 短上下文及 30 分钟写入价。历史用量也按当前价表估算。价表随程序更新，不查询账户或联网同步。
- SQLite 原价和缺价标记保留。多模型缺价会话在下一次成功采集时额外保留已核对的模型用量及费用分项 pricingParts，不保存原始对话。已有正数金额的分项不重估。Hermes 同日同模型混合金额按会话拆分核对。模型切换时累计金额为正不再补算旧基线，累计金额为零时只估可确认的基线，新增量继续标为未分配。
- 查询时按模型日或会话独立计算。API 原有 totalCost 和缺价字段不变。有估算时附加 reference，其中 officialUsd 是补入部分，totalCost 是含补算的参考金额，models 是使用的基础模型，pricingUncertain 和 unpricedModels 表示仍未解决的缺价。周期差额仅在两期均可比且补价后无缺口时提供 referenceCost。各视图按未舍入值汇总和排序，前端只在展示时舍入。

## Hermes 模型变更

全量扫描中，先核对前后两份报告的会话、开始日、模型和费用。对于此前没有拆分的会话，如果编号、开始日、四项 Token 和原始总数完全相同，只有模型归属及定价信息变化，沿用已保存的模型和费用。正数费用标记 isFallback。没有缺失或其他争议时，来源可恢复正常，不生成零用量的未分配行。

会话已经增长时，仍按第一次模型切换前的基线计算未分配增量。若新模型明确缺价且上报零费用、基线费用为正数，保留基线金额，增量费用标为未知，来源显示历史待核对。保留原费用时，sessions 的 reportedPricing 单独存本次模型、金额和缺价、回退标记。日费用按受影响会话的金额差逐条校正，原始报告不修改。Token 减少、日期移动或无法对账时继续保护旧数据。

无旧库时只能依据当前扫描建立首份快照。

## 来源与版本

主来源为 ccusage **20.0.50** normalized JSON。所有采集使用 `--json --offline --timezone <用量库的时区> --config <project>/ccusage.config.json`；不重写供应商日志解析器。采集时记录版本、尝试时间、成功时间及每源状态。

Codex 的 `.jsonl.zst` 压缩历史由 ccusage 读取，20.0.24 及更早版本读不了。ccusage 负责内存流式解码、plain 优先、active/archive 去重与稳定会话身份。应用不修改原日志或将解压副本写入磁盘，不放宽减少保护。费用为估算或记录值。

统一命令：`daily --sections daily,monthly,session --by-agent`，root 字段为 daily/monthly/session/totals。monthly 数据用于探测，没有独立存储，以免重复计入。daily family 和 session family 由 ccusage 分别加载，并非原子快照；完整历史的会话/每日量会校验，不一致重试一次后保留旧来源。

## 字段映射

| 原始字段 | 标准字段 / 处理 |
| --- | --- |
| daily[].period | date，按用量库的时区，YYYY-MM-DD |
| daily[].agents[].agent | agent，动态字符串，不硬编码来源枚举 |
| modelBreakdowns[].modelName | model |
| inputTokens / outputTokens | 原样保留整数 |
| cacheReadTokens / cacheCreationTokens | 分开保留整数，不合并到 input |
| totalTokens | 原始来源总数，不用四类和覆盖 |
| totalCost / modelBreakdowns[].cost | totalCost，USD 浮点，来源值 |
| modelBreakdowns[].missingPricing | unpricedModels 与 pricingUncertain |
| totals.unpricedModels | 与逐模型缺价标记交叉核对；无法归属则拒绝接受 |
| session[].agent + period | agent + id，会话唯一身份 |
| session[].metadata.lastActivity | lastActivity，原始时间戳；缺失为 null |
| metadata.reasoningOutputTokens | 保留会话参考元数据；不加到 output 或 raw |
| Codex focused daily[].models[name].isFallback | 保留每个日/模型的 isFallback |
| Codex focused daily[].models[name].totalTokens | 补全精确模型原始量 |
| Hermes bounded sessions[].totalTokens | 精确补全当日每模型原始量；只接受单模型会话 |

仅保存白名单字段。focused 中的 directory、projectPath、sessionFile 等绝对源路径不保存；没有正文、账号、prompt、API key、认证信息。Codex 原始 session ID 本身可能是相对 rollout 路径，作为来源身份保留。

Hermes session ID 不含可靠日期语义，不解析它猜时间。`startDate` 来自显式同一天 since/until 返回的成员关系；lastActivity 仍为 null。

## 派生指标

```text
componentTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens
freshTokens = inputTokens + outputTokens
cacheTokens = cacheReadTokens + cacheCreationTokens
extraTokens = raw totalTokens - componentTokens
cacheShare = cacheTokens / raw totalTokens   (零总量时为 null)
```

所有计数必须为非负、JavaScript 安全整数；缺少必需字段、字符串伪装数字、非有限值、越界合计或 raw 小于组件和均拒绝导入并保留旧快照。不能把未知字段默认为 0。

Codex inputTokens 已经扣除 cached input 和 cache creation；再次扣除会低估。Codex reasoningOutputTokens 是 output 的子集。Hermes adapter 则把 reasoning 作为 extra_total_tokens 纳入 raw，其 input/cache 字段直接来自数据库；历史组件互斥性未获得保证。fresh 是明确的 ccusage 派生口径，而非对所有 agent 实际全新输入的额外保证。

统一模型 breakdown 无 totalTokens，先在父行无 residual 时使用组件和，单模型时可沿用父 raw。多模型 residual 无法直接分配：Codex 从 focused 模型记录补全；Hermes 用每个有数据日的 focused session 集合补全，并核对所有组件、cost、raw 和 session 身份。若未来 agent 无可靠补全方法，模型 raw/extra/cacheShare 保留 null，显示不可归属；不按比例分配，也不声称是零。每日/agent raw 仍可保留。

## 费用

**原始费用**为 ccusage 的 USD 估算或记录值。Hermes 优先正数 actual_cost_usd，然后按 adapter 规则使用 estimated/定价计算；输出缺少金额来源 provenance，应用不臆测。Codex speed/tier 与 fallback 由 ccusage 负责，isFallback 保留可见。

missingPricing=true 标记缺价。源码的缺价 cost=0 原样保留以便对账，同时保存状态；补价后，界面将纯未知显示“未知”、部分有价显示“金额 + 未知”。任何有 token 而 cost=0 且没有明确价格证据的模型也保守标 pricingUncertain。费用曲线不把完全缺价画成免费用量。真实 0 token 的空范围则可显示 $0。

费用合计对账允许浮点误差 **1e-6 USD**；token 对账必须逐整数相等。不把等价费用换算成其他货币、不推断订阅额度、不用此估算推断支付义务。

## SQLite

| 表 | 主键 | 粒度 |
| --- | --- | --- |
| daily_agents | date, agent | 每日每来源原始合计 |
| daily_models | date, agent, model | 每日每来源每模型 |
| sessions | agent, id | 完整历史会话 |
| source_state | agent | 来源状态、上次成功时间 |
| metadata | key | 总采集状态、版本和时间，日期所用的时区 |

维度列用于参数化 SQL 过滤与索引；payload 保存经过白名单正常化的 JSON 指标。这是对模型元数据有弹性的本地 schema，并非存储 raw reports。WAL + busy_timeout=5000，写事务使用 BEGIN IMMEDIATE。

数据不跨维度重复求和：KPI 默认从 daily_agents 计算，模型筛选时从 daily_models 计算；会话永不加入日级总量。没有模型筛选时，模型表与 Agent raw 的精确对齐由采集/验证保证。

## 幂等与错误恢复

以来源为事务边界：先验证完整快照，再替换该源 daily_agents/daily_models/sessions，提交后才更新成功状态。确定性复合主键拒绝重复；同快照再导入仍只保留一份。删除的是本地派生表中的该源旧快照，不是 AI 日志或数据库。事务失败回滚。

Claude、Codex 和 Hermes 默认拒绝已保存的每日或会话记录消失、token 减少，以防 Hermes 静默读取失败。其他 Agent 按「来源检测」的规则保留已消失的用量并继续更新。正常更正可经操作者查明后用 `--accept-decreases` 接受。其余来源可继续刷新，混合新旧快照会通过每源状态明示。统一命令因某个来源失败时逐个来源重新扫描，见「来源检测」。

任意源首次被 ccusage 静默遗漏无法仅从 JSON 证明；不把未检测到的来源描述为健康。未来完全新的 adapter residual 不随意解释为 reasoning。所有 source 错误对 UI 使用安全文字，不回传可能含私有路径的子进程 stdout/stderr。

Codex 会话优先按原编号匹配。旧编号缺失时，完整 rollout 文件名（包含生成时间和 UUID）必须在新旧快照中各自唯一，且仅允许在 `YYYY/MM/DD/文件名` 和扁平 `文件名` 之间对应。对齐后仍逐项检查会话 Token，保留 SQLite 中的旧编号并写入本次采集数值。关联有歧义或任一 Token 字段减少时，保留该来源之前的完整快照。完整采集发现确实缺少的会话时，按「Codex 缺失的会话」核对，不能解释的减少仍保留原快照。

Claude 和 Hermes 的完整扫描若只缺已保存的会话，可在同一事务中保留历史并导入经核对的部分。Claude 保留截止缺失会话最后活动日的日及模型记录，只有旧分区的缺口与保留会话用量一致、且没有新增历史用量或疑似完全相同的会话副本时才合并。Hermes 使用已核对的会话开始日和单模型归属。缺口当天出现陌生会话编号，或另一天有疑似等量副本时，先保留该日已保存的数据，其余可核实日期可继续更新。恢复过程检查完整报告、逐日与逐模型合计、会话合计及所有已保存的 Token 字段，不能核对的结果仍回滚。按日期缩窄的采集继续使用原来的严格保护，其余来源见「来源检测」。

部分更新保留缺失会话及相关日期提示，报告恢复完整后清除。日期和会话数量在本机自检和卡片显示，可复制的脱敏摘要仍使用固定原因。刷新与「自检与修复」共用该逻辑。合并依据是来源提供的汇总与会话身份，发生多项变化的任意重放无法从汇总数据完全识别。

### 会话的历史核对

- Claude 同一编号的累计值变小时，需要它的最后活动时间确实向前推进，同时出现唯一的新编号，模型集合相同，最后活动时间在旧活动日内且不早于旧时间，各项 Token 足以覆盖旧记录。该条件只支持核验日用量，不证明编号对应。以往缺失会话的边界核对、每日及每日模型的非减少检查、费用与各项 Token 的全量对账仍适用。
- 存在上述争议时，保留 sessions 表中的 Claude 原快照，另存一份与日用量一致的会话视图到 metadata.claudeSessionReview，界面只展示这份视图，不与原快照相加。后续对比以该视图为基础，未解决前再次变少会停止更新。报告重新覆盖两份记录并通过校验后恢复常规存储。对争议期间的单个会话不能保证数值不变。
- Hermes 按会话编号逐条核对范围报告和统一报告的模型、开始日和计数。模型名变化且同一会话的日期不变、数值可核对时，记录首次切换前的 modelBaseline。保留原模型用量，当前累计量减去基线的增量归入「未分配（模型变更）」，定价标为不完整。每次重新计算增量，切换后的模型名不能还原历史分布。新编号与缺失会话各项 Token 相同时，即使模型不同也暂缓接纳候选日，可能延迟显示真实用量。
- 部分更新状态仍显示为 partial，详情说明历史待核对。周期对比不计算这些来源的差额，趋势图也不将未见记录的日期补成零。自检复制的摘要不含会话编号、模型和缺口日期。

### Codex 缺失的会话

- 只在完整采集时尝试保留缺失会话。先按归档规则把移动的会话对齐到已存编号，再查确实缺少的会话。相同 rollout UUID 在对齐后仍有不同路径、已知会话任一 Token 字段减少、整个来源缺失或当前报告不自洽时，保留原快照。新编号各项用量和旧会话相同，或可能覆盖同一时段同一模型的旧用量时也暂停。
- 只对单模型、单日证据一致的缺失会话逐条补回。用 [UUIDv7 的时间字段](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7)与文件名日期交叉核对，还要求目录日期（如有）相符，最后活动不早于编号生成时间，且按用量库时区归入同一天。编号时间本身不能证明所有事件的日期。
- 每个缺口日及模型都要求「新报告 + 缺失会话 − 原快照」等于其他可归到该日该模型的会话净增长。逐项比较输入、输出、缓存读取、缓存创建、原始总量和来源费用。用量、缺价和回退标记取自已存会话。模型的推理量仅补元数据，已包含在输出中。
- 跨日、多模型或日期证据不足时，只允许保留直到最后缺失活动日的整段历史。该段的每个日与模型在报告中都不得有新增量，缺口总计必须和缺失会话完全对上，其后沿用新报告。任何一种合并都要验证前后日、模型、会话各项不减少，以及每日模型合计、完整会话合计和日合计一致。
- 每次从本次全量报告和仍缺失的已存会话重新计算，不向旧合计累加。重新出现的会话按原编号或唯一归档对应处理，核对通过后解除提示。
- 限制：汇总无法识别全部换号、拆分、跨模型重放或分叉复制。多个缺口和跨日增长同时发生时也可能无法证明归属，此时保守拒收。看板只保留用量，无法借此恢复对话内容。
- 限制：费用也必须对上。缺口解除前，如果 ccusage 对旧用量的估价变了，例如切换 Codex 的速度档或更换价格表，可能拒收新报告，已存数据不受影响。同一 rollout UUID 出现在两个路径且内容不同时，新建的用量库也会拒收。

## 日期与会话范围

报表和前端预设都使用用量库的时区，按 IANA 规则处理夏令时，见「日期与时区」。since/until 是包含首尾日的日历日期，不使用浏览器的时区，也不把“近 7 天”误做 168 小时窗口。

Codex/Claude daily 按来源事件归日；Hermes 按 session.started_at 将整个累计会话归日。为了捕获旧会话增长，目前每次刷新读取全历史，UI 筛选则只读持久化数据。

会话 API/表一律**完整历史**；日期筛选不生效，并返回 sessionScope。Agent 精确过滤；model 只按会话 modelsUsed 成员过滤，不把整段多模型会话误标成一个模型的专属量。最后活动为来源报告值，不作为统一时间裁剪依据。

## 来源状态与诊断

浮窗通过本机 `/api/source-details` 查询已检测到的来源状态，独立于用量所选期间。上次成功时间取自各来源自己的 `lastSuccess`。超过 15 分钟未成功采集会标为待更新。未成功采集过的来源没有成功时间或时长。

脱敏摘要使用固定来源名、状态、原因分类、经过验证的时间和已验证的采集器版本。无法归类的异常显示通用原因。摘要不含原始错误、路径、会话标识或用量数值。最近尝试指整个看板的采集尝试。桌面复制时重新生成摘要，并与用户当前看到的摘要标识核对。

「自检与修复」先对 SQLite 执行快速只读检查，再使用同一个采集器和事务规则重新扫描。对于超时、采集器读入报告警告、一致性检查失败或 Codex 历史未对上，自检可额外重试一轮。历史减少和消失保护继续生效，定时采集的重试策略不受影响。检查阶段无法读取数据库或发现结构异常时，该次自检停止采集。结果包含脱敏的逐来源状态、原因、时间和 Codex 历史核对结果，保存在运行实例内存。重复点击复用正在运行的同一次自检。

Codex 历史核对结果分为 `retained`（已保留缺失会话）、`restored`（此前的缺口已解除）、`verified`（正常）和 `protected`（仍无法核对，沿用上次快照）。前三种的 `addedTokens` 是整次自检前后已入库的 Codex 每日原始总量之差，含重试，不受页面筛选影响。`retainedTokens` 是末轮仍缺少的已存会话的原始总量。首轮新录入的会话如果恰在末轮消失，两项会有交集，不能相加。复制的诊断摘要不含缺口日期、会话数或 Token 数。

## 周期对比

以服务端按用量库时区计算的当天为基准。最近一期为今天往前第 7 日至昨日，前一期为今天往前第 14 日至第 8 日，首尾日均计入。对比使用同一份 SQLite 读取快照里的 `daily_agents` 和 `source_state`，显示所有来源，不应用主看板筛选。Hermes 仍按会话开始日归属。

健康来源当期没有本地行时显示零并标记无记录。来源异常、未检测到或快照待更新时，已有期间数值可见，缺失期间和差额保持未知。超过 15 分钟未成功写入的快照标记为待更新。采集起点随各来源的快照一并保存，失败时保留原起点。采集在今日午夜前开始，或无法确认其起点时，即使今日写入也暂不比较。旧数据库可参考总采集状态的时间，待下次成功采集写入逐源起点。

差额为最近一期减前一期。任一期费用不完整时显示已知部分及未知标记，费用差额暂不可比。回退估算单独标记。

## 核对依据

`npm test` 把电脑时区固定为悉尼，`tests/timezone.test.js` 另测其他时区和更换时区。合成 ccusage 日志边界包含悉尼午夜前后、夏令时切换与切换后的午夜，另含 active/archive 相同相对文件优先 active 与 archive-only 输入。`npm run validate` 将捕获的真实全历史导入临时内存库，对比原始 totals、模型/agent 汇总、重复导入、缺价，并用截至昨日的独立命令核对日汇总，避免活跃日志持续增长导致假差异。

参考 [ccusage v20.0.50 源码](https://github.com/ccusage/ccusage/tree/v20.0.50/rust)。若修改采集逻辑，必须重新进行真实输出核验，不能只改一份合成 fixture 让测试通过。`validate.js --previous-db <path>` 只读读取旧库的派生表并在内存中导入新来源，验证既有每日及会话记录未消失/减少；报告不包含会话 ID。

ccusage 的 Codex `--since` 会漏掉“目录日期旧、mtime 早于边界，但事件实际属于目标日期”的文件，用合成记录在 20.0.24 和 20.0.50 上都能复现。程序因此全量读取，再用 SQLite 筛选；对账以独立完整扫描的日桶为准，同时在验证报告中单独记录 bounded CLI 差异，不将其掩盖为应用数字相等。
