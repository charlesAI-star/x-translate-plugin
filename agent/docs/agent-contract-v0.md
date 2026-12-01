# 专家 Agent 契约 v0（讨论稿）

> 状态：v0 部分实现。`agents` / `agent_runs` 表、内置专家登记，以及知识管家、想法教练、任务回顾管家和健康助手 v0 的运行轨迹已经落地；案例已有显式关联工作区、用户结论、案例笔记、本地简报和用户触发的专家纪要 v0；采集页「助理推荐」已有本地规则路由 v0、同分确认提案和只读路由校准统计，条目支持手动改派；想法教练和任务回顾管家已有运行级 `needs_user` 提问 v0，在收件箱回答后重新整理；助理首页已有任务简报、想法跟进、健康趋势和本周回顾的本地汇总，任务行动项支持勾选完成；轻量分类器、数值置信度校准、专家运行自动写入的案例产物和案例内协作仍为讨论稿。

当前实现：

- `entries.agent_id`：每条内容归属一个专家，默认 `knowledge`；采集时可用可选字段 `agentId` 指定具体专家，或设为 `auto` 让本机规则路由选择（只考虑已登记且已启用的专家）。列表、状态统计和 bootstrap 支持 `agent_id` 过滤；worker 与每周分析只处理 `knowledge` 条目。Web UI 的知识视图固定请求 `agent_id=knowledge`，采集页可以选择「助理推荐」和四个内置专家。worker 处理 `knowledge / idea / task / health` 条目；每周分析仍只处理 `knowledge` 条目。`PATCH /api/entries/:id` 带 `agent_id` 可把条目改派给其他专家：清空旧分析、重置为收件箱并重新入队，旧运行轨迹保留。
- `agents`：登记 `id / name / domain / enabled / scope / input_schema / output_schema / escalation / prompt_version`。
- `agent_runs`：记录 `entry_id / agent_id / task / status / input_summary / output / error / model / prompt_version / duration_ms`。
- 接口：`GET /api/agents`、`GET /api/runs`、`GET /api/runs/:id`，条目详情附带最近 20 条 `agent_runs`。
- 全局收件箱 v0：`GET /api/inbox` 汇总所有专家 `pending / processing` 的条目和 `pending` 提案；`GET /api/status` 同时返回全局收件箱计数，供侧栏徽标使用。分类提案复用 `POST /api/proposals/:id/approve|reject`；同分路由提案用 `POST /api/proposals/:id/choose` 选择专家；专家提问用 `POST /api/proposals/:id/answer` 回答；暂不包含「修改后批准」。
- 内置专家：`knowledge`、`idea`、`task` 和 `health` 均已启用。
- 想法教练 v0：worker 用 `idea.v2` 提示词处理想法条目，输出 `refined_statement / assumptions / questions / next_steps / stage / tags`，并可选返回 `needs_user`；标题、摘要和标签写入条目字段，其余存入 `analysis_json`。想法条目不写知识分类，每周分析和知识视图都不会处理它们。助理首页另有本地想法跟进：只读汇总已整理想法，按 `stage` 分为可以行动 / 验证中 / 发散中 / 种子，并保留下一步和待回答的问题，不调用模型。用户可以在首页「暂缓 7 天」或在详情里归档/恢复：`POST /api/entries/:id/idea/follow-up` 只写入 `analysis_json.follow_up`（`archived`、`snoozed_until`）并记录事件，不调用模型；暂缓/归档的想法不出现在跟进汇总里，重新整理后状态仍会保留。`GET /api/assistant` 的 `ideas.hidden_items` 会返回最近 8 个暂缓/归档的想法（标题、`paused`、`snoozed_until`），首页据此列出并可直接恢复。想法还可以转为任务：`POST /api/entries/:id/idea/convert` 用想法的核心表述和下一步拼成一条手动任务笔记，经正常采集流程交给任务回顾管家分析，并在原想法的 `analysis_json.follow_up.converted_task_id` 记下链接、记录 `idea_convert` 事件；改 id 固定为 `原id-task`，重复调用不会创建第二条；暂缓/归档会保留链接，对应任务在回收站时拒绝转换；不复制附件、笔记或问题。
- 任务回顾管家 v0：worker 用 `task.v2` 提示词处理任务条目，输出 `tasks[]`（标题、截止日期、优先级、下一步）和 `review_summary`，并可选返回 `needs_user`；标题、摘要和标签写入条目字段，其余存入 `analysis_json`。任务条目不写知识分类，也不会进入每周分析和知识视图。助理首页另有本地任务简报：只读汇总所有已整理任务条目的行动项，按今天/本周分组并去重，不调用模型。用户可以在简报或条目详情里勾选行动项完成/恢复：`POST /api/entries/:id/tasks/:index/complete` 只更新 `analysis_json` 里的 `done`/`done_at` 并记录事件，不调用模型；已完成的行动项从简报移除，简报统计近 7 天完成数，重新整理后按标题和截止日期保留完成状态。行动项还可以手动编辑：`POST /api/entries/:id/tasks/:index/update` 只更新 `analysis_json` 里对应项的 `due`/`priority` 并记录 `edited_at` 和 `task_update` 事件，不调用模型；截止日期必须是 `YYYY-MM-DD` 或留空，重新整理后按标题保留手动改动和该项完成状态。
- 运行级 `needs_user` v0：想法教练或任务回顾管家缺少关键信息时，可在结果中附带一个 `needs_user` 问题（`question` + 2-4 个 `options`），worker 在收件箱写入 `agent_question` 提案并记录 `needs_user` 事件；条目仍正常变为 `ready`。用户回答问题后，提案标记为 approved 并保存 `resolution.answer`，回答同时写入条目标注，条目重新入队；下一次同专家运行会把历史问答放进提示词，避免重复提问。模型返回的 `confidence` 低于 0.6 且没有具体问题时，worker 会追问「保留这次结果还是重新整理」，选择保留则不改动条目、不再重新整理。改派或彻底删除条目会拒绝待回答问题，新一轮整理也会先清理旧的待回答问题。
- 健康助手 v0：`health.local.v1` 只在本机用规则提取睡眠、体重、运动时长、距离、步数和心率等常见指标，输出 `metrics[]`（类型、名称、数值、单位）和摘要，存入 `analysis_json` 并标记 `local_only: true`。助理首页另有本地健康趋势：只读汇总最近 7/30 天已整理健康条目的指标，计算平均、合计、最近一次和体重较上次变化，点击可打开来源条目，首页可在两个时间窗之间切换。v0 不调用模型、不发送原文、不做云端分析或医疗建议；健康条目不写知识分类，也不会进入每周分析和知识视图。云端聚合分析留待后续版本，届时只发送聚合或脱敏数据。
- 案例 v0：`cases` / `case_entries` / `case_notes` / `case_artifacts` 四张表，案例由用户显式创建，只关联已有条目，不复制、不移动、不自动生成；接口为 `GET/POST /api/cases`（`GET` 可用 `status=open|archived` 筛选）、`GET/PATCH/DELETE /api/cases/:id`、`POST/DELETE /api/cases/:id/entries[/:entryId]`、`POST/PATCH/DELETE /api/cases/:id/notes[/:noteId]`、`GET /api/cases/:id/brief`、`POST /api/cases/:id/artifact`。案例详情按条目返回内容并附带最新 `artifact`，条目详情附带所属案例；删除案例不删除条目，彻底删除条目会级联移除关联。案例可保存用户填写的 `conclusion`，简报表包含状态、问题、结论、专家纪要和按专家分组的条目摘要，只在本地拼装 Markdown，不调用模型。专家纪要由用户点击生成：`lib/case-artifact.js` 把案例问题、结论和非健康条目（含每个条目最近 3 条用户笔记、最近 3 条已回答的专家提问）交给模型，输出总结、共识、分歧、下一步和开放问题，存入 `case_artifacts`（`case.v2`）；笔记和问答只作上下文，不作为客观事实，输入整体按不可信数据处理。健康条目只发送数量，原文、指标和健康笔记都不出本机，只有健康条目的案例会被拒绝。纪要里的下一步和开放问题可以显式转为条目：`POST /api/cases/:id/artifact/convert` 只复用最新纪要中对应文本，创建任务或想法条目（走正常采集流程）并挂回案例，按纪要/类型/序号幂等，不调用模型、不改写纪要。案例笔记由用户在本机手写：`POST/PATCH/DELETE /api/cases/:id/notes[/:noteId]` 只读写 `case_notes`，出现在案例详情和本地简报里，不进入专家纪要、每周分析或其他模型提示词；删除案例会级联删除笔记。案例详情还附带本地 `progress`（`lib/case-progress.js`）：汇总最近更新时间与是否停滞、内容/笔记/纪要数量、纪要里尚未转换的下一步和开放问题，以及最近变化（纪要、笔记、加入内容），并给出本地下一步提示；它只读、不调用模型，提示按钮只打开已有的添加、结论、纪要或归档操作。案例可以在详情页归档或恢复（`status` 为 `open` / `archived`），案例列表可切换进行中/已归档，助理首页只汇总进行中的案例。案例内由专家运行自动写入的产物和 agent 协作仍留待后续版本。
- 路由 v0：`POST /ingest` 的 `agentId: "auto"` 触发 `lib/router.js` 的本地关键词/健康指标打分，阈值 2 分，按「健康 → 任务 → 想法」优先，无候选则回落到 `knowledge`。最高分并列时标记 `ambiguous`，条目先按建议处理，同时写入一条 `route_choice` 提案；用户在收件箱选择候选后通过 `POST /api/proposals/:id/choose` 改派并重新整理，或保留当前专家拒绝提案。响应附带 `route: { reason, signals, ambiguous }`，并写入 `route` 事件；不调用模型、不访问网络。用户也可以在条目详情里改派专家，服务端取消旧运行、清空旧分析、重置为 `inbox` 并重新入队，同时写入 `reassign` 事件。规则路由只在用户显式选择「助理推荐」时运行，不做后台自动分流。
- 主助理 v0：Web UI 默认首页通过 `GET /api/assistant` 做本地汇总，返回待处理、今日新增、案例、停滞案例（超过 7 天未更新的进行中案例）、近 7 天运行计数，任务简报（今天/本周的行动项分组、计数、摘要、近 7 天完成数），想法跟进（按阶段分组的可行动/验证中想法），健康趋势（近 7/30 天健康指标的本地汇总），以及最近的收件箱条目、案例、运行和更新内容。「今日焦点」只是基于这些计数的规则建议（收件箱、失败、逾期行动项、停滞案例、可行动想法、空案例、新增内容），「行动焦点」是任务条目的只读汇总，「想法跟进」是想法条目的只读汇总，「健康趋势」是健康条目的只读汇总。`GET /api/routing/stats` 汇总近 N 天（页面可在 7/30/90 天之间切换）自动路由、同分确认和改派情况，只读展示在专家页，不自动调整规则。`GET /api/search?q=` 在本机对全部专家的条目（标题、摘要、原文、标签）、案例（标题、问题、结论）和案例笔记做只读搜索，最多返回 20 条条目、10 个案例和 10 条笔记，不调用模型。首页本身不自动路由、不自动创建案例、不调用模型；路由只发生在用户选择「助理推荐」的采集流程中，跨专家编排仍待后续版本。`GET /api/assistant/brief` 用同一份汇总在本地拼出 Markdown 简报（概览、今天的行动焦点、想法跟进、近 7 天健康趋势和仅本机提示），不查询额外数据、不调用模型，健康部分只含聚合指标，不含原文。`GET /api/assistant/review` 是本周回顾 v0：在本地汇总近 7 天勾选完成的行动项（读取任务条目 `analysis_json.tasks[].done_at`）、新建想法（标题、摘要、阶段）、案例变化（新建/更新数量、案例笔记与专家纪要数量、变化中的案例列表）、健康周指标和专家运行次数，并把新增条目、完成行动项、新想法和案例更新与上一个 7 天窗口对比，同时返回 `followups`（逾期未完成行动项、可行动想法、超过 7 天未更新的进行中案例）和 `next_steps` 下周建议，返回 JSON 及 Markdown；首页「本周回顾」展示前三类、概览差额和下周建议并提供「复制回顾」。回顾不调用模型、不写数据库，案例笔记原文和健康原文不会进入回顾数据或 Markdown。

