# qntm 铸造账本

个人临时、只读的网页。统计 Bitcoin 上 qbrc-20 `qntm` 铭文铸了多少，并按地址查询当前持有量。

**不是官方索引，不是协议官网。** 不连接钱包，也不能在这里铸造或交易。标准 BRC-20 浏览器里的 2023 年 QNTM 是另一个 ticker，本站不用那套余额。

## 公开站点（GitHub Pages）

- 地址：<https://dami-agent.github.io/qntm-mint-tracker/>
- 静态站：`overview.json` + `holders.json`，前端本地查地址，不跑 Node 服务。
- GitHub Actions 大约每 5 分钟增量扫链、核对持有人，再发布到 `gh-pages`。
- 调度可能被 GitHub 推迟，不一定整点准点；页面底部/概览里的核对时间以快照为准。
- 不需要 Render，也不用绑卡。

首次启用 Pages：仓库 Settings → Pages → Source 选 **Deploy from a branch**，Branch 选 **`gh-pages` / `/ (root)`**，保存。

定时扫链工作流文件在 `docs/pages.workflow.yml`。把该文件复制为 `.github/workflows/pages.yml` 并提交后，Actions 才会按约 5 分钟跑一轮（需要仓库允许 Actions，且用来推送的 token 需有 `workflow` 权限才能直接写 `.github/workflows/`）。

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
- 公开 `gh-pages` 只放精简静态文件（HTML/CSS/JS + `data/overview.json` + `data/holders.json`）。
- 未确认的内存池铭文不计入总量。
- 同一铭文里两段 JSON 拼在一起，或正文以 `json` 前缀开头的，不计入。

## 地址余额

当前持有人是铭文所在、且尚未被确认花费的输出地址。跟不到当前输出时，会把「首次接收」单独标出，并且不计入余额。确认花费才会改余额；未确认转出仍记在旧地址。
