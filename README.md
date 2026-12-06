# qntm 铸造账本

个人临时、只读的网页。统计 Bitcoin 上 qbrc-20 `qntm` 铭文铸了多少，并按地址查询当前持有量；付款地址查询只会合并该付款资助打出、且归因明确的独立 mint 地址。

**不是官方索引，不是协议官网。** 不连接钱包，也不能在这里铸造或交易。标准 BRC-20 浏览器里的 2023 年 QNTM 是另一个 ticker，本站不用那套余额。

## 公开站点（GitHub Pages）

- 地址：<https://dami-agent.github.io/qntm-mint-tracker/>
- 静态站：`overview.json` + `holders.json` + `funders.json`，前端本地查地址，不跑 Node 服务。
- GitHub Actions 大约每 5 分钟增量扫链、核对持有人、补付款归因，再发布到 `gh-pages`。
- 调度可能被 GitHub 推迟，不一定整点准点；页面底部/概览里的核对时间以快照为准。
- 不需要 Render，也不用绑卡。

首次启用 Pages：仓库 Settings → Pages → Source 选 **Deploy from a branch**，Branch 选 **`gh-pages` / `/ (root)`**，保存。

定时扫链工作流在 `.github/workflows/pages.yml`（仓库允许 Actions 后大约每 5 分钟跑一轮）。

## 本地只读服务（可选）

```bash
node src/server.js
```

默认监听 `127.0.0.1:8787`。这是开发/本机核对用，不是公开站。

```bash
node scripts/export-static.js   # 从当前 data/db.json 导出 site/
node scripts/scan-once.js       # 增量扫一轮并导出 site/
```

无 npm 依赖。Node 22。

## 数据怎么更新

- 基准：区块 978866–978969 的快照，见 `data/seed.json`。
- 完整索引状态 `data/db.json` 不每次提交到 `main`；Actions 把它压成 `db.json.gz` 存在专用的 `data` 分支，下一轮恢复后续扫。
- 公开 `gh-pages` 只放精简静态文件（HTML/CSS/JS + `data/overview.json` + `data/holders.json` + `data/funders.json`）。
- 未确认的内存池铭文不计入总量。
- 同一铭文里两段 JSON 拼在一起，或正文以 `json` 前缀开头的，不计入。
- 总量按有效 mint 铭文在区块顺序累加到 max，不是索引区块里所有地址。满额于区块 978978（2026-12-06 13:59:15，上海）：进块前 20,502,000，块内计入 498 笔，同块另 1628 笔超上限未计入。部署区块 978866（2026-12-05 17:56:02）；首铸 978868（18:19:38）。

## 地址余额与付款合并

- **当前持有人**：铭文所在、且尚未被确认花费的输出地址。跟不到当前输出时，会把「首次接收」单独标出，并且不计入余额。确认花费才会改余额；未确认转出仍记在旧地址。
- **付款地址**：若一笔 mint 交易的输入花费的是某笔付款交易的输出，且那笔付款交易的输入地址能唯一确定为同一个付款人，则这些 mint 归因到该付款地址。查询付款地址时，只合并这些归因明确、目前落在其他独立地址上的有效 mint；混合多人付款、无法唯一归因的 mint 不会被并进来。