## 1. 角色

- **主助理**：负责路由、编排、汇总、兜底，不承担所有领域分析。
- **专家 agent**：在明确范围内处理一类内容，输出结构化结果。
- **case**：跨领域任务的共享工作区，显式创建，不是 agent 自由群聊。
- **信封**：所有入口统一后的输入结构。

## 2. Agent 登记字段 v0

| 字段 | 说明 |
| --- | --- |
| `id` | 稳定标识，如 `knowledge` |
| `name` | 展示名，如「知识管家」 |
| `domain` | 领域，如 knowledge / idea / health |
| `enabled` | 是否启用 |
| `scope` | 接受什么、不接受什么 |
| `input_schema` | 必需字段和内容类型 |
| `output_schema` | 输出结构版本 |
| `escalation` | 升级条件 |
| `prompt_version` | 提示词版本 |
| `created_at` / `updated_at` | 时间戳 |

后续再加：`tools`、`memory_scope`、`personality`、`model`、`budget`、`schedule`、`tests`。

## 3. 输入契约

统一信封至少包含：

- `id`、`source`（channel / connector）、`content_type`
- `text`、`url`、`media[]`、`structured`
- `captured_at`、`raw`、`hash`
- 可选：`user_mode`（knowledge / idea / health / task）、`language`、`metadata`

