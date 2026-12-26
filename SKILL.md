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
2. **痕迹 ≠ 事实 ≠ 汇报稿**：
   - 扫描出来的提交/会话只是「待核候选」，严禁把 `committed` 擅自夸大成“已验证/已上线/已完成”；
   - 必须保留用户的限定条件（`qualifier`，如“仅本地样例通过”“方案 B 超时已暂停”）与回滚状态。
3. **绝对隐私边界**：
   - 给主管看的成稿绝不能带本地文件路径、凭据、私有项目名（优先用项目别名）或未获同意的私人备注；
   - 如果用户不想把某项目送入模型润色，直接走 `report --format text` 离线模板即可。

## 标准工作流

假设本技能目录为 `<SKILL_DIR>`（运行前定位到包含 `scripts/daytrace.mjs` 的目录）。

### 1. 写日报（高频默认流程）

1. **一键采集与拉取今日视图（1 秒完成）**：
   ```bash
   node <SKILL_DIR>/scripts/daytrace.mjs today --json
   ```
   - 如尚未初始化账本，先执行 `node <SKILL_DIR>/scripts/daytrace.mjs init`。
   - 从返回的 `candidatesByProject`、`confirmedFacts`、`waitingItems` 整理出一份**极简清单**给用户扫一眼。

2. **一句话人机协同补录（降低回忆摩擦）**：
   - 简洁问用户一句：“今天有线下开会、无代码产出的探索、或者哪条不想发给领导的要调整吗？”
   - 根据用户回复：
     - 确认候选入账：`node <SKILL_DIR>/scripts/daytrace.mjs confirm <obs_id> --stage <committed|explored|verified|blocked|decided|rolled_back> [--qualifier "..."] [--next "..."]`
     - 随手补录线下工作/探索：`node <SKILL_DIR>/scripts/daytrace.mjs note "<内容>" --project <名> --stage <note|explored|decided|blocked> [--qualifier "..."] [--reportable]`
     - 忽略/彻底隐藏：`node <SKILL_DIR>/scripts/daytrace.mjs ignore <obs_id> [--tombstone]`

3. **生成汇报稿（微信极简版 / 飞书结构化版）**：
   - 先拉取极简脱敏材料包（只含已确认的 `reportable` 事实，无路径无私密备注）：
     ```bash
     node <SKILL_DIR>/scripts/daytrace.mjs report --period day --audience wechat --format pack
     ```
     （飞书把 `--audience` 改为 `feishu`；离线纯模板用 `--format text`。）
   - 严格基于材料包里的 `facts` 和 `constraints` 润色输出，直接给用户一键复制发微信/飞书，**绝不代用户自动发送**。

### 2. 写周报 / 月报（直接回查事实，绝不拿日报叠日报）

```bash
node <SKILL_DIR>/scripts/daytrace.mjs report --period week --audience feishu --format pack
```
- 脚本直接从账本按事项回查“期初基线 → 期内关键进展/回滚 → 最新状态”，即便某几天没写日报也能准确汇总。

### 3. 事后更正 & 回查历史决定

- **改错/回滚**：`node <SKILL_DIR>/scripts/daytrace.mjs correct <fact_id> --summary "..." --stage rolled_back`（自动标记受影响的旧报告）。
- **回查过去**：`node <SKILL_DIR>/scripts/daytrace.mjs find "<关键词>" --json`（帮用户秒找“上个月为什么没上方案 B”）。
- **单向导出留档**：`node <SKILL_DIR>/scripts/daytrace.mjs export --period month --out worklog.md`。
