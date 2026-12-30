---
name: worldbook
description: Convert TXT or DOCX novels/documents into clean, deduplicated SillyTavern/TavernInAGY World Info JSON with a rolling entity registry, constant writing-style entry, and minor-NPC pooling. Use when the user asks to convert a TXT/DOCX/Word file to a worldbook/lorebook, extract writing style into a worldbook entry, or deduplicate characters from a long novel.
---

# TXT / Word 转世界书工作流

本技能配合 `txt-to-worldbook` MCP 工具，将 `.txt` / `.docx` 文本稳定地转换为**无重复、结构化、可直接导入 SillyTavern / TavernInAGY** 的标准世界书 JSON（默认导出至 `d:\agy相关资料\worldbooks\`，不直接写入酒馆安装目录）。

## 工具清单

- `twb_ingest_document`：解析 `.txt`（自动检测 UTF-8 / UTF-16 / GB18030）或 `.docx`，切章并创建断点续传工作目录与初始 `registry.json`。
- `twb_get_style_samples`：跨章节抽取开头、对话密集、描写/冲突、中后段代表性样片，用于提取文风。
- `twb_save_style_entry`：保存提取出的文风规范词条（**默认 `constant: true` 常驻**）。
- `twb_get_chunk`：获取指定分片正文 + **当前紧凑实体花名册**（严禁盲抽）。
- `twb_commit_chunk`：提交该分片抽取的实体，工具层自动做归一化、别名匹配、槽位合并、出场计数与冲突标注。
- `twb_get_registry`：查看全局实体索引、疑似重复候选与路人 NPC 预览，用于导出前总复核。
- `twb_merge_entities`：合并隐藏马甲、绰号或重复词条。
- `twb_export_worldbook`：导出标准 World Info JSON（`entries` 为按 UID 字符串索引的对象）及审阅报告 `.report.md`。
- `twb_export_character_card`：一次导出 **3 份文件**——独立 `.worldbook.json`、内嵌世界书的 V2 角色卡 `.card.json`、以及带 `chara` 元数据的 `.card.png`。支持 `card_mode`（`"gm"` / `"character"`）、`enable_mvu`（默认 `true`，关闭时自动挂基础美化状态栏）。

## 标准执行步骤

### 1. 摄取与自动定档
调用 `twb_ingest_document`（传入 `file_path`，**不要硬编码 `max_chunk_chars`**，除非用户明确指定）。
工具会自动统计文件**真实总字数**并返回 `strategy` 档位：
- **`direct`（< 2 万字）**：主对话直接 1～2 轮读完抽取，最省 Token。
- **`medium`（2～10 万字）**：自动切为 12,000 字/片，主对话按片滚动抽取。
- **`long`（10～35 万字）**：自动切为 16,000 字/片，**自动派发 `flash` 子智能体**按 `batch_size`（4 片/批）顺序抽取并落盘；每批结束子智能体释放上下文，主对话只负责提取文风、总复核与导出。
- **`epic`（> 35 万字）**：自动切为 20,000 字/片，**自动派发 `flash` 子智能体**按 `batch_size`（5 片/批）抽取，先向用户汇报总分片数确认全量或试跑前 N 片。

- 如遇老式 `.doc` 文件，提示用户另存为 `.docx` 或 `.txt`。

### 2. 提取并保存文风词条（默认常驻）
1. 调用 `twb_get_style_samples` 获取跨章节样片。
2. 基于全部样片提炼一份**可直接指导续写的客观文风规范**（不要空泛赞美，要具体可执行），建议包含：
   - **叙事视角与距离**（第一/第三人称、全知/限知、心理介入深度）
   - **句长与节奏**（短句快切 / 长句铺陈 / 交替模式）
   - **用词与语感**（口语/书面/半古风、高频特征词类、避免的现代化或网文陈词）
   - **对话质感**（留白、打断、称谓习惯、动作夹带对话的比例）
   - **描写重心**（环境/感官/微动作/心理的比例）
   - **禁忌腔调**（不要出现的总结句、翻译腔、过度修饰）
3. 调用 `twb_save_style_entry` 保存，默认 `constant: true`、`title: "文风规范（提取自原文）"`、`keys: ["文风", "写作风格"]`。

### 3. 滚动实体花名册抽取（核心防重步骤）
按分片顺序循环处理（或对极长文本按 3–5 片一批、批间同步花名册）：
1. 调用 `twb_get_chunk` 获取本片正文与当前 `registry_summary`。
2. 抽取规则：
   - **优先复用**：若正文出现的人物/地点/势力命中花名册中任意 `canonical_name` 或 `aliases`，**必须原样使用该 `canonical_name`**，不得新建词条。发现新称呼/绰号/马甲时写入 `aliases`。
   - **只抽值得记录的实体**：类别限定为 `人物`、`地点`、`势力`、`物品`、`设定`、`事件`。
   - **人物必须标注层级**：
     - `role_tier: "core"`（核心主角/反派/长期重要配角）
     - `role_tier: "supporting"`（多章活跃配角）
     - `role_tier: "minor"`（仅在本片露脸一两次的路人/龙套，无主线推动作用）
     - `plot_critical: true` 仅用于虽出场少但牵动主线的关键人物（如幕后黑手、死者线索人物），防止被误归入路人池。
   - **结构化槽位**：`slots` 尽量拆分到 `identity`、`appearance`、`personality`、`abilities_items`、`relationships`、`progression`（时间变化写明变化，不要覆盖旧事实）。
   - **真矛盾标注**：仅当与已知花名册出现明显无法共存的硬设定冲突时（如年龄/性别/生死矛盾），写入 `conflicts` 字段。
3. 调用 `twb_commit_chunk` 落盘。每批完成可简短告知进度。

### 4. 导出前总复核（消除漏网重复）
1. 调用 `twb_get_registry`。
2. 重点扫描两件事：
   - `duplicate_candidates` 中工具提示的疑似重复组；
   - 仅靠语义才能判断的隐藏马甲/绰号/同一地点简称（如「林府」与「镇北侯府」、「代号渡鸦」与「陆沉」）。
3. 确认属于同一实体的，调用 `twb_merge_entities` 合并到主词条。
4. 检查 `minor_npc_preview`（出场次数 ≤ 阈值默认 2 且非 `plot_critical` 的人物）：
   - 询问或按用户偏好选择 `minor_npc_mode`：
     - `"pool"`（默认推荐）：将路人 NPC 的命名规律、职业分布、性格标签、口吻模板与常见出场场景融合成 **1 条 `[NPC生成器与路人池]`** 世界书条目（不污染角色列表，需要龙套时随取随用）。
     - `"drop"`：直接丢弃，不收录。
     - `"keep"`：保留为独立条目。
   - 使用 `"pool"` 时，最好由你根据 `minor_npc_preview` 里的样本亲自润色一份高质量的 `npc_pool_content` 传给 `twb_export_worldbook`。

### 5. 导出世界书与角色卡并汇报
如果用户只要世界书，调用 `twb_export_worldbook` 生成 `<book_name>.json` 和 `<book_name>.report.md`。
如果用户同时需要角色卡（或未反对时推荐），在导出前先简洁确认两个选项：
1. **角色卡定位**（`card_mode`）：`"gm"`（群像/世界模拟器，默认）或 `"character"`（指定核心角色单人卡）；
2. **状态栏方案**（`enable_mvu`）：默认 `true`（轻量 MVU 通用变量模板），若用户选择关闭，自动挂载**基础美化状态栏**条目。

随后根据 `registry.json` 与文风规范撰写贴合原书的 `description` / `personality` / `scenario` / `first_mes` / `mes_example`，调用 `twb_export_character_card` 一次生成：
- `<book_name>.worldbook.json`（独立世界书）
- `<book_name>.card.json`（内嵌世界书的 V2 角色卡）
- `<book_name>.card.png`（可直接拖入 SillyTavern / TavernInAGY 的 PNG 角色卡）

向用户汇报：
- 导出文件路径（可直接导入 SillyTavern 或 TavernInAGY）；
- 正式词条数（按类别统计）、合并去重次数、路人 NPC 处理结果、文风词条状态（常驻）、状态系统（MVU 或基础美化状态栏）；
- 如有尚未消解的 `conflicts`，简洁列出出处供用户拍板。
