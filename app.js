const hero = document.querySelector("#hero");
const notes = document.querySelector("#notes");
const result = document.querySelector("#result");
const form = document.querySelector("#form");
const input = document.querySelector("#address");

const fmt = new Intl.NumberFormat("en-US");
let currentMode = "reveal";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function link(href, text) {
  const node = document.createElement("a");
  node.href = href;
  node.target = "_blank";
  node.rel = "noreferrer";
  node.textContent = text;
  return node;
}

function shortId(id) {
  if (!id) return "—";
  return `${id.slice(0, 8)}…i${id.split("i").at(-1)}`;
}

function renderOverview(data) {
  hero.replaceChildren();
  const figures = el("div", "figures");
  const minted = el("p", "minted");
  minted.append(document.createTextNode(fmt.format(data.minted)));
  minted.append(el("span", null, ` / ${fmt.format(data.max)}`));
  const mode = data.mode || {};
  const modeId = mode.id || currentMode;
  const liveScan = Boolean(data.liveScan) || (data.stillMinting && (modeId === "reveal" || modeId === "morph" || modeId === "vault") && !data.frozen);
  const pctRaw = data.max > 0 ? (Number(data.minted) / Number(data.max)) * 100 : 0;
  const pct = Math.min(100, Math.round(pctRaw * 100) / 100);
  const pctText = `${pct.toFixed(2)}%`;
  const badgeText = data.stillMinting
    ? (liveScan ? "仍在铸造 · 约每 5 分钟更新" : "未满额")
    : "已满额";
  const badge = el("div", data.stillMinting ? "badge" : "badge full", badgeText);
  const seal = document.getElementById("seal");
  if (seal) seal.textContent = liveScan ? "扫链" : "满额";
  const figuresLeft = el("div", "figures-left");
  figuresLeft.append(minted, el("p", "pct", pctText));
  figures.append(figuresLeft, badge);
  hero.append(figures);
  if (mode.label) {
    const modeLine = el("p", "mode-current");
    modeLine.textContent = `当前口径：${mode.label}。${mode.description || ""}`;
    hero.append(modeLine);
  }
  if (data.vaultRule && (modeId === "vault" || modeId === "morph" || modeId === "reveal")) {
    hero.append(el("p", "fine", `判定规则：${data.vaultRule}`));
  }
  if (data.revealStats && (modeId === "reveal")) {
    const rs = data.revealStats;
    const tiers = el("div", "reveal-tiers");
    tiers.append(el("div", "tier ok", `已确认有效 ${fmt.format(rs.confirmedCount || 0)} 笔 · ${fmt.format(rs.confirmedAmt || 0)}`));
    tiers.append(el("div", "tier bad", `已揭示作废 ${fmt.format(rs.burnedCount || 0)} 笔 · ${fmt.format(rs.burnedAmt || 0)}`));
    tiers.append(el("div", "tier pending", `薛定谔/待揭示 ${fmt.format(rs.schrodingerCount || 0)} 笔 · ${fmt.format(rs.schrodingerAmt || 0)}`));
    hero.append(tiers);
    hero.append(el("p", "fine", "供应进度只计「已确认有效」。未花费的 P2WSH 仍是待揭示，不会把总量标成已满额。"));
  }

  const barRow = el("div", "bar-row");
  const bar = el("div", "bar");
  const fill = document.createElement("i");
  fill.style.width = `${pct}%`;
  bar.append(fill);
  barRow.append(bar, el("span", "bar-pct", pctText));
  hero.append(barRow);

  const range = data.indexRange || {};
  const cap = data.capReached && data.capReached.height != null ? data.capReached : null;
  const capHeight = range.capHeight ?? cap?.height ?? null;
  const capTime = range.capTime || cap?.time || null;
  const stats = el("div", "stats");
  const cells = [
    [fmt.format(range.deployHeight || data.protocol.deployHeight), "部署区块"],
    [fmt.format(range.firstMintHeight || data.protocol.firstMintHeight), "首铸区块"],
    [capHeight != null ? fmt.format(capHeight) : "尚未满额", "满额区块"],
    [fmt.format(data.count), "有效 mint 铭文"],
  ];
  for (const [value, label] of cells) {
    const stat = el("div", "stat");
    stat.append(el("b", null, value), el("span", null, label));
    stats.append(stat);
  }
  hero.append(stats);

  const timeline = el("div", "timeline");
  timeline.append(el("h3", null, "索引区间（上海时间）"));
  const tl = document.createElement("ul");
  tl.append(el("li", null, `部署：区块 ${fmt.format(range.deployHeight || 978866)}，${range.deployTime || data.protocol.deployTime || "2026-12-05 17:56:02"}`));
  tl.append(el("li", null, `首笔有效 mint：区块 ${fmt.format(range.firstMintHeight || 978868)}，${range.firstMintTime || data.protocol.firstMintTime || "2026-12-05 18:19:38"}`));
  if (capHeight != null) {
    tl.append(el("li", null, `有效铸造满额：区块 ${fmt.format(capHeight)}，${capTime || "—"}（达到 21,000,000）`));
  } else {
    tl.append(el("li", null, `有效铸造满额：该口径尚未满额（当前 ${fmt.format(data.minted)} / ${fmt.format(data.max)}）`));
    if (range.modeEndHeight != null) {
      tl.append(el("li", null, `该口径最后一笔有效 mint：区块 ${fmt.format(range.modeEndHeight)}，${range.modeEndTime || "—"}`));
    }
  }
  if (cap && cap.height != null && cap.beforeAmt != null) {
    tl.append(el("li", null, `满额细节：进区块 ${fmt.format(cap.height)} 前为 ${fmt.format(cap.beforeAmt)}；该块计入 ${fmt.format(cap.includedInBlock)} 笔后满额；同块再往后 ${fmt.format(cap.excludedSameBlock)} 笔因会超上限未计入。`));
  }
  timeline.append(tl);
  hero.append(timeline);

  const index = el("p", "index-line");
  const holderWhen = data.holdersUpdatedText
    ? `持有人快照时间 ${data.holdersUpdatedText}（上海）`
    : "持有人快照时间未知";
  const snapHeight = range.holderSnapshotHeight || data.scannedHeight;
  const snapTime = range.holderSnapshotTime || data.lastBlockTimeText || "—";
  const stale = !data.message || /正在启动索引|正在扫描|正在解析|正在核对/.test(data.message);
  const extra = !stale && data.message ? ` ${data.message}` : "";
  const endH = capHeight != null ? capHeight : range.modeEndHeight;
  const endT = capHeight != null ? (capTime || "—") : (range.modeEndTime || "—");
  const endLabel = capHeight != null ? "满额区块" : "该口径最后一笔有效 mint 区块";
  const scanLine = liveScan
    ? "金库口径未满时约每 5 分钟扫链更新。"
    : (data.frozen ? "金库口径已满额后不再为供应扫新铸造。" : "更新节奏见页面说明。");
  const scanDone = data.scanCompletedText || null;
  index.textContent = `有效铸造按铭文在区块顺序计入；部署区块 ${fmt.format(range.deployHeight || 978866)}，${endH != null ? `${endLabel} ${fmt.format(endH)}（${endT}，上海）` : "该口径尚未打满"}。不是把 Bitcoin 上所有地址都索引进来。持有人核对额外扫到区块 ${fmt.format(snapHeight)}（区块时间 ${snapTime}，上海）。${holderWhen}。${scanLine}${extra}`;
  hero.append(index);
  if (scanDone) {
    hero.append(el("p", "scan-stamp", `上次扫链完成：${scanDone}（上海）。上面「最后一笔有效 mint」是铭文所在区块时间，不是这次扫链刷新时间。`));
  }
  if (data.error) hero.append(el("p", "err", data.error));

  notes.replaceChildren();
  const cols = el("div", "cols");
  const left = el("div");
  left.append(el("h2", null, "这份账怎么算"));
  left.append(el("p", null, "只统计铭文正文里单独的一个 JSON：p 为 qbrc-20、op 为 mint、tick 为 qntm。amt 按铭文里的整数字符串相加，不另除以 10^18。同一铭文里拼了两段 JSON，或正文以 json 前缀开头的，不计入。未确认的内存池铭文也不计入。总量按有效 mint 铭文在区块里的顺序累加到上限，不是把区块里所有地址都算进来。"));
  if (modeId === "all" && capHeight != null) {
    left.append(el("p", null, `原口径索引区间：部署区块 978,866（2026-12-05 17:56:02，上海）→ 首铸区块 978,868（2026-12-05 18:19:38）→ 满额区块 978,978（2026-12-06 13:59:15）。进满额块前 20,502,000；块内计入 498 笔后达到 21,000,000；同块再往后 1,628 笔超上限未计入。`));
  } else if (capHeight != null) {
    left.append(el("p", null, `本口径已满额：满额区块 ${fmt.format(capHeight)}（${capTime || "—"}，上海）。`));
  } else {
    left.append(el("p", null, `本口径尚未满额。当前计入 ${fmt.format(data.count)} 笔、合计 ${fmt.format(data.minted)}；最后一笔有效 mint 在区块 ${fmt.format(range.modeEndHeight || "—")}（${range.modeEndTime || "—"}，上海）。`));
  }
  left.append(el("p", null, liveScan
    ? "金库口径尚未满额时，本站约每 5 分钟扫一次链上新块，并同时更新两种口径。地址查询可用——当前持有人按最近一次核对时铭文所在、尚未被确认花费的输出地址计算；若你贴的是付款地址，只会合并「由该付款资助打出、且归因明确」的那些独立 mint 地址，不会把无关地址并进来。"
    : "地址查询仍可用——当前持有人按快照时铭文所在、尚未被确认花费的输出地址计算；若你贴的是付款地址，只会合并「由该付款资助打出、且归因明确」的那些独立 mint 地址，不会把无关地址并进来。"));

  const right = el("div");
  right.append(el("h2", null, "部署"));
  const dl = document.createElement("dl");
  dl.className = "deploy";
  const rows = [
    ["协议", `${data.protocol.p} / ${data.protocol.tick}`],
    ["max / lim / dec", `${data.protocol.max} / ${data.protocol.lim} / ${data.protocol.dec}`],
    ["部署区块", `${fmt.format(data.protocol.deployHeight)} · ${data.protocol.deployTime}`],
    ["铭文编号", `#${fmt.format(data.protocol.deployNumber)}`],
    ["首铸编号", `#${fmt.format(data.protocol.firstMintNumber)} · 区块 ${fmt.format(data.protocol.firstMintHeight)}`],
  ];
  for (const [name, value] of rows) {
    dl.append(el("dt", null, name), el("dd", null, value));
  }
  right.append(dl);
  const links = el("p");
  links.append(link(data.links.deployTx, "部署交易"), document.createTextNode(" · "), link(data.links.deployInscription, "部署铭文"), document.createTextNode(" · "), link(data.links.firstMint, "第一笔 mint"));
  right.append(links);
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify({
    p: data.protocol.p,
    op: "deploy",
    tick: data.protocol.tick,
    max: data.protocol.max,
    lim: data.protocol.lim,
    dec: data.protocol.dec,
  }, null, 2);
  right.append(pre);
  cols.append(left, right);
  notes.append(cols);

  const caveats = el("div");
  caveats.append(el("h2", null, "请不要把它当成官方索引"));
  const list = document.createElement("ul");
  for (const item of [
    "这是个人临时账本，只读。没有铸造按钮，也不提供交易或钱包连接。",
    "qbrc-20 不是标准 BRC-20。浏览器里 2023 年的 QNTM 是另一个 ticker，这里没有用那套余额。",
    "数字来自铭文正文，不是协议官方的余额索引。",
    "未确认交易里的铭文不在已铸造总量里。",
    liveScan
      ? "金库口径未满时约每 5 分钟扫新块；转出若发生在最近一次持有人核对之后，页面要等下次扫链才会改。"
      : "供应侧已停止扫新铸造；转出若发生在持有人核对之后，页面不会自动改。",
    "与 Ord Dropz、PQSB 金库铭文无关。",
    data.excludedCount
      ? `有 ${fmt.format(data.excludedCount)} 笔相关铭文被排除，不在上面的总量里。`
      : "快照里有 2 笔格式不合格的铭文，没有计入 5484。",
  ]) list.append(el("li", null, item));
  caveats.append(list);
  if (data.excluded?.length) {
    const extra = el("p", "fine");
    extra.textContent = data.excluded.map((item) => `${shortId(item.id)}：${item.reason}`).join(" ");
    caveats.append(extra);
  }
  notes.append(caveats);
}

