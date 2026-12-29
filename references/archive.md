# daytrace 个人周 / 月工作档案沉淀（`archive/1`）

个人档案用于长期沉淀你自己的技术脉络、决策理由、踩坑记录与未入账工作线索，**纯本地生成，绝不调用模型，绝不流入公司汇报**。

## 1. 目录结构与 Obsidian 兼容

脚本不预设隐蔽的系统默认目录：由调用方结合当前目录权限与用户意图通过 `--dir <目标目录>` 显式指定本机目录（也兼容在账本 `config.json` 中手动配置 `archive.root`；均拒绝网络共享与符号链接）：

```text
<archiveRoot>/
└── work/
    ├── weekly/
    │   └── 2026/
    │       └── 2026-12-21_2026-12-27.md
    └── monthly/
        └── 2026/
            └── 2026-12.md
```

- 每个档案为纯 UTF-8 Markdown，可直接用编辑器或 Obsidian 打开检索。
- 如需补充自由手写复盘，建议写在同目录同名旁记文件（如 `2026-12-21_2026-12-27.notes.md`），脚本永远不会触碰 `.notes.md`。

## 2. 常用命令

```bash
# 查看指定目录下已生成的个人周/月档案清单与手改状态
node <SKILL_DIR>/scripts/daytrace.mjs archive list --dir "<目标目录>" --book work --json

# 只读预览某周/某月即将归档的元数据（仅返回计数与路径，绝不回传私密正文给模型）
node <SKILL_DIR>/scripts/daytrace.mjs archive preview --dir "<目标目录>" --book work --period week --day 2026-12-26

# 写入/更新本周或本月个人档案到目标目录
node <SKILL_DIR>/scripts/daytrace.mjs archive write --dir "<目标目录>" --book work --period week
node <SKILL_DIR>/scripts/daytrace.mjs archive write --dir "<目标目录>" --book work --period month
```

## 3. 重跑幂等与手改保护

- **内容无变化**：返回 `unchanged`，原文件字节与修改时间丝毫不动。
- **原件被手改、存在未知原件，或数据源故障导致条数缩水**：**绝不覆盖原件**，而是同目录生成 `*.candidate-<hash>.md` 候选文件并返回 `status: "conflict"`（退出码 `4`），由你自行决定保留原件或合并。
- **无任何材料**：首次运行返回 `empty`，不会制造空文件。
