# LiaoYu 管理台业务闭环：统一工单 + 学员/老师档案 设计文档

- 日期：2026-11-30
- 状态：已确认
- 范围：风险与纠纷工作台、退款/换师工单、学员与老师档案（统一工单方案）

## 1. 目标与范围

补齐管理台缺失的业务闭环：

- 危机事件写入 `crisis_events` 后无人处置（`status` 恒为 `open`）。
- 通话争议（`confirm_status = disputed`）挂起单次课计提，无仲裁入口。
- 退款/换师/投诉无工单，`relation_status` 的 `refunded/switched` 无入口。
- 客服无法查学员；老师审核通过后不能停用、改等级，驳回无理由。

**不在本轮**：自动换师折算（二期，换师 = 终止原关系 + 线下退款 + 学员重新下单）、停用学员、投诉联动降级（只记录是否成立）、企业微信/钉钉推送、订单详情与补单、结算预检、审计分页（另轮处理）。

## 2. 数据模型（迁移 0006、0007）

`0006` 仅执行 `ALTER TYPE confirm_status ADD VALUE 'voided'`（新枚举值不能在同一事务内使用，故单独成文件）。

`0007`：

```
ticket_type   = crisis | dispute | refund | switch | complaint
ticket_status = open | processing | resolved | closed
```

**tickets**

| 字段 | 说明 |
|---|---|
| `id, type, status` | |
| `user_id` | 学员 |
| `teacher_id` | |
| `relation_id` | 可空（危机不一定挂在关系上） |
| `appointment_id` | 仅 `dispute` |
| `source_id` | `crisis_events.id` 或来源 `risk_events.id` |
| `title` | |
| `assignee_id` | 管理员，可空 |
| `resolution` | jsonb，结案结果 |
| `clawback_cents` | 应追回金额，可空 |
| `created_by` | 管理员，`null` = 系统自动开单 |
| `created_at, resolved_at` | |

索引：`(status, type)`、`(user_id)`、`(teacher_id)`；部分唯一索引 `(appointment_id) WHERE status IN ('open','processing')` 防重复开争议单。

**ticket_events**（处理时间线，只追加）：`ticket_id, admin_id, kind(created|assigned|note|status|resolved), body, created_at`。

**teacher_profiles** 新增 `reject_reason text`。

**存量补单**：已有 `open` 危机事件、`disputed` 预约各补开工单，争议对应关系置 `frozen = true`。SQL 可重复执行。

## 3. 状态机与冻结

```
open ──认领──► processing ──结案──► resolved
  └──────────── 关闭（无需处理/重复）──► closed
```

- `dispute/refund/switch/complaint` 且有 `relation_id` 时，开单即冻结关系（`frozen = true`）。`crisis` 不冻结（非资金纠纷）。
- 结案/关闭时，若该关系已无其他未结束工单则解冻；退款/换师结案直接终止关系，不解冻。
- 冻结/解冻与工单状态变更同一事务，并复用 `lockRelation` 加锁。
- 所有状态变更用条件更新（`WHERE status IN (...)`），不满足返回 409。

**自动开单**（与原业务同事务，失败一起回滚）：

- `chat/service.ts` 写入 `crisis_events` 时开 `crisis` 单。
- `appointments/calls.ts` 的 `settleConfirm` 进入 `disputed` 分支时开 `dispute` 单。

私下交易 `risk_events` 不自动开单，只提供按老师汇总的只读列表，可手动「转投诉工单」。

## 4. 结案效果

| 类型 | 结案输入 | 效果 |
|---|---|---|
| `crisis` | 结果（已联系学员/已转介/误报）+ 备注 | `crisis_events.status = handled`，不涉资金 |
| `dispute` | 成立 / 不成立 + 备注 | 成立：通话 `confirmed` 并补计提（复用 `accrueSingle`）；不成立：通话 `voided`，`calls_left + 1` |
| `refund` | 退款金额、`clawback_cents`、备注 | 关系 `refunded`，取消其未开始预约，登记线下退款；不自动扣老师结算 |
| `switch` | 同上 + 目标老师（仅记录） | 关系 `switched`，其余同退款 |
| `complaint` | 是否成立 + 备注 | 仅记录，供后续等级评定 |

建议退款额 = 套餐金额 − 该关系已计提总额，前端预填、可修改。

## 5. 后端接口