Agent 只声明自己需要的字段，核心层负责校验和补全。Agent 不应直接读取未声明的数据。

## 4. 输出契约

```json
{
  "agent_id": "knowledge",
  "status": "done | out_of_scope | low_confidence | needs_user | failed",
  "summary": "一句话结论",
  "result": {},
  "confidence": 0.0,
  "citations": [],
  "proposed_actions": [],
  "questions": [],
  "escalation": { "reason": "", "suggested_agent": "" },
  "meta": { "prompt_version": "", "model": "", "tokens": 0, "latency_ms": 0 }
}
```

规则：

- `done`：`result` 必须符合该 agent 的 `output_schema`。
- `out_of_scope`：必须给出原因和建议的 agent。
- `low_confidence`：给出原因或需要用户确认的问题。
- `needs_user`：进入审批队列，等待明确决定。
- `failed`：给出错误码和是否可重试。
- 所有副作用（删除、合并、发消息、建日程）只能作为 `proposed_actions`，审批后才执行。

## 5. 升级规则

- `out_of_scope`：最多退回一次，由主助理重新路由。
- `low_confidence`：交给用户确认，或由主助理补充上下文后再试一次。
- `needs_user`：进入审批队列。
- `failed`：按重试策略处理，超过次数进入死信并通知用户。
- Agent 之间不直接调用；所有跨 agent 协作经过主助理或 case。

