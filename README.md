# daytrace

**Local-first work ledger & daily/weekly report Agent Skill for multi-agent developers.**

下班前 1 分钟，把散落在 Git 与多款 AI 编程 Agent 里的工作痕迹，收束成你自己的长期工作账本，并一键产出可发微信/飞书的汇报稿。

## 为什么做 daytrace？

- **Skill + 零依赖本地脚本**：无需配置额外 API Key、无需安装任何 `npm` 第三方包（基于 Node.js ≥ 22.15 原生 `node:sqlite` 与 `node:zlib` zstd），跨 Windows / macOS / Linux 通吃。
- **痕迹 ≠ 事实 ≠ 汇报稿**：扫描结果只是待核候选，不替你把 `git commit` 吹成“已验收上线”；线下开会与无代码产出的探索可通过 `note` 一句话纳入。
- **单一事实源的本地账本**：数据按操作系统规范存于本机私密目录（Windows `%LOCALAPPDATA%\daytrace\`），支持 `work` / `personal` 多账本物理隔离；周报/月报直接回查确认过的事实与更正记录，拒绝层层总结失真。
- **断网/零模型可用 + 双重隐私门禁**：前置路径黑名单与密钥脱敏在脚本层物理拦截；断网时内置离线模板照样出稿，联网润色时仅向 Agent 吐出 `<3KB` 的极简脱敏材料包。

## 已内置数据源（v0.2）

| 数据源 | 读取方式 | 说明 |
|---|---|---|
| **Git 多仓库** | `git log --shortstat` + 可选工作区状态 | 支持手动配置仓库 + **从活跃 Agent 会话的 `cwd` 自动发现 `.git` 根** |
| **Orca** | 只读 `bot-items.sqlite` + `agent-session-domain.db` + `orchestration.db` | 同时采集任务级事项、Bot/工作区对话与编排子任务标题；依据 `dispatch_contexts` 精确折叠派发 Worker，同时保留其工作区路径用于 Git 自动发现 |
| **Codex** | 只读 `~/.codex/state_5.sqlite` (`threads`) | 1 条 SQL 秒出，自动过滤 Orca 子 Worker 但保留其仓库路径用于 Git 自动发现 |
| **Antigravity (反重力)** | 只读 `conversation_summaries.db`（双安装自动去重） | 自动剔除临时目录/暖机脚本/分支命名等内部工具调用 |
| **WorkBuddy / WorkBuddy AI** | 只读 `~/.workbuddy[-ai]/workbuddy.db` (`sessions`) | 双安装独立隔离识别 |
| **dsh (DeepSeek Harness)** | 按 `mtime` 预过滤 + 原生 zstd 解压 `session.v4.jsonl.zstd` | 抽取标题与当日用户意图 |
| **Claude Code** | 只读 `~/.claude/history.jsonl` | 按会话聚合并过滤路径 |

> 后续版本规划：Cursor、OpenCode、Gemini CLI 等社区适配器（所有适配器均为 `src/adapters/*.mjs` 独立小文件，欢迎 PR）。
> 若确实希望查看被折叠的 Orca 底层 Worker 会话，可在账本 `config.json` 中将对应适配器的 `includeOrchestratedWorkers` 设为 `true`。

## 快速开始

### 作为 Agent Skill 使用（推荐）

将本仓库安装或软链到你的 Agent 技能目录（如 `~/.agents/skills/daytrace` 或 `~/.codex/skills/daytrace`），之后在对话中直接说：

- “帮我写今天的日报”
- “记一下：下午跟产品对齐了二期边界，周一给样本”
- “汇总本周飞书周报”
- “查一下之前为什么暂停了方案 B”

### 直接在终端使用（零模型离线也可用）

```bash
# 1. 初始化账本（可指定黑名单目录，物理屏蔽私人项目）
node scripts/daytrace.mjs init --book work --exclude "C:\private-notes"

# 2. 扫描今天的工作线索并查看待核候选
node scripts/daytrace.mjs today

# 3. 随手补录线下开会或探索结论
node scripts/daytrace.mjs note "方案 B 大文件下仍超时，先暂停" --project importer --stage explored --reportable

# 4. 确认一条扫描候选入账
node scripts/daytrace.mjs confirm obs_xxxxxx --stage committed --qualifier "仅本地样例通过"

# 5. 生成离线日报 / 周报（wechat | feishu | personal）
node scripts/daytrace.mjs report --period day --audience wechat
node scripts/daytrace.mjs report --period week --audience feishu

# 6. 事后更正或跨日回查
node scripts/daytrace.mjs correct fct_xxxxxx --stage rolled_back --summary "已回滚导入修复，待补充大文件测试"
node scripts/daytrace.mjs find "超时"
```

## 运行测试

```bash
npm test
```

## 开源协议

本项目采用 **MITNC-1.0** 协议，详见 [LICENSE](./LICENSE)。