模块 `apps/server/src/modules/tickets/`（`service.ts` 事务与 IO，`admin-routes.ts` 校验与调用），前缀 `/api/admin`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/tickets` | 分页；筛选 `status/type/assigneeId/userId/teacherId` |
| GET | `/tickets/counts` | 各类型未结束数（角标、概览待办） |
| GET | `/tickets/:id` | 详情 + 时间线 + 上下文（关系、预约、危机原文片段） |
| POST | `/tickets` | 手动开 `refund/switch/complaint`，可带 `riskEventId` |
| POST | `/tickets/:id/assign` | 认领/指派，`open → processing` |
| POST | `/tickets/:id/notes` | 追加备注 |
| POST | `/tickets/:id/resolve` | 结案，body 按类型的判别联合 |
| POST | `/tickets/:id/close` | 关闭，理由必填 |
| GET | `/risk-events` | 分页，按老师汇总 |
| GET | `/users` | 分页；`q` 为数字按 ID，否则昵称模糊 |
| GET | `/users/:id` | 基本信息、订单、服务关系、最近 20 次预约、相关工单、是否老师 |
| GET | `/teachers` | 改为服务端分页，加关键词、等级筛选 |
| GET | `/teachers/:id` | 资料（实名打码）、套餐、在服学员、近 90 天爽约次数、工单、风险次数、审核定级历史（取自审计） |
| POST | `/teachers/:id/reveal-name` | 返回实名并审计 |
| POST | `/teachers/:id/status` | `active ⇄ disabled`，理由必填 |
| POST | `/teachers/:id/level` | 1~5，理由必填；降至 L3 以下同事务下架其年包 |
| POST | `/teachers/:id/review` | 已有；驳回时 `reason` 必填，写入 `reject_reason` |

停用老师：只拦截新订单、移出公开列表，在服关系照常继续；由运营在停用对话框中逐个为受影响学员开换师/退款工单。

## 6. 权限与审计

新增动作（同步 `apps/admin/src/permissions.ts` 与 `apps/server/tests/admin-matrix.ts`，由漂移测试守护）：

| 动作 | 角色 |
|---|---|
| `tickets.view` | super、ops、finance |
| `tickets.handle`（开单、认领、备注、关闭，危机/争议/投诉结案） | super、ops |
| `tickets.refund`（退款、换师结案） | super、finance |
| `risk.view` | super、ops |
| `users.view` | super、ops、finance |
| `teacher.manage`（停用、恢复、改等级） | super、ops |
| `teacher.pii`（查看实名） | super、ops |

审计（与写操作同事务）：`ticket.create/assign/note/resolve/close`（结案裁决与金额写入 `detail`）、`teacher.disable/enable/level/pii_view`，`teacher.reject` 的 `detail` 带理由。

## 7. 管理台前端

导航新增分组「服务与客服」：工单（未结束数角标，60 秒刷新）、风险记录、学员；「老师」保持原位。

- **工单列表** `/tickets`：状态 tab（待处理/处理中/已结案/已关闭）+ 类型筛选 + 「只看我的」；危机置顶标红。
- **工单详情** `/tickets/:id`（独立路由便于跳转）：左侧按类型展示上下文卡片，右侧时间线与备注；底部按权限显示认领/结案/关闭。结案对话框按类型渲染表单，确认页写明效果（如「将终止服务关系、取消 N 个未开始预约」）。
- **风险记录** `/risk`：按老师汇总，展开原文，可转投诉工单。
- **学员** `/users`、`/users/:id`：搜索 + 分页；详情 tab：订单/服务/预约/工单；服务关系行提供「开退款单」「开换师单」。
- **老师** `/teachers`、`/teachers/:id`：状态 tab（待审核/已认证/已驳回/已停用）；审核对话框展示简介与资质，驳回理由必填；详情页提供停用、改等级、查看实名；停用对话框列出受影响学员及开单按钮。
- **概览**：新增待办卡（未结束危机、争议、退款/换师工单、待审核老师），点击跳转到已筛选的列表。
- **危机通知**：轮询 counts 发现危机数增加时弹浏览器系统通知；权限仅在用户点击按钮后申请，拒绝则只保留角标。

通用改动（仅限涉及页面）：新增 `useAsyncData`（loading/empty/error/retry 四态）；修复 `PageTable` 改每页条数重复请求、丢弃过期响应。

## 8. 错误处理

- 状态冲突（已被他人处理、关系非 `active`）→ 409，前端提示「已被他人处理」并刷新。
- 结案 body 与工单类型不符 → 400；权限不足 → 403。
- 自动开单与原业务同事务，不会出现有危机记录无工单。

## 9. 测试

沿用 Vitest + `liaoyu_test` 真实库：

- 状态机：合法流转、非法流转 409、并发结案仅一个成功。
- 冻结：同一关系两张工单，结一张仍冻结，全部结束才解冻。
- 争议：成立生成计提；不成立 `voided` 且 `calls_left + 1`。
- 退款：取消未开始预约；次日日计提任务不再计提该关系。
- 自动开单：危机关键词消息、通话争议均开单；迁移补单单独测试。
- 老师：降至 L3 以下年包下架；停用后不在公开列表；驳回无理由 400。
- 权限：新动作加入 `admin-matrix.ts`；每个写接口断言审计记录。
- 前端：`useAsyncData`、`PageTable` 事件合并、各类结案表单校验。

## 10. 交付顺序

每步单独提交，`pnpm check` 通过：

1. 迁移 0006/0007 + 工单 service（状态机、冻结）
2. 自动开单钩子 + 存量补单
3. 工单、风险接口与权限
4. 学员、老师档案接口
5. 前端通用：`useAsyncData`、`PageTable` 修复
6. 工单与风险页面
7. 学员与老师档案页面
8. 概览待办与危机通知
