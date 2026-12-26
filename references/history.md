# daytrace 长期账本、更正、交稿水位线与离线导出

日常写日报默认走只读的 `brief`，**不写入数据库**。只有当用户明确要求“记下来 / 以后周报能查到 / 改一下之前的结论 / 我已发了 / 查一下之前为什么停了 / 离线导出”时，才使用下列命令。

## 1. 随手记线下工作或沉淀某条结论（`note`）

默认 `visibility` 为 `private`（仅本人账本可见），只有明确适合对外汇报才加 `--reportable`：

```bash
node <SKILL_DIR>/scripts/daytrace.mjs note "与产品敲定二期边界，周一给样本" \
  --project orders --stage decided --reportable

# 失败探索或踩坑（留给自己以后查，不进对外汇报）
node <SKILL_DIR>/scripts/daytrace.mjs note "方案 B 大文件压测超时，已暂停" \
  --project importer --stage explored --qualifier "仅小文件样例通过"
```

可选 `--stage`：`note` / `explored` / `committed` / `verified` / `decided` / `blocked` / `rolled_back`。

## 2. 交稿水位线（跨午夜零配置防重/防漏）

当用户确认“这版已发/交了”，登记一次交稿水位线，下次 `brief` 或 `today` 会自动从这一刻接着算（不再把昨晚交稿前的工作重复塞进今天）：

```bash
# 登记此刻为已交稿水位线
node <SKILL_DIR>/scripts/daytrace.mjs mark-sent --note "微信已发"

# 补记指定时刻的交稿水位线（例如昨晚 18:30 已发）
node <SKILL_DIR>/scripts/daytrace.mjs mark-sent --at "2026-12-25T18:30:00+08:00"

# 误标时一键撤回最近一次登记
node <SKILL_DIR>/scripts/daytrace.mjs mark-sent --undo

# 查看历史水位线
node <SKILL_DIR>/scripts/daytrace.mjs mark-sent --list
```

## 3. 事后更正、回滚与跨日回查

```bash
# 查过去为什么做过某个决定（默认不返回已撤回事实；加 --include-retracted 可回看）
node <SKILL_DIR>/scripts/daytrace.mjs find "方案B" --json

# 更正或标记回滚（自动标旧受影响的历史报告，确保周报不再沿用旧结论）
node <SKILL_DIR>/scripts/daytrace.mjs correct <fact_id> \
  --stage rolled_back --summary "对账筛选改动在灰度出现异常，已回滚"

# 彻底撤回某条误记事实
node <SKILL_DIR>/scripts/daytrace.mjs correct <fact_id> --retract
```

## 4. 项目对外称呼短语（仅在内部代号反复要解释时使用）

```bash
# 登记本人核准的对外称呼（支持按生效日演进）
node <SKILL_DIR>/scripts/daytrace.mjs context set gem-trade --phrase "对局游戏《璀璨宝石》" --from 2026-12-26

# 从某日起停用（不影响更早历史）
node <SKILL_DIR>/scripts/daytrace.mjs context disable gem-trade --from 2027-01-01

# 全时段隐私撤回（同时标旧相关历史报告）
node <SKILL_DIR>/scripts/daytrace.mjs context revoke gem-trade
```

## 5. 逐条入账、忽略与防复活（精细建账模式）

如果用户希望先把扫描到的线索落库并精细管理待核列表：

```bash
# 扫描入库并查看本地视图（注意：仅用于用户自己整理账本，不要把未脱敏的 local 视图直接拿去写对外稿）
node <SKILL_DIR>/scripts/daytrace.mjs today

# 幂等确认单条候选为正式事实（重复执行不会重复建两条；捎带昨晚收尾时加 --day <今日>）
node <SKILL_DIR>/scripts/daytrace.mjs confirm <obs_id> --stage committed --qualifier "本地单测通过"

# 忽略候选（加 --tombstone 彻底禁止未来重扫复活，brief 同样会遵守该墓碑）
node <SKILL_DIR>/scripts/daytrace.mjs ignore <obs_id> --tombstone
```

## 6. 离线零模型模板与个人导出

```bash
# 仅基于已确认事实输出离线模板（断网可用）
node <SKILL_DIR>/scripts/daytrace.mjs report --period day --audience wechat --format text
node <SKILL_DIR>/scripts/daytrace.mjs report --period week --audience feishu --format text

# 个人账本单向导出 Markdown（personal 账本禁止导出到 brief / pack / 外部受众）
node <SKILL_DIR>/scripts/daytrace.mjs export --book personal --period month --out my-worklog.md
```
