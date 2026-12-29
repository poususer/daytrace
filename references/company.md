# daytrace 公司汇报核稿、自定义模板与安全模式

## 1. 公司出稿核稿两步契约

```bash
# 1) 只读拉取带 digest、槽位与模板上限的公司核稿包
node <SKILL_DIR>/scripts/daytrace.mjs brief --profile company --period day --audience wechat --reader general

# 2) 将模型翻译后的 { v:1, asOf, digest, items:[{ refs, object, change }] } 送入核稿排稿
node <SKILL_DIR>/scripts/daytrace.mjs compose --profile company --input - --period day --audience wechat --reader general
```

- 槽位划分（确定性结构分级）：
  - `accepted`（已验收成果）：显式 `--accept` 登记（`manual_accept_v1`）、事件流中显式 `status: "accepted"`，或 Orca `(done)` 结单备注含明确线上/公网/真机冒烟通过证据的记录；
  - `progress`（推进中）：本人代码提交、普通 `verified`（未做正式 `--accept` 登记）、会议决策与进行中事项；
  - `riskNext`（风险与下步）：`rolled_back` / `blocked` 事实或事件、以及 Git `revert:` 提交（`mustKeep: true`，程序强制必留并自动锚定 `[已回滚]` / `[风险/阻塞]` 标签）。
- 限定条件保底：已确认事实的 `qualifier` 以及非 `accepted` 卡片的限定说明，程序会在 `compose` 成稿时强制保留；`accepted` 证据卡上纯正向的线上验收结单日志仅留在 `brief` 供核对，不会强塞进给领导看的最终短句。

## 2. 显式登记人工验收（`--accept`）

仅在用户主动要求登记验收时调用，需成组提供 `--reportable --scope --version --environment`：

```bash
node <SKILL_DIR>/scripts/daytrace.mjs note "完成单笔退款核心流程验收" \
  --project orders --reportable --accept \
  --scope "单笔退款" --version "v2.4.1" --environment "线上生产环境"
```

若后续对该条事实做了普通 `correct`（未再次加 `--accept`），系统会自动撤销验收标记，防止旧验收张冠李戴到新版本。

## 3. 公司自定义汇报模板（`template/1`）

当用户提供公司报告系统的栏目表头时，映射为如下声明式 JSON（仅允许 3 个语义槽各出现一次，拒绝未知字段、多行标题以及脚本/URL/本地路径等注入载荷；用户自定义的合法中文栏目标题不做文字审查）：

```json
{
  "v": 1,
  "id": "team-week",
  "sections": [
    { "slot": "accepted", "title": "本周验收成果" },
    { "slot": "progress", "title": "推进中事项" },
    { "slot": "riskNext", "title": "风险与下周计划" }
  ],
  "maxItems": 6,
  "maxChars": 800
}
```

校验、导入与切换默认模板：

```bash
node <SKILL_DIR>/scripts/daytrace.mjs template check team-week.json
node <SKILL_DIR>/scripts/daytrace.mjs template import team-week.json
node <SKILL_DIR>/scripts/daytrace.mjs template default team-week
# 恢复内置标准三段模板
node <SKILL_DIR>/scripts/daytrace.mjs template default reset
node <SKILL_DIR>/scripts/daytrace.mjs template list
```

## 4. 覆盖预览、可选白名单与一键安全模式

```bash
# 只读预览当前窗口内能进公司汇报的项目与各槽条数（安全模式下也允许只读查看）
node <SKILL_DIR>/scripts/daytrace.mjs company coverage --period week

# 默认采用黑名单模式（excludePaths）；如需收紧为仓库白名单，可按需登记
node <SKILL_DIR>/scripts/daytrace.mjs company allow-repo "C:\work\orders"
node <SKILL_DIR>/scripts/daytrace.mjs company revoke-repo "C:\work\orders"

# 一键止损安全模式（立即暂停公司核稿、模板变更、外部起草包与个人归档写入）
node <SKILL_DIR>/scripts/daytrace.mjs mode safe
node <SKILL_DIR>/scripts/daytrace.mjs mode status
node <SKILL_DIR>/scripts/daytrace.mjs mode normal
```
