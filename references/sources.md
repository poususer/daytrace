# daytrace 数据源与通用事件流（按需启用）

`daytrace` 的新账本默认只启用 **Git**（最通用、最可验证的产出证据），不会在首次写日报时擅自扫遍你本机其他 AI 工具的私有数据库；已有的旧账本会保留其 `config.json` 里的既有授权，随时可用 `sources disable <id|all>` 收紧。你可以按自己的实际使用习惯显式开启可选本地数据源，或直接喂入一份标准 JSONL 事件文件。

## 1. 查看与开关本地数据源

```bash
# 查看当前账本已开启与本机检测到的可选数据源
node <SKILL_DIR>/scripts/daytrace.mjs sources list

# 按需开启（可选值：git, orca, codex, workbuddy, antigravity, dsh, claude-code, all）
node <SKILL_DIR>/scripts/daytrace.mjs sources enable orca
node <SKILL_DIR>/scripts/daytrace.mjs sources enable codex

# 关闭某个数据源
node <SKILL_DIR>/scripts/daytrace.mjs sources disable claude-code

# 初始化新账本时一步到位开启并添加仓库/排除目录
node <SKILL_DIR>/scripts/daytrace.mjs init --book work --repo "C:\path\to\repo" --exclude "C:\private" --enable orca,codex
```

临时只在本次起草时指定数据源（不修改配置文件）：

```bash
node <SKILL_DIR>/scripts/daytrace.mjs brief --sources git,orca --repo "C:\path\to\repo"
```

## 2. 内置可选数据源一览（全部严格只读）

| ID | 读取来源 | 特点 |
|---|---|---|
| `git` | `git log --shortstat` + 工作区状态 | 默认开启；无配置身份时标 `actor: "unknown"`，不冒认他人提交 |
| `orca` | `bot-items.sqlite` / `agent-session-domain.db` / `orchestration.db` | 自动折叠派发子 Worker，但保留其工作区路径用于 Git 仓库发现 |
| `codex` | `~/.codex/state_5.sqlite` | 折叠 Orca 派发子 Worker |
| `workbuddy` | `~/.workbuddy[-ai]/workbuddy.db` | 兼容双安装目录 |
| `antigravity` | `~/.gemini/antigravity[-cli]/conversation_summaries.db` | 自动剔除内部暖机/工具噪音 |
| `dsh` | `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` | 原生 zstd 解压，单文件损坏自动隔离不崩盘 |
| `claude-code` | `~/.claude/history.jsonl` | 按会话聚合标题 |

如果某个数据源发生锁库、权限不足或表结构变更，`brief` 只会隔离该来源并在 `gaps` 里记录缺口码（如 `LOCKED` / `CORRUPT` / `DENIED`），其余数据源照常出稿。

## 3. 通用 JSONL 事件流（`--events-file`）

任何其他工具（Cursor、OpenCode、日程导出脚本、工单系统导出）都可以产出一份 UTF-8 JSONL 文件传给 `brief --events-file <path>`，无需为每个工具写专属适配器：

```json
{"time":"2026-12-26T10:30:00+08:00","id":"ev-1","project":"orders","actor":"self","kind":"meeting","label":"与产品对齐二期范围，周一由产品补样本","visibility":"reportable"}
{"time":"2026-12-26T14:00:00+08:00","id":"ev-2","project":"orders","actor":"self","kind":"private.note","label":"私密薪资讨论","visibility":"private"}
```

- `visibility` 为 `private` / `secret` / `personal` 的行会在进入模型前被物理丢弃。
- `projectRoot` 若命中账本 `excludePaths` 黑名单，也会被物理丢弃；文本内的本地路径、凭据和常见 PII 会自动脱敏。
- `actor` 仅接受 `self` / `other`，缺省或未知一律标 `unknown`。
