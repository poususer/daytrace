---
name: daytrace
description: >-
  Local-first daily/weekly work ledger and report assistant for multi-agent developers.
  Use when the user asks to write a daily report, weekly report, standup update, log an
  offline meeting/exploration, or look up past work decisions ("写日报", "写周报", "今天做了什么",
  "记一下刚才的会", "之前为什么没用方案B", "daily report", "weekly report", "standup").
---

# daytrace — 本地工作账本与日报/周报技能

`daytrace` 用零依赖的本地脚本扫描本机 Git 仓库与多款 AI Agent（Orca / Codex / Antigravity / WorkBuddy / dsh / Claude Code）的轻量索引，自动折叠 Orca 派发子 Worker 与内部工具噪音，沉淀到本地 SQLite 工作账本，再由你（Agent）帮用户做极低摩擦的线下补录与汇报润色。

## 核心铁律（绝不违反）

1. **严禁自己满硬盘 `find` 仓库或直接打开几百 MB 的原始 AI 会话大文件**：一律调用本技能自带的 `scripts/daytrace.mjs` 脚本获取已经去噪、去重、前置隐私过滤后的候选。
2. **写给“没参加过昨天例会”的读者（删去方括号检验）**：
   - 把每条日报开头的 `[项目名]` 删掉，剩下的句子仍要让刚接手的主管 5 秒看懂“对象是谁、今天变了什么、验证到哪一步”。
   - **不同状态绝不共用同一个完成动词**（已线上验收的改动和仍在实施的安全工作必须分句陈述）。
   - **缺明确归属对象的泛称活动**（如孤立的“后端联调测试”“模块框架评估”）绝不硬塞进外发汇报，只留在仅作者可见的核对提示里问一句归属或跳过。
   - 严禁凭空编造部门归属、公司战略、节省工时或业务收益。
3. **痕迹 ≠ 事实 ≠ 汇报稿**：
   - 扫描出来的提交/会话只是「待核候选」，严禁把 `committed` 擅自夸大成“已验证/已上线/已完成”；
   - 必须完整保留限定条件（`qualifier`，如“仅本地样例通过”“方案 B 超时已暂停”）与回滚状态。
4. **绝对隐私边界**：
   - 给主管看的成稿绝不能带本地文件路径、凭据、私有项目名或私人备注；
   - 严禁把 `personal` 账本内容通过 `--format pack` 导出；个人复盘走离线 `--format text` 或 `export`。

## 标准工作流

假设本技能目录为 `<SKILL_DIR>`（运行前定位到包含 `scripts/daytrace.mjs` 的目录）。

### 1. 写日报（高频默认流程）

1. **一键采集与拉取今日视图**：
   ```bash
   node <SKILL_DIR>/scripts/daytrace.mjs today --json
   ```
   - 如尚未初始化账本，先执行 `node <SKILL_DIR>/scripts/daytrace.mjs init`。
   - 从返回的 `candidatesByProject`、`confirmedFacts`、`authorCheckItems`、`waitingItems` 整理出极简清单给用户扫一眼。

2. **极简人机协同补录（每次最多一问）**：
   - 合并问一句：“今天有线下开会、无代码产出的探索，或者哪几条归属不明/不想发给领导的要调整吗？”
   - 根据用户回复落账：
     - 确认候选：`node <SKILL_DIR>/scripts/daytrace.mjs confirm <obs_id> [--day YYYY-MM-DD] --stage <committed|explored|verified|blocked|decided|rolled_back> [--work-id <wrk_id>] [--qualifier "..."] [--next "..."]`（如需把 `previousSessionCandidates` 中的上一轮深夜收尾捎带进今日日报，显式加 `--day <今日日期>`）
     - 补录线下工作/探索：`node <SKILL_DIR>/scripts/daytrace.mjs note "<内容>" --project <名> --stage <note|explored|decided|blocked> [--work-id <wrk_id>] [--qualifier "..."] [--reportable]`
     - 忽略/彻底隐藏：`node <SKILL_DIR>/scripts/daytrace.mjs ignore <obs_id> [--tombstone]`

3. **按读者类型与范围生成汇报稿**：
   - **通读版（默认，发给不熟细节的主管）**：
     ```bash
     node <SKILL_DIR>/scripts/daytrace.mjs report --period day --audience wechat --reader general --format pack --pack-version 2
     ```
   - **交接版（发给研发同事）**：将 `--reader` 改为 `handoff`、`--audience` 改为 `feishu`。
   - **单项目精准汇报**：加 `--project <项目名或ID>`（找不到或有歧义会直接报错，绝不误发全部项目）。
   - **离线零模型出稿**：将 `--format` 改为 `text`。
   - **按需沉淀对外称呼**：仅当某内部代号反复需要解释时，在草稿旁轻问一句“以后把『XX』写成『YY』吗？（以后沿用 / 只改本次 / 跳过）”，仅选“以后沿用”时运行：
     ```bash
     node <SKILL_DIR>/scripts/daytrace.mjs context set <project> --phrase "<对外称呼短语>"
     ```
     （支持 `context disable` 从指定日停用，或 `context revoke` 全时段隐私撤回。）
   - **交完日报后登记水位线（零配置跨午夜防重/防漏）**：用户确认“这版已发/交了”时，执行：
     ```bash
     node <SKILL_DIR>/scripts/daytrace.mjs mark-sent
     ```
     下次运行 `today` 会自动接续在上次交稿时刻之后；若之前未登记过水位线，`today` 会自动按夜间睡眠空白把凌晨深夜收尾折叠到 `previousSessionCandidates`（绝不硬切 0 点，也不需要配置截止时间）。误标时可执行 `mark-sent --undo` 一键撤回。

### 2. 写周报 / 月报（直接回查事实，绝不拿日报叠日报）

```bash
node <SKILL_DIR>/scripts/daytrace.mjs report --period week --audience feishu --reader general --format pack --pack-version 2
```
- 脚本直接从账本按事项回查“期初可公开基线 → 期内进展/回滚 → 最新状态”，绝不泄露私密期初记录。

### 3. 事后更正 & 回查历史决定

- **改错/回滚**：`node <SKILL_DIR>/scripts/daytrace.mjs correct <fact_id> --summary "..." --stage rolled_back`（自动标旧受影响的历史报告）。
- **回查过去**：`node <SKILL_DIR>/scripts/daytrace.mjs find "<关键词>" --json`（默认排除已撤回事实；加 `--include-retracted` 可回看并标注）。
- **单向导出留档**：`node <SKILL_DIR>/scripts/daytrace.mjs export --period month --out worklog.md`。
