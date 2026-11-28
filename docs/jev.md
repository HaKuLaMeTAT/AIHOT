# Jev 公共接入与事件关系复核

Jev 通过当前用户的公共客户端调用。客户端独立安装在 `~/.local/share/jev`，命令为 `~/.local/bin/jev`；凭据、全局配置和 SQLite 调用账本都在仓库外，其他项目只需注册项目名即可复用。安装、配置和原生 Choice / Score / Noul 示例见 [公共客户端说明](../integrations/jev/README.md)。它不依赖个人热点运行，也没有新增监听端口。

个人热点通过 worker 调用 Jev，支持正式关系复核和旁路两种模式。Jev 用 Choice 返回四种关系之一，保留概率、置信度、模型版本和 Token 用量。公共客户端继续供其他项目独立复用。

## 正式复核试运行（2026-10-26）

按读者决定，启用 `JEV_GROUP_REVIEW_ENABLED=true`、停用 `JEV_SHADOW_ENABLED`。此时文章合并复核和故事合并的第二次复核优先调用 Jev；批量候选初判、帖子判断、评分、预筛和写作仍使用原流程。仅后续正常任务采用新路由，不强制重分历史材料。

Jev 返回合法四分类且 confidence 达到对应门槛时，直接采用该复核意见，包括 `UNRELATED` 和 `ROUNDUP` 的否决。低置信度、未知/失败、客户端不可用或预算不足时，由原 `groupReview` 模型独立复核。文章复核及故事复核的其他分类沿用 0.90，只有故事复核的 `SAME_STORY`（同一故事的后续进展）试用 0.85。两档门槛尚未通过独立人工标注校准；不把 Jev confidence 当准确率，也不直接套用原模型的 0.75/0.8 采纳门槛。故事合并仍需初判和复核双方同意，并保留原有人工覆盖、事务锁与候选约束。

正式调用记录为 `jev_group_review` / `jev_group_story_review`，与旁路回执分开，并保存实际发给 Jev 的公开报道摘要输入和采纳门槛。成功/不确定的原始响应按稳定身份复用；回退不释放 Jev 未知回执、不清除预算，也不切换 project 或请求 ID 重买未知请求。原模型回退同样经过自己的回执与预算。

两个开关都为 true 时正式复核优先，停止新增旁路采样，已排队旁路任务返回 disabled，防止每次复核再买一份旁路答案。观察可运行 `node --env-file=/path/to/private/env scripts/jev-shadow.ts`：同时显示正式开关、正式回执的状态和可采纳数，以及历史旁路一致率。可采纳数按回执创建时记录的门槛统计，表示成功答案满足门槛，不等于数据库已完成合并的数量；worker 的 `jev.review.accepted` / `jev.review.fallback` 日志分别记录采纳与回退。没有实际费用回执时不报告节省金额。

回退：设置 `JEV_GROUP_REVIEW_ENABLED=false` 并重新载入 worker，后续全部使用原复核模型；如需要恢复对照，再设置 `JEV_SHADOW_ENABLED=true`。`jev disable` 会停止公共客户端向外发送新请求，正式路由随后回退原模型。两种方式都不重分已存在的事件。

## 旁路模式

仅 `JEV_SHADOW_ENABLED=true` 且正式开关关闭时，现有模型完成文章归组的合并复核或故事归组复核后，将相同报道内容送入独立的 `events.jev-shadow` 队列。队列的请求失败不会阻塞原有归组任务，也不自动重试付费请求。

旁路结果只写模型回执与任务结果，不参与事实/故事合并，不改变评分、精选门槛、摘要写作或公开读取。现有模型的输出是对照意见，不是人工金标准；实际替换前需用中文历史标注和独立检查集验证，单看模型一致率不能证明准确率。Jev 的 confidence 也不能套用现有归组的 0.75/0.8 门槛。

## 配置与启用

1. 安装并注册公共客户端，在本机终端隐藏输入官方 API key：

   ```bash
   python3 integrations/jev/install.py
   ~/.local/bin/jev register aihot --minute 3 --hour 30 --day 100
   ~/.local/bin/jev configure
   ~/.local/bin/jev status
   ```

2. 应用增量迁移 `0048_jev_budget.sql`。它只新增 Jev 调用预算，已有数据结构和原有模型预算均不改变。

3. worker 的私有环境中设置以下内容，并按部署方式重新载入 worker：

   ```dotenv
   JEV_SHADOW_ENABLED=true
   JEV_MODEL=jev-1.14.0
   JEV_PROJECT=aihot
   ```

   `MODEL_CALLS_ENABLED` 仍是项目总开关；开发和测试保持 false。无需把 Jev key 加入项目环境。若公共客户端安装在非默认位置，设置 `JEV_CLI_PATH` 为 `jev.py` 的绝对路径。容器部署需挂载公共客户端及其配置/账本目录，不能只安装在容器外而假设容器自动可见。

4. 先投递一条虚构公开数据的验收任务，再检查状态。以下命令应使用与 worker 相同的私有环境文件：

   ```bash
   node --env-file=/path/to/private/env scripts/jev-shadow.ts --probe
   node --env-file=/path/to/private/env scripts/jev-shadow.ts
   ~/.local/bin/jev status
   ```

   probe 由 worker 执行，不在脚本进程直接调用模型；稳定 ID 防止重复验收购买。同一对照原文和问题也通过稳定逻辑键复用成功结果。统计排除 probe；没有真实报道对照时显示 measured=0，不能据此声称模型质量已验证。

项目 `providers/jev.ts` 先经过 PostgreSQL 的 `paidRequest` 与 `budgets.service='jev'`，公共客户端再经过全局/项目预算和 SQLite 幂等账本。项目初始预算每分钟 3、每小时 30、滚动一天 100 次。三层预算均按尝试次数计算，不是金额上限；失败和供应商拒绝同样计数。子进程不接收数据库、微信、现有模型等无关凭据。

超时、断网或 worker 中断后，公共层拒绝自动重复付费，即使项目原有运维释放了一次 unknown 回执也不能绕过。先检查两层账本及提供商控制台，确认调用结果和费用后人工处理；不要通过修改 project 或 ID 自动重发。明确供应商拒绝的请求可在限流解除后人工重排。

`JEV_SHADOW_ENABLED=false` 并重新载入 worker 可停止采样。`jev disable` 可立即停止所有项目通过公共客户端发送新请求，无需重启任何项目。已存在的主模型和日报任务继续按自身配置运行。

## 验证

### 离线检查

公共客户端的单元测试全部隔离在临时目录，外部传输替换为桩；项目测试使用临时 CLI 桩和 `_test` 数据库。覆盖两层回执复用、跨项目和并发预算、开关、未知结果、显式拒绝、密钥隔离和旁路不改事件成员。正常开发测试不读取真实 key，不访问 TypeSafe。