let page = 0;
let lastLookup = null;
const PAGE = 40;

function holderStamp(data) {
  if (data.holdersUpdatedText) {
    const prefix = data.liveScan ? "最近持有人核对时间" : "持有人快照时间";
    return el("p", "fine", `${prefix}：${data.holdersUpdatedText}（上海）。查询反映最近一次核对时的当前持有人；付款合并跟铭文当前所在地址。`);
  }
  return el("p", "fine", "持有人快照时间未知。");
}

function renderInscriptionTable(rows, withOwner) {
  if (!rows.length) return null;
  const pages = Math.ceil(rows.length / PAGE);
  page = Math.min(page, Math.max(0, pages - 1));
  const slice = rows.slice(page * PAGE, page * PAGE + PAGE);
  const wrap = el("div", "table-wrap");
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  const headers = withOwner
    ? ["铭文", "当前地址", "编号", "数量", "区块", "时间（上海）", "链接"]
    : ["铭文", "编号", "数量", "区块", "时间（上海）", "链接"];
  for (const name of headers) hr.append(el("th", null, name));
  thead.append(hr);
  table.append(thead);
  const tbody = document.createElement("tbody");
  for (const row of slice) {
    const tr = document.createElement("tr");
    const idCell = el("td", "mono");
    idCell.append(link(row.ordinals, shortId(row.id)));
    if (row.pendingSpend) idCell.append(el("div", "fine", "有一笔未确认转出，余额仍按已确认的持有人"));
    if (!withOwner && row.genesis && row.owner && row.genesis !== row.owner) {
      idCell.append(el("div", "fine", `首次接收 ${row.genesis}`));
    }
    tr.append(idCell);
    if (withOwner) tr.append(el("td", "mono", row.owner || "—"));
    tr.append(el("td", "mono", row.number == null ? "—" : `#${fmt.format(row.number)}`));
    tr.append(el("td", "mono", fmt.format(row.amt)));
    tr.append(el("td", "mono", row.block == null ? "—" : fmt.format(row.block)));
    tr.append(el("td", null, row.time || "—"));
    const links = el("td");
    links.append(link(row.mempool, "交易"), document.createTextNode(" · "), link(row.ordinals, "铭文"));
    tr.append(links);
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  const frag = document.createDocumentFragment();
  frag.append(wrap);
  if (pages > 1) {
    const pager = el("div", "pager");
    const prev = document.createElement("button");
    prev.type = "button";
    prev.textContent = "上一页";
    prev.disabled = page === 0;
    prev.addEventListener("click", () => { page -= 1; renderResult(lastLookup); });
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = "下一页";
    next.disabled = page >= pages - 1;
    next.addEventListener("click", () => { page += 1; renderResult(lastLookup); });
    pager.append(prev, el("span", null, `${page + 1} / ${pages}`), next);
    frag.append(pager);
  }
  return frag;
}

function renderResult(data) {
  lastLookup = data;
  result.replaceChildren();
  const hasHold = data.count > 0;
  const hasFunded = (data.fundedCount || 0) > 0;
  const head = el("h3", null, hasHold || hasFunded ? "查询结果" : "没有查到");
  result.append(head);
  result.append(holderStamp(data));
  if (data.partial) result.append(el("div", "warn", data.message));

  if (!hasHold && !hasFunded && !data.transferredAway && !data.unresolvedHere) {
    result.append(el("div", "empty", "这个地址在目前已索引的有效 qntm mint 里没有余额，也不是已归因的付款地址。"));
    if (!data.partial) result.append(el("p", "fine", data.message));
    return;
  }

  if (hasHold) {
    result.append(el("h4", null, "当前持有"));
    result.append(el("p", "balance", `${fmt.format(data.balance)} qntm`));
    result.append(el("p", null, `${fmt.format(data.count)} 笔铭文。${data.ownershipLabel}。`));
  }

  if (hasFunded) {
    result.append(el("h4", null, "由该付款地址资助打出的有效 mint"));
    result.append(el("p", "balance", `${fmt.format(data.fundedBalance)} qntm`));
    result.append(el("p", null, `共 ${fmt.format(data.fundedCount)} 笔，目前在这些独立地址上（按铭文当前持有人合并，不把无关地址算进来）。`));
    if (data.fundedDestinations?.length) {
      const list = document.createElement("ul");
      list.className = "destinations";
      for (const dest of data.fundedDestinations) {
        const item = document.createElement("li");
        item.append(el("code", "mono", dest.address), document.createTextNode(` · ${fmt.format(dest.count)} 笔 · ${fmt.format(dest.balance)} qntm`));
        list.append(item);
      }
      result.append(list);
    }
  }

  if (!data.partial) result.append(el("p", "fine", data.message));
  if (data.transferredAway) {
    result.append(el("p", null, `另有 ${fmt.format(data.transferredAway)} 笔最初打到该地址，但已经转出，不计入上面的余额。`));
  }
  if (data.unresolvedHere) {
    result.append(el("p", null, `另有 ${fmt.format(data.unresolvedHere)} 笔只能确认是打到该地址（首次接收），当前持有人还没跟上，这几笔没有计入余额。`));
  }

  const tableRows = hasHold ? data.inscriptions : (data.funded || []);
  const table = renderInscriptionTable(tableRows, !hasHold && hasFunded);
  if (table) result.append(table);
}

let overviewCache = null;
let holdersCache = null;
let holdersPromise = null;
let fundersCache = null;
let fundersPromise = null;
let funderListCache = null;
let funderListPromise = null;
let listPage = 0;
let listFilter = "";
let listHighlight = null;
const LIST_PAGE = 25;

function modeFromUrl() {
  const params = new URLSearchParams(location.search);
  const q = params.get("mode");
  const alias = { vault: "morph" };
  const norm = (v) => alias[v] || v;
  if (q === "all" || q === "reveal" || q === "morph" || q === "vault") return norm(q);
  const hash = location.hash.replace(/^#/, "");
  if (hash.startsWith("mode=")) {
    const v = hash.slice(5);
    if (v === "all" || v === "reveal" || v === "morph" || v === "vault") return norm(v);
  }
  return "reveal";
}

function setModeInUrl(mode) {
  const url = new URL(location.href);
  url.searchParams.set("mode", mode);
  history.replaceState(null, "", url);
}

function modeDataPath(file) {
  return `data/modes/${currentMode}/${file}`;
}

function clearModeCaches() {
  overviewCache = null;
  holdersCache = null;
  holdersPromise = null;
  fundersCache = null;
  fundersPromise = null;
  funderListCache = null;
  funderListPromise = null;
  listHighlight = null;
}

function syncModeBar() {
  const note = document.querySelector("#mode-note");
  for (const btn of document.querySelectorAll(".mode-switch [data-mode]")) {
    const selected = btn.getAttribute("data-mode") === currentMode;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
  }
  if (note) {
    const notes = {
      reveal: "默认按部署者提交-揭示口径：已花费且揭开为官方 PQSB 模板才算已确认有效；揭开非 PQSB 作废；未花费为薛定谔/待揭示。",
      morph: "金库形态预统计：按一次性 P2WSH、每地址仅一个铸造 UTXO 预估，未揭示的也计入，不是最终确认。",
      vault: "金库形态预统计：按一次性 P2WSH、每地址仅一个铸造 UTXO 预估，未揭示的也计入，不是最终确认。",
      all: "原口径：只要铭文 JSON 规范且未超 max 即计入，不要求打进 PQSB 金库。",
    };
    note.textContent = notes[currentMode] || notes.reveal;
  }
}

function normalizeClientAddress(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 90) return null;
  if (/^bc1/i.test(trimmed)) return trimmed.toLowerCase();
  if (/^[13][1-9A-HJ-NP-Za-km-z]{24,33}$/.test(trimmed)) return trimmed;
  return null;
}

async function loadHolders() {
  if (holdersCache) return holdersCache;
  if (!holdersPromise) {
    holdersPromise = fetch(modeDataPath("holders.json"), { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("持有人索引读取失败");
        holdersCache = await response.json();
        return holdersCache;
      })
      .catch((error) => {
        holdersPromise = null;
        throw error;
      });
  }
  return holdersPromise;
}

async function loadFunders() {
  if (fundersCache) return fundersCache;
  if (!fundersPromise) {
    fundersPromise = fetch(modeDataPath("funders.json"), { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("付款归因读取失败");
        fundersCache = await response.json();
        return fundersCache;
      })
      .catch((error) => {
        fundersPromise = null;
        throw error;
      });
  }
  return fundersPromise;
}

async function loadFunderList() {
  if (funderListCache) return funderListCache;
  if (!funderListPromise) {
    funderListPromise = fetch(modeDataPath("funder-list.json"), { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("付款地址列表读取失败");
        funderListCache = await response.json();
        return funderListCache;
      })
      .catch((error) => {
        funderListPromise = null;
        throw error;
      });
  }
  return funderListPromise;
}

function lookupAddress(address, holders, funders, overview) {
  const row = holders[address];
  const funded = funders[address];
  const baseMessage = "余额按当前持有人计算；付款地址只会合并该付款资助打出、且归因明确的有效 mint。数字只含当前所选统计口径。";

  if (!row && !funded) {
    return {
      address,
      partial: !overview.addressReady,
      ownership: "current",
      ownershipLabel: "当前持有人",
      balance: 0,
      count: 0,
      inscriptions: [],
      fundedBalance: 0,
      fundedCount: 0,
      funded: [],
      fundedDestinations: [],
      transferredAway: 0,
      transferred: [],
      unresolvedHere: 0,
      holdersUpdatedAt: overview.holdersUpdatedAt || null,
      holdersUpdatedText: overview.holdersUpdatedText || null,
      scannedHeight: overview.scannedHeight,
      lastBlockTimeText: overview.lastBlockTimeText,
      message: "在当前口径下，这个地址没有余额，也不是已归因的付款地址。",
    };
  }

  const heldIds = new Set((row?.inscriptions || []).map((item) => item.id));
  const fundedRows = (funded?.inscriptions || []).filter((item) => !heldIds.has(item.id));

  return {
    address,
    partial: !overview.addressReady,
    ownership: "current",
    ownershipLabel: "当前持有人",
    balance: row?.balance || 0,
    count: row?.count || 0,
    inscriptions: row?.inscriptions || [],
    fundedBalance: fundedRows.reduce((sum, item) => sum + item.amt, 0),
    fundedCount: fundedRows.length,
    funded: fundedRows,
    fundedDestinations: funded?.destinations || [],
    transferredAway: row?.transferredAway || 0,
    transferred: row?.transferred || [],
    unresolvedHere: row?.unresolvedHere || 0,
    holdersUpdatedAt: overview.holdersUpdatedAt || null,
    holdersUpdatedText: overview.holdersUpdatedText || null,
    scannedHeight: overview.scannedHeight,
    lastBlockTimeText: overview.lastBlockTimeText,
    message: baseMessage,
  };
}

function filteredFunderRows(list) {
  const rows = list.rows || [];
  const q = listFilter.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((row) => row.address.toLowerCase().includes(q));
}

function renderFunderList() {
  const box = document.querySelector("#holder-list-body");
  if (!box || !funderListCache) return;
  const all = funderListCache.rows || [];
  const rows = filteredFunderRows(funderListCache);
  const pages = Math.max(1, Math.ceil(rows.length / LIST_PAGE));
  if (listHighlight) {
    const idx = rows.findIndex((row) => row.address === listHighlight);
    if (idx >= 0) listPage = Math.floor(idx / LIST_PAGE);
  }
  listPage = Math.min(Math.max(0, listPage), pages - 1);
  const slice = rows.slice(listPage * LIST_PAGE, listPage * LIST_PAGE + LIST_PAGE);

  box.replaceChildren();
  const tools = el("div", "list-tools");
  const filter = document.createElement("input");
  filter.type = "search";
  filter.placeholder = "在列表里筛选付款地址…";
  filter.value = listFilter;
  filter.setAttribute("aria-label", "筛选付款地址");
  filter.addEventListener("input", () => {
    const startPos = filter.selectionStart;
    const endPos = filter.selectionEnd;
    listFilter = filter.value;
    listPage = 0;
    renderFunderList();
    const again = document.querySelector(".list-tools input");
    if (again) {
      again.focus();
      const max = again.value.length;
      again.setSelectionRange(Math.min(startPos, max), Math.min(endPos, max));
    }
  });
  tools.append(filter);
  box.append(tools);

  const summary = el("p", "summary");
  const unattr = funderListCache.unattributedCount
    ? `另有 ${fmt.format(funderListCache.unattributedCount)} 笔、共 ${fmt.format(funderListCache.unattributedAmt)} qntm 无法唯一归因到付款地址，没有进入本表。`
    : "";
  summary.textContent = listFilter
    ? `当前口径下共 ${fmt.format(all.length)} 个付款地址，筛选后 ${fmt.format(rows.length)} 个。${unattr}`
    : `当前口径下共 ${fmt.format(all.length)} 个付款地址，按合并余额从高到低排列。${unattr}`;
  box.append(summary);

  if (!rows.length) {
    box.append(el("div", "empty", "当前口径下没有符合条件的付款地址。"));
    return;
  }

  const wrap = el("div", "table-wrap");
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  for (const name of ["付款地址", "合并余额（qntm）", "有效 mint", "独立地址"]) hr.append(el("th", null, name));
  thead.append(hr);
  table.append(thead);
  const tbody = document.createElement("tbody");
  for (const row of slice) {
    const tr = document.createElement("tr");
    if (row.address === listHighlight) tr.className = "is-current";
    tr.tabIndex = 0;
    tr.addEventListener("click", () => selectFunder(row.address));
    tr.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectFunder(row.address);
      }
    });
    tr.append(el("td", "addr", row.address));
    tr.append(el("td", "amt", fmt.format(row.balance)));
    tr.append(el("td", "amt", fmt.format(row.count)));
    tr.append(el("td", "amt", fmt.format(row.destinationCount)));
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  box.append(wrap);

  if (pages > 1) {
    const pager = el("div", "pager");
    const prev = document.createElement("button");
    prev.type = "button";
    prev.textContent = "上一页";
    prev.disabled = listPage === 0;
    prev.addEventListener("click", () => { listPage -= 1; renderFunderList(); });
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = "下一页";
    next.disabled = listPage >= pages - 1;
    next.addEventListener("click", () => { listPage += 1; renderFunderList(); });
    pager.append(prev);
    for (let i = 0; i < pages; i += 1) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = String(i + 1);
      btn.disabled = i === listPage;
      btn.addEventListener("click", () => { listPage = i; renderFunderList(); });
      pager.append(btn);
    }
    pager.append(el("span", null, `${listPage + 1} / ${pages}`), next);
    box.append(pager);
  }

  if (listHighlight) {
    const current = box.querySelector("tr.is-current");
    if (current) current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

function selectFunder(address) {
  listHighlight = address;
  input.value = address;
  form.requestSubmit();
  document.querySelector("#result")?.scrollIntoView({ block: "start", behavior: "smooth" });
}

function revealFunderInList(address) {
  if (!funderListCache) return;
  const exists = (funderListCache.rows || []).some((row) => row.address === address);
  if (!exists) {
    listHighlight = null;
    renderFunderList();
    return;
  }
  listHighlight = address;
  listFilter = "";
  renderFunderList();
}

async function loadOverview() {
  const response = await fetch(modeDataPath("overview.json"), { cache: "no-store" });
  if (!response.ok) throw new Error("概览读取失败");
  overviewCache = await response.json();
  renderOverview(overviewCache);
  syncModeBar();
  // holders.json / funders.json can be 15MB+ in some modes; only load them on lookup.
  await loadFunderList().then(renderFunderList);
}

async function switchMode(mode) {
  if (mode === "vault") mode = "morph";
  if (mode !== "reveal" && mode !== "morph" && mode !== "all") return;
  if (mode === currentMode && overviewCache) return;
  currentMode = mode;
  setModeInUrl(mode);
  clearModeCaches();
  for (const btn of document.querySelectorAll(".mode-switch [data-mode]")) {
    btn.disabled = true;
  }
  hero.replaceChildren(el("p", "loading", "正在切换口径…"));
  document.querySelector("#holder-list-body")?.replaceChildren(el("p", "loading", "正在读取付款地址列表…"));
  result.replaceChildren();
  try {
    await loadOverview();
    if (input.value.trim()) form.requestSubmit();
  } finally {
    for (const btn of document.querySelectorAll(".mode-switch [data-mode]")) {
      btn.disabled = false;
    }
    syncModeBar();
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  page = 0;
  const button = form.querySelector("button");
  button.disabled = true;
  result.replaceChildren(el("p", null, "正在查询…"));
  try {
    const address = normalizeClientAddress(input.value);
    if (!address) {
      result.replaceChildren(el("div", "err", "请输入主网 Bitcoin 地址：bc1（原生隔离见证或 Taproot）、1 开头或 3 开头。"));
      return;
    }
    if (!overviewCache) await loadOverview();
    result.replaceChildren(el("p", null, "正在查询（首次在该口径下查询可能要加载较大的地址索引，请稍候）…"));
    const [holders, funders] = await Promise.all([loadHolders(), loadFunders()]);
    const data = lookupAddress(address, holders, funders, overviewCache);
    const url = new URL(location.href);
    url.searchParams.set("address", data.address);
    url.searchParams.set("mode", currentMode);
    history.replaceState(null, "", url);
    renderResult(data);
    if (data.fundedCount || (funderListCache && (funderListCache.rows || []).some((row) => row.address === data.address))) {
      revealFunderInList(data.address);
    }
  } catch {
    result.replaceChildren(el("div", "err", "查询失败，请再试一次。"));
  } finally {
    button.disabled = false;
  }
});

currentMode = modeFromUrl();
setModeInUrl(currentMode);
syncModeBar();
document.querySelector(".mode-switch")?.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-mode]");
  if (!btn) return;
  switchMode(btn.getAttribute("data-mode")).catch(() => {
    hero.replaceChildren(el("p", "err", "切换口径失败。"));
  });
});

const params = new URLSearchParams(location.search);
if (params.get("address")) input.value = params.get("address");

loadOverview()
  .then(() => {
    if (params.get("address")) form.requestSubmit();
  })
  .catch(() => {
    hero.replaceChildren(el("p", "err", "账本暂时读不出来。"));
  });