## 6. 三个 v0 示例

### 知识管家

```text
scope: 文章、链接、推文、摘录、图片说明
input: text / url / media / source
output: { summary, category, tags, key_points, related, citations }
escalation: out_of_scope | low_confidence | needs_user
```

### 想法教练

```text
scope: 个人想法、灵感、假设、待验证的点子
input: text / media / source / user_mode=idea
output: { refined_statement, assumptions, questions, next_steps, stage, related }
escalation: out_of_scope | needs_user
```

### 任务 / 回顾管家

```text
scope: 行动项、截止日期、项目、周回顾
input: text / structured / user_mode=task
output: { tasks[], priorities, reminders, review_summary }
escalation: needs_user
```

## 7. 行为配置（v1）

性格是行为配置，不是独立记忆。建议字段：

- `tone`：严谨 / 探索 / 温和 / 直接
- `proactivity`：被动 / 定时 / 重要事项提醒
- `questioning_depth`：不问 / 少量追问 / 深度追问
- `risk_tolerance`：保守 / 平衡 / 激进
- `citation_strictness`：必须引用 / 可选
- `verbosity`：简短 / 标准 / 详细

所有 agent 共享个人档案和原始数据，只是看数据的角度不同。

## 8. 权限与记忆（v1）

- 共享长期档案 + 各领域记忆。
- Agent 只能访问 `memory_scope` 和 `tools` 声明的数据。
- 健康、金融等敏感领域默认更严格，云端分析只发送聚合或脱敏数据。
- 每次运行记录输入引用、工具调用、输出来源，便于审计和重放。

## 9. 版本与测试

- `contract_version` 与 `prompt_version` 分开记录。
- 优先做加法式变更；破坏性变更需要迁移说明。
- 每个 agent 维护一组 golden cases，覆盖正常、边界、越界、低置信度。
- 跟踪路由准确率、退回率、审批率、单条成本、耗时。

## 10. 待定问题

- `output_schema` 用 JSON Schema 还是轻量字段校验？
- 置信度如何校准，是否需要人工标注样本？
- 每个 agent 是否独立配置模型和预算？
- 引用格式如何统一（URL / 条目 ID / 时间范围）？
- case 中的共享产物用什么结构？

---

相关文档：[路由与升级规则 v0](routing-v0.md)
