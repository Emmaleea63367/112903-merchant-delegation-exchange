# 售后服务链的逐项凭证交换与在途身份核对

`lab/` 提供本地资料接口，`data/` 保存各来源的合成记录。运行使用 Linux 和 Node.js 22。资料不含真实客户账户或联系方式。服务器只监听回环地址，默认端口为 4190，可通过 `PORT` 修改。设置 `LAB_PORT` 时优先使用它。`GET /health` 检查资料服务是否已就绪。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm start
```

`npm test` 核对资料接口、合成签名以及适用的身份提供方交互。`GET /sources` 查询可用资料源。`GET /sources/{id}/key` 返回该次服务实例的公开 JWK，`GET /sources/{id}/records` 返回全部登记记录，附加记录编号可查询单条。编号的作用范围是资料源。响应是以数组封装的签认数据，`payload` 是含 `issuer` 的原始 JSON 的 Base64URL 编码，`signature` 是对 `payload` 的 ASCII 字节作的 Ed25519 签名。资料服务不接受写入。给出的时刻使用 UTC，时刻字段按各自来源解释。资料服务重启会更新演练密钥。

开放持有证明的来源列在 `/sources` 的 `actions` 中。`POST /sources/{id}/proof` 接收 `challenge` 和 `context` 两个字符串，返回该演练身份对这两个值的签认。有 `userVerified` 的来源固定返回自身记录的用户验证结论。请求方负责提供本次交互的挑战与上下文。此接口仅用于模拟演练方已有凭据，不接触真实认证器。

## 资料来源

- `customers`。顾客对服务台的独立事项许可。`shop` 和 `action` 是门店与业务动作。撤回仅针对所列许可。
- `services`。服务身份与可委托动作的信任清册。持有服务凭据不代表有业务许可。`through` 是获准转接的本地身份。
- `crane`。鹤店接件协议记录。`request` 是调用方本次提交标识。`receivedAt` 属门店，`visibleAt` 是服务台后来能取得回执的时刻。`unknown` 表示无法确认是否接件。
- `reed`。芦店采用自己的接件回执编号。来自其他门店的回执在此无效。
- `concierge`。服务台凭证登记。
- `translate-es`。西语转接服务凭证登记。
- `translate-fr`。法语转接服务凭证登记。
