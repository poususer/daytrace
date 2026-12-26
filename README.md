# daytrace

**Local-first daily/weekly report Agent Skill & personal work ledger for multi-agent developers.**

下班前打开你顺手的 AI Agent，说一句“写日报”，**第一条回复就是可直接复制发微信/飞书的短稿**——无需先逐条核对几十条候选，不编造完成度，不把本地路径与私密记录喂给模型。

## 核心设计

- **Skill 优先，第一条回复即成稿**：`brief` 入口以只读方式拉取受预算约束、前置脱敏的极简起草包，不强制建库、不强制逐条确认；写稿、入账、登记已发三者彻底解耦。
- **零运行依赖，跨平台通吃**：纯 Node.js（`≥ 22.15`）内置 `node:sqlite` 与 `node:zlib` zstd，无需配置额外 API Key，无需 `npm install` 第三方包，支持 Windows / macOS / Linux。
- **隐私先于模型**：路径黑名单、密钥/PII 脱敏、本地路径剥离、`personal` 账本物理禁出均在进入模型上下文前完成；私密事项标题绝不泄漏到对外周报。
- **按需启用数据源 + 通用事件流**：全新账本默认只开启 **Git**（身份未知时不冒认他人提交）；Orca / Codex / WorkBuddy / Antigravity / dsh / Claude Code 全部为严格只读的可选本地适配器，通过 `sources enable` 按需开启（已有旧账本则沿用其 `config.json` 既有授权，随时可用 `sources disable` 收紧）；同时支持 `--events-file <events.jsonl>` 接入任意外部工具导出。
- **可追溯的个人工作账本（按需使用）**：需要长期沉淀决策、事后更正/回滚、登记“日报已发”跨午夜水位线、或跨日回查“之前为什么停了方案 B”时，随时使用本地 SQLite 账本与离线模板。

## 目录结构

```text
daytrace/
├── SKILL.md                 # 精简核心技能指令（首轮直接出稿 + 证据边界 + 正反示例）
├── references/              # 按需加载参考文档（sources.md / history.md / examples.md）
├── scripts/daytrace.mjs     # 统一 CLI 入口（brief / sources / note / mark-sent / report / ...）
├── src/
│   ├── core/                # brief、ledger、privacy、reporter、service、time、noise、paths
│   └── adapters/            # git（默认）+ 6 个可选只读本地适配器
├── evals/                   # 合成脱敏评测集与固定夹具（evals.json + fixtures/）
└── tests/                   # 确定性单元测试、隐私回归与 CLI 端到端测试
```

## 快速开始

### 作为 Agent Skill 使用（推荐）

将本仓库放入或软链到你的 Agent 技能目录（如 `~/.agents/skills/daytrace`、`~/.codex/skills/daytrace`、`~/.gemini/config/skills/daytrace`），之后直接说：

- “快下班了，帮我写今天发主管的微信日报，短点”
- “昨天六点半交过了，把之后的导入进展写给接班同事”
- “这周没每天记，帮我写飞书周报，顺便带一句方案 B 为什么停了”
- “记一下：下午跟产品敲定了二期边界，周一给样本”

### 在终端直接使用

```bash
# 1. 零确认、只读拉取起草材料包（不写库，严格脱敏）
node scripts/daytrace.mjs brief --audience wechat --reader general --repo "C:\path\to\repo"

# 2. 按需查看并开启其他本机 AI 工具数据源（全部只读）
node scripts/daytrace.mjs sources list
node scripts/daytrace.mjs sources enable orca

# 3. 随手补录线下会议或踩坑结论（默认私有，加 --reportable 才进入对外汇报）
node scripts/daytrace.mjs note "方案 B 大文件压测超时，已暂停" --project importer --stage explored --reportable

# 4. 发完日报登记交稿水位线（下次自动接续其后，误标可 --undo）
node scripts/daytrace.mjs mark-sent --note "微信已发"

# 5. 断网/零模型离线出稿、事后更正或跨日回查
node scripts/daytrace.mjs report --period week --audience feishu
node scripts/daytrace.mjs correct fct_xxxxxx --stage rolled_back --summary "灰度异常已回滚"
node scripts/daytrace.mjs find "超时"
```

## 运行测试

```bash
npm test
```

## 开源协议

本项目采用 **MITNC-1.0** 协议，详见 [LICENSE](./LICENSE)。
