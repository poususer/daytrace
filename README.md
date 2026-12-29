# daytrace

**Local-first dual-purpose Agent Skill: plain-language company reports + protected weekly/monthly personal work archives.**

同一份本地工作记录，服务两个彻底隔离的目标：
1. **给公司 / 领导的汇报系统**：一轮直出「已验收成果 / 推进中 / 风险与下步」三段短稿；由模型负责把技术记录翻译成“没参加昨天例会的领导 5 秒看懂的大白话”，由程序守住确定性硬边界（权限与账本隔离、槽位与引用校验、提交前缀/内部编号/源码路径拦截、回滚与限定条件保底）。
2. **个人工作内容文件沉淀**：按周 / 月生成整洁、可直接用编辑器或 Obsidian 翻阅的本地 Markdown 档案，完整保留技术细节、决策理由、踩坑与未入账线索，并严守“手改不覆盖、冲突另存候选”。

## 核心特性

- **零运行依赖，跨平台通吃**：纯 Node.js（`≥ 22.15`）内置 `node:sqlite` 与 `node:zlib` zstd，无需安装任何第三方 `npm` 包，支持 Windows / macOS / Linux。
- **模型主语义 + 程序守硬边界**：`brief --profile company` 产出带摘要指纹、槽位分级、多项目公平轮询与模板上限的精简脱敏包；`compose --profile company` 强制校验引用、摘要新鲜度、槽位合并兼容性、提交前缀/内部编号/源码路径泄露，并自动锚定 `[已回滚]` / `[风险/阻塞]` 与必留限定条件，最多改写一次否则回退安全保守稿。
- **支持自定义公司汇报模板**：提供声明式 `template/1` 校验与导入，按公司栏目名灵活换壳，同时锁死语义槽与字数上限，拒绝未知字段与脚本/URL/路径注入。
- **个人周/月受保护档案**：`archive write --dir <目录> --period week|month` 严格本地执行、不经过模型，且不擅自往系统隐藏目录默认落盘；相同内容重跑返回 `unchanged` 零写入，手改文件或来源缺口自动生成候选文件绝不覆盖原件，旁记文件（`.notes.md`）永不触碰。
- **隐私先于模型 + 一键安全模式**：路径黑名单、多行凭据/私密路径脱敏、提示词注入剥离、`personal` 账本物理禁出均在本机脚本层执行；`mode safe` 一条命令随时暂停新起草、模板与归档写入。

## 快速开始

### 作为 Agent Skill 使用（推荐）

将本仓库放入或软链到你的 Agent 技能目录（如 `~/.agents/skills/daytrace`、`~/.codex/skills/daytrace`、`~/.gemini/config/skills/daytrace`），直接说：

- “帮我写今天的微信日报，给主管看”
- “汇总本周飞书周报”
- “归档本周 / 本月的个人工作档案”
- “记一下：下午跟产品敲定了二期边界，周一给样本”

### 在终端直接使用

```bash
# 1. 公司汇报核稿流（只读拉包 → 核对短句提案并按三段排稿）
node scripts/daytrace.mjs brief --profile company --audience wechat --reader general
node scripts/daytrace.mjs compose --profile company --input proposal.json --audience wechat --reader general

# 2. 个人周 / 月工作档案沉淀（纯本地，显式传目标目录，手改不覆盖）
node scripts/daytrace.mjs archive preview --dir "<目标目录>" --book work --period week
node scripts/daytrace.mjs archive write --dir "<目标目录>" --book work --period week
node scripts/daytrace.mjs archive write --dir "<目标目录>" --book work --period month

# 3. 公司自定义模板、显式验收登记与一键安全模式
node scripts/daytrace.mjs template check team-week.json
node scripts/daytrace.mjs template import team-week.json
node scripts/daytrace.mjs note "单笔退款已验收" --project orders --reportable --accept --scope "单笔退款" --version "v2.4.1" --environment "生产"
node scripts/daytrace.mjs mode safe
node scripts/daytrace.mjs mode normal

# 4. 按需查看并开关本机 AI 工具数据源（新账本默认仅开 Git，旧账本保留既有配置）
node scripts/daytrace.mjs sources list
node scripts/daytrace.mjs sources enable orca
```

## 运行测试与评测校验

```bash
npm test
node evals/bench.mjs check --suite dual-v1
node evals/bench.mjs triggers
```

## 开源协议

本项目采用 **MITNC-1.0** 协议，详见 [LICENSE](./LICENSE)。
