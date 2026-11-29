# 售后服务链的逐项凭证交换与在途身份核对

一个零依赖的 Node.js 22 本地演练：商场服务台、语言转接服务（处理方）、门店三类角色，
通过 Ed25519 签名的**能力令牌链**交换顾客逐项委托，门店凭双闸门决定接件边界。
所有服务只监听回环地址，资料全部为合成数据，不含真实客户账户或联系方式。

## 运行

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test     # 18 个断言用例，覆盖凭证链、撤回、超时恢复与数据隔离
npm run demo # 端到端叙事演示
npm start    # 原有的只读资料服务（lab/feeds.mjs，端口 4190，可用 PORT/LAB_PORT 调整）
```

## 角色与模块

| 模块 | 角色 | 职责边界 |
| --- | --- | --- |
| `lab/directory.mjs` | 服务目录 | 登记每个服务的回环地址与 Ed25519 公钥；同名身份不许换钥顶替 |
| `lab/desk.mjs` | 服务台 concierge | 顾客逐项许可与撤回、处理方委托审批、工单拆票、实时委托核验、调度回执 |
| `lab/relay.mjs` | 转接服务（translate-es / translate-fr） | 只领取签给自己的票，衰减出处理方凭据，提交接件，超时按事实决定重试 |
| `lab/store.mjs` | 门店（store-crane / store-reed） | 验整条凭证链、双闸门逐项裁决、保管接件台账与门店资料 |
| `lab/crypto.mjs` | 密码工具 | 令牌签发/验签、衰减校验、服务间 HTTP 请求签名 |
| `lab/harness.mjs` | 总装 | 一键启动六个本地服务并从 `data/` 装载种子 |
| `lab/feeds.mjs` | 资料服务 | 只读的签名合成记录（演练前的既有设施，保持不变） |

## 令牌链

```
服务台 ──transfer-ticket──▶ 转接服务 ──processor-credential──▶ 门店
       固定顾客/门店/事项/路径        只能衰减：动作收窄、路径追加、aud 绑定门店、有效期不延长
```

令牌是 `base64url(header).base64url(payload).signature` 三段串，Ed25519 签名覆盖前两段。
转接票（`typ: transfer-ticket`）的关键声明：

- `sub` 顾客、`shop` 门店、`actions` 事项清单、`workorder` 工单号、`ticket` 票号；
- `iss=concierge`、`aud=具体转接服务`、`path=[concierge]`、`iat/exp`。

处理方凭据（`typ: processor-credential`）由转接服务签发，`assertAttenuation` 在门店侧强制：
顾客/门店/票号不可替换、动作必须是父票子集、路径只能追加自己、`exp` 不得超过父票。
不同转接请求各自成票，**没有任何接口能把两张票的许可拼成更大范围**。

## 双闸门与逐项裁决

门店 `POST /acceptances` 对请求中的每个事项独立过两道闸门：

1. **本地服务身份**：凭据 `aud` 必须等于本门店服务 id，目录登记的域名必须与本店一致，
   且请求签名身份必须等于凭据签发处理方（防冒名、防另一家门店替答）；
2. **实时顾客委托**：门店持自己的服务身份向服务台 `POST /introspect` 逐项核验，
   许可已撤回或从未登记的事项返回 `permitted:false`。

被拦事项记为 `rejected`，同请求中的其他事项照常 `accepted`——一项被撤回不会取消其他授权。
接件时写入台账（含门店自己的回执编号 `cr-*`/`rd-*` 与 `receivedAt`），
**接件后的撤回不改变已固化的接件边界**；接件前撤回则在实时核验处被拦下。

## 超时恢复与接件事实

处理方调用门店可能超时。门店 `GET /receipts/:requestId` 只向调用方返回它自己的事实，四态：

- `accepted`：台账有接件记录（哪怕确认丢了），重试入口直接停手；
- `unknown`：收到过但无法确认是否接件，绝不允许赌一把重放；
- `rejected`：门店明确拒绝；
- `absent`：查无此请求，才允许进入重试判断。

`POST /submissions/retry` 仅在 `absent` **且**向服务台 introspection 确认当前仍授权时才重新提交，
且复用同一 `requestId`，门店侧天然幂等。转接票过期后任何重试与提交都被拒：
收不到确认不会延长授权。`/test/hold` 与 `/test/mark-unknown` 是仅监听回环的演练钩子，
分别模拟“已接件但确认丢失”和“无法确认是否接件”。

## 数据隔离

- 取件时间、仓储地址等资料只存在门店内存（`harness.mjs` 中的 `businessRecords`），
  门店 `POST /records/query` 要求有效凭证链 + 当前委托 + 台账已接件三者同时满足；
- 成功登录的内部服务没有对应顾客委托时同样 403，登录不扩大可见面；
- 转接服务拿不到任何资料字段，服务台只收调度元数据回执（票号、门店、事项、状态、回执号），
  `GET /admin/workorders/:id` 的视图里不含门店资料；
- 顾客 `GET /customers/:id/status` 可查每项许可的状态：哪家门店已接手、
  哪项已撤回且还没交给门店。

## 种子数据（data/）

- `customers.json`：guest-1 的三项逐项许可，`stop-2` 撤回其中 storage_address；
- `services.json`：path-map/path-fr 两条批准的委托路径，以及两家门店的服务身份；
- `crane.json` / `reed.json`：既有资料服务中的历史接件台账（含 unknown 记录），与本演练的实时台账相互独立。

## 主要接口一览

```
服务台  POST /customers/consents                         登记逐项许可
        POST /customers/consents/:id/retract             逐项撤回（其他许可保留）
        GET  /customers/:id/status                        顾客视角的事项状态
        POST /admin/delegations                           审批登记处理方的代理范围
        POST /workorders                                  拆票签发转接票
        GET  /admin/workorders/:id                        服务台调度视图（无门店资料）
        POST /tickets/claim                               转接服务领取自己的票
        POST /tickets/:id/introspect                      转接服务核验票内事项
        POST /introspect                                  门店实时核验顾客委托
        POST /receipts                                    处理方回执（仅元数据）
转接服务 POST /credentials/mint                          衰减出处理方凭据
        POST /submissions                                 向门店提交接件
        POST /submissions/retry                           按接件事实与当前授权决定重试
门店    POST /acceptances                                 双闸门逐项接件
        GET  /receipts/:requestId                         查询自己的接件事实
        POST /records/query                               授权后读取门店资料
```
