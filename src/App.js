import React, {
  useState,
  useMemo,
  useEffect,
  useRef,
  useCallback,
} from "react";
import {
  Trash2,
  BarChart3,
  Search,
  Package,
  FileSpreadsheet,
  TrendingUp,
  CheckCircle2,
  AlertTriangle,
  Settings,
  Download,
  UploadCloud,
  AlertCircle,
  Lock,
  Loader2,
  Layers,
  Sun,
  Moon,
  ChevronDown,
  ChevronUp,
  Users,
  X,
  Info,
} from "lucide-react";
import {
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RTooltip,
  ResponsiveContainer,
  ComposedChart,
  Bar,
  Line,
  /* lucide 也有 PieChart（圖示），recharts 的另取名 */
  PieChart as RPieChart,
  Pie,
  Cell,
  ReferenceArea,
  ReferenceLine,
} from "recharts";
import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signInAnonymously } from "firebase/auth";
import {
  getFirestore,
  doc,
  collection,
  onSnapshot,
  setDoc,
  getDoc,
  deleteDoc,
  serverTimestamp,
} from "firebase/firestore";

/* ─── Firebase Config ─────────────────────────────────────────── */
const FBC = {
  apiKey: "AIzaSyBGWCKe1mw87g_KRtt-Ar3ffeAExOoYJrg",
  authDomain: "enterprise-e7704.firebaseapp.com",
  projectId: "enterprise-e7704",
  storageBucket: "enterprise-e7704.firebasestorage.app",
  messagingSenderId: "435446255525",
  appId: "1:435446255525:web:7f1727440a507d7add224c",
};
const FSPC = { collection: "warrooms", docId: "unified_profit_center_v1" };
/* 舊版單一 doc 的訂單來源：只給 forceLegacyRestore（救援用）讀；自動遷移已於 2026-09-23 拿掉 */
const FSPC_SL_ORD = { collection: "warrooms", docId: "unified_sl_orders_v1" };
const FSPC_SP_ORD = { collection: "warrooms", docId: "unified_sp_orders_v1" };

/* 新的按月拆分 collection */
const SL_MONTHLY_COLL = "sl_orders_monthly";
const SP_MONTHLY_COLL = "sp_orders_monthly";
const POS_MONTHLY_COLL = "pos_orders_monthly";

/* ─── 門市 POS：通路分類（吃交易明細「付款方式」欄） ─────────── */
const POS_CHANNELS = [
  { key: "retail", label: "現場零售" },
  { key: "dealer", label: "經銷·老客價" },
  { key: "phone", label: "電話訂購" },
  { key: "omnichat", label: "Omnichat" },
  { key: "partner", label: "合作通路" },
  { key: "corp", label: "企業採購" },
];
const posChannelOf = (payMethod) => {
  const p = String(payMethod || "");
  if (p.includes("經銷") || p.includes("老客")) return "dealer";
  if (p.includes("電話")) return "phone";
  if (/omnichat/i.test(p)) return "omnichat";
  if (p.includes("合作")) return "partner";
  if (p.includes("企業")) return "corp";
  return "retail";
};
const posChannelLabel = (key) =>
  POS_CHANNELS.find((c) => c.key === key)?.label || "現場零售";
/* 老客單判定（老闆 2026-10-26：「用公版 才是 老顧客」）：單裡任何一行商品名含「公版」＝老客單 */
const posIsGongbanOrder = (order) =>
  (order?.items || []).some((it) => String(it?.name || "").includes("公版"));
/* 公版單歸經銷·老客價（老闆 2026-10-26「搬」）：付款方式判成現場零售、但單裡有公版品項的單，
   計算時改算經銷·老客價（公版＝老客價商品，跟老闆自己打的經銷單是同一群客人、同一種價）。
   只在讀取端換（期間彙總／月表／總覽趨勢），雲端原始資料的 channel 不動、隨時可改回；
   寫入（發票覆寫、鎖定、重置、匯入合併）一律用原始 posOrders */
const posEffectiveOrders = (orders) => {
  const out = {};
  Object.entries(orders || {}).forEach(([k, o]) => {
    /* 跟 posData 歸桶同一套：channel 缺漏或不認得的值也算現場零售 */
    const ch =
      o && POS_CHANNELS.some((c) => c.key === o.channel) ? o.channel : "retail";
    out[k] =
      o && ch === "retail" && posIsGongbanOrder(o)
        ? { ...o, channel: "dealer", gongbanMoved: true }
        : o;
  });
  return out;
};
/* 交接檔七的通路表裡「歸現場零售」的付款方式。比不到這張表、又被 posChannelOf 落到 retail 的
   （例：foodpanda）匯入時要點名，不能無聲灌進現場零售（2026-09-23 盤查 C02） */
const POS_RETAIL_PAY_KNOWN = /現金|信用卡|LINE\s*Pay|轉帳|ATM|宅配|超商|貨到付款/i;
/* 測試單門檻：金額 ≤ 此值視為測試（LINE Pay 1 元那類），預設排除計算 */
const POS_TEST_MAX = 10;
/* 門市刷卡手續費（老闆 2026-11-01「門市刷卡 2.0%」＝SHOPLINE Payments「POS 信用卡（線下刷卡機）」
   國內外都 2.0%，2026-06-25 起）。付款方式含「信用卡」的單照營收扣，其他付款方式不扣。
   交易明細只存最後一列的付款方式；10 月刷卡 14 張全是單筆交易、整單刷卡，沒有混合付款 */
const POS_CARD_FEE = { from: "2026-06-25", rate: 0.02 };
const posPayFeeRate = (payMethod, date) =>
  String(payMethod || "").includes("信用卡") &&
  String(date || "") >= POS_CARD_FEE.from
    ? POS_CARD_FEE.rate
    : 0;
/* 門市發票判定（老闆 2026-08-18）：POS 只對電子支付自動帶發票號碼；企業客戶常走 SHOPLINE
   線上「新增獨立發票」自訂品名，POS 匯出裡沒有號碼——所以再看備註／統編／通路：
   ① 有發票號碼 ② 交易明細填了統編 ③ 備註寫到「發票／公司戶／統編／三聯／二聯」
   ④ 通路＝企業採購 或 合作通路（老闆 2026-08-18：這兩個通路都一定開發票）。
   備註若寫「不開／免開／不用發票」則一律視為未開。
   回傳 { has, src }，src 供畫面標示來源；另有逐單手動覆寫（invoiceOverride） */
/* 否定只認「發票」本身：「無統編／不用統編／不需三聯」在台灣零售通常是「開二聯、不打統編」，不是不開發票 */
const POS_INVOICE_NEG = /(不|免|無|沒|未)\s*(用|需|要|開|開立|需要)?\s*發票|發票\s*(不用|免|不開|不需)/;
const POS_INVOICE_POS = /發票|公司戶|統編|三聯|二聯|invoice/i;
const posInvoiceOf = ({ invoiceNo, taxId, remark, channel }) => {
  const r = String(remark || "");
  if (POS_INVOICE_NEG.test(r)) return { has: false, src: "備註註明不開" };
  if (invoiceNo) return { has: true, src: `號碼 ${invoiceNo}` };
  if (taxId) return { has: true, src: `統編 ${taxId}` };
  if (POS_INVOICE_POS.test(r)) return { has: true, src: "備註" };
  if (channel === "corp") return { has: true, src: "企業採購通路" };
  if (channel === "partner") return { has: true, src: "合作通路" };
  return { has: false, src: "" };
};
/* 匯入時「交易有、明細沒有」的單分兩種講（2026-11-30 老闆匯 11 月看到「7 張不算毛利」來問）：
   kept＝雲端先前已有完整商品明細——多半是預訂單跨月付款：交易明細照付款日抓得到、訂單明細照開單日抓不到；
         合併時沿用舊明細（見 processPOSParsed「保留舊明細」那段），毛利照算、不用補匯。
   missing＝雲端也沒有明細，才是真的「先以營收入帳、不算毛利、要補匯」。
   skip＝只看到退貨列的舊單（refundOnlyIds），另有一句提示，這裡兩邊都不算 */
const posSplitOrphans = (orphanIds, prevOrders, skip) => {
  const kept = [];
  const missing = [];
  (orphanIds || []).forEach((oid) => {
    const hasOld = ((prevOrders || {})[oid]?.items || []).length > 0;
    if (hasOld && skip && skip.has(oid)) return;
    (hasOld ? kept : missing).push(oid);
  });
  return { kept, missing };
};

/* 依 YYYY-MM 把訂單分組 */
const groupOrdersByMonth = (orders) => {
  const byMonth = {};
  Object.entries(orders || {}).forEach(([id, o]) => {
    const ym = String(o?.date || "").substring(0, 7) || "unknown";
    if (!byMonth[ym]) byMonth[ym] = {};
    byMonth[ym][id] = o;
  });
  return byMonth;
};

/* ─── Constants ────────────────────────────────────────────────── */
/* 官網金流費率（2026-11-01 照老闆貼的 SHOPLINE Payments 後台「查看費率」）。
   每種付款方式是一張分段表，取訂單日期當時生效的那一段（from 起含當天；沒寫 from＝最早那段）。
   intl＝國外卡費率：匯出報表沒有發卡國家，用「海外配送」代理（2026 鏡像實測信用卡＋Apple Pay：
   海外配送 181/199 張是外國卡、國內配送 1,144/1,203 張是台灣卡）。
   - 信用卡 0 期：國內 2.0%／國外 3.5% 自 2026-06-25 生效；之前後台沒列，維持原本的 2.2%
   - 分期：報表沒有期數（3 期 2.4%、6 期 3.7%），用 2026 實際組合加權 2.93%
     （3 期 21 張 105,461／6 期 17 張 71,775）
   - LINE Pay：2026-03-31 起改走 SHOPLINE Payments 2.625%；之前是 LINE Pay 直連，維持原本的 2.3%
   - 街口 2.5%、Apple Pay 國內 2.2%／國外 3.5%、ATM 1%：2026-01-01 起
   比對照物件順序，「信用卡分期」要排在「信用卡」前面 */
const SL_PAYMENT_RATES = {
  信用卡分期: [{ rate: 0.0293, flat: 0 }],
  信用卡: [
    { rate: 0.022, flat: 0 },
    { from: "2026-06-25", rate: 0.02, intl: 0.035, flat: 0 },
  ],
  "LINE Pay": [
    { rate: 0.023, flat: 0 },
    { from: "2026-03-31", rate: 0.02625, flat: 0 },
  ],
  街口: [{ rate: 0.025, flat: 0 }],
  "7-11": [{ rate: 0, flat: 0 }],
  全家: [{ rate: 0, flat: 0 }],
  "宅配（貨到付款）": [{ rate: 0.01, flat: 0 }],
  ApplePay: [{ rate: 0.022, intl: 0.035, flat: 0 }],
  "Apple Pay": [{ rate: 0.022, intl: 0.035, flat: 0 }],
  銀行轉帳: [{ rate: 0.01, flat: 0 }],
  ATM: [{ rate: 0.01, flat: 0 }],
  PayPal: [{ rate: 0.044, flat: 10 }],
  WeChat: [{ rate: 0.0275, flat: 0 }],
  /* 官網報表裡的 POS 單（付款方式「實體商店」）：零金流費 */
  實體商店: [{ rate: 0, flat: 0 }],
};
const SL_SHIPPING_RATES = {
  "7-11": 65,
  全家: 65,
  宅配: 120,
  /* 門市取貨／自取：零運費（要排在宅配之前無所謂，名稱不重疊） */
  實體商店: 0,
  自取: 0,
};
/* 順豐（官網三個選項：港澳／中國／新加坡）另算，不走上面的固定表（老闆 2026-12-06「改」）：
   有收運費＝成本記客人付的運費（官網級距 12-06 已照順豐帳單調到大致打平）；
   免運單＝記帳單實付平均（2024-10～2026-11 順豐月結帳單用託運單號逐張對回官網訂單：
   港澳免運單平均 571、中國 703；新加坡沒有常態免運，用 800）。
   取代 2026-09-23「海外免運單運費記 0」——那條只剩 EMS／FedEx 沿用（沒有帳單可對）。
   比對照陣列順序，比不到目的地的順豐單用第一格並標 ⚠ */
const SL_SF_FREE_COST = [
  ["香港", 570],
  ["澳門", 570],
  ["中國", 700],
  ["新加坡", 800],
];
const slSF = (dlv) => /順豐|SF-EXPRESS/i.test(String(dlv || ""));
/* 國際單：運費收入已含在付款總金額，成本＝該筆運費收入（比對不分大小寫）。
   SHOPLINE 實際名稱：「國際快捷（Express Mail Service）」「FedEx 國際快遞（美國）」 */
const SL_INTL_METHODS = [
  "EMS",
  "EXPRESS MAIL",
  "FEDEX",
  "DHL",
  "UPS",
  "國際",
  "海外",
  "中國",
  "新加坡",
  "國外",
];
/* 送貨方式比不到對照表時的後備運費——只在真的比不到時用，並在明細標 ⚠ */
const SL_SHIP_FALLBACK = 120;
const slIntl = (dlv) => {
  const d = String(dlv || "").toUpperCase();
  return SL_INTL_METHODS.some((k) => d.includes(k.toUpperCase()));
};
const slShipRate = (dlv) => {
  const d = String(dlv || "").toUpperCase();
  for (const [k, v] of Object.entries(SL_SHIPPING_RATES))
    if (d.includes(k.toUpperCase())) return v;
  return null;
};
/* 國外卡代理：國際單＋順豐（官網的順豐三個選項都寄海外：港澳／中國／新加坡） */
const slOverseas = (dlv) => slIntl(dlv) || slSF(dlv);
/* 順豐運費成本：回傳 { cost, free, known }（不是順豐回 null） */
const slSfCost = (dlv, shippingIncome) => {
  if (!slSF(dlv)) return null;
  const si = numOrZero(shippingIncome);
  if (si > 0) return { cost: si, free: false, known: true };
  const d = String(dlv || "");
  const hit = SL_SF_FREE_COST.find(([k]) => d.includes(k));
  return {
    cost: (hit || SL_SF_FREE_COST[0])[1],
    free: true,
    known: !!hit,
  };
};
/* 回傳 { rate, flat }；比不到回 null。沒給日期＝用最新一段 */
const slPayRate = (pay, date, overseas) => {
  const p = String(pay || "");
  const d = String(date || "");
  for (const [k, segs] of Object.entries(SL_PAYMENT_RATES)) {
    if (!p.includes(k)) continue;
    let seg = segs[0];
    segs.forEach((s) => {
      if (!s.from || !d || d >= s.from) seg = s;
    });
    return {
      rate: overseas && seg.intl != null ? seg.intl : seg.rate,
      flat: seg.flat || 0,
    };
  }
  return null;
};

/* KPI 2026-08-25 老闆拍板（用儀表板現行口徑計價）：官網 15、蝦皮 10、門市統一 12、
   總覽固定目標 12（綠 ≥12／黃 10–12 成長油門帶／紅 <10）。營業費為老闆自調值勿改。
   2026-09-03 補述：10% 是地板不是目標，10–12 那 2 個百分點（≈84 萬/年）刻意留給
   加碼投放；煞車＝邊際 ROAS <3、或淨利真的碰到 10%。9 月起執行。 */
const DEFAULT_FP_SL = {
  opExpense: "30.0",
  tax: "6.2",
  targetNet: "15.0",
  posTargetNet: "12.0",
};
const DEFAULT_FP_SP = { opExpense: "30.0", tax: "6.2", targetNet: "10.0" };
/* 讀回來的參數有空字串或非數字（舊版清空欄位寫進去的）就退回預設，不讓它變成 0%（F07） */
const fpWithDefaults = (defaults, stored) => {
  const o = { ...defaults, ...(stored || {}) };
  Object.keys(defaults).forEach((k) => {
    const t = String(o[k] ?? "").trim();
    if (t === "" || !Number.isFinite(Number(t))) o[k] = defaults[k];
  });
  return o;
};

const SK = {
  platform: "upc_platform_v1",
  slFp: "upc_sl_fee_params_v1",
  spFp: "upc_sp_fee_params_v1",
  slCosts: "upc_sl_costs_v1",
  spCosts: "upc_sp_costs_v1",
  slOrders: "upc_sl_orders_v1",
  spOrders: "upc_sp_orders_v1",
  commissions: "upc_commissions_v1",
  components: "upc_components_v1",
  slRecipes: "upc_sl_recipes_v1",
  spRecipes: "upc_sp_recipes_v1",
  posOrders: "upc_pos_orders_v1",
  posCosts: "upc_pos_costs_v1",
  posRecipes: "upc_pos_recipes_v1",
  posRatios: "upc_pos_ratios_v1",
  posIncluded: "upc_pos_included_v1",
  theme: "upc_theme_v1",
  impLast: "upc_import_last_v1",
};

/* ─── Utility Functions ────────────────────────────────────────── */
const fmt$ = (v) =>
  new Intl.NumberFormat("zh-TW", {
    style: "currency",
    currency: "TWD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Number(v || 0));
const fmtP = (v) => `${((Number(v) || 0) * 100).toFixed(2)}%`;
/* 帶小數的金額（原料庫/配方用）：最多 2 位、整數不補零 */
const fmt$d = (v) =>
  new Intl.NumberFormat("zh-TW", {
    style: "currency",
    currency: "TWD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(Number(v || 0));
const numOrZero = (v) => {
  const n = parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const safeText = (v) => String(v ?? "").trim();
/* 今天所在的年／月（畫面預設期間用）。老闆 2026-09-03：進來就要停在當月，
   沒資料就顯示空白等匯入，不要自動退回上個月或整年 */
const nowYM = () => {
  const d = new Date();
  return { y: String(d.getFullYear()), m: String(d.getMonth() + 1).padStart(2, "0") };
};
/* 欄名比對：忽略所有空白字元。平台偶爾會把「退貨 / 退款狀態」改成「退貨/退款狀態」，
   精確比對會靜默失效（整欄變 0／空字串）而且不會有任何警告 */
const nzKey = (s) => safeText(s).replace(/\s+/g, "");
const nzIndex = (hdrs, name) => {
  const t = nzKey(name);
  return (hdrs || []).findIndex((h) => nzKey(h) === t);
};
/* 日期正規化：容忍 2026/1/5、2026-1-5、含時間字串，一律轉成 YYYY-MM-DD */
const normDate = (raw) => {
  const s = safeText(raw).split(" ")[0].split("T")[0].replace(/\//g, "-");
  const p = s.split("-");
  if (p.length === 3 && p[0].length === 4) {
    const d = `${p[0]}-${p[1].padStart(2, "0")}-${p[2].padStart(2, "0")}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  }
  /* 無法辨識的內容一律進 1970 保底桶（會出現在年份選單，異常看得見），
     不原樣存入以免訂單被所有年月篩選靜默吞掉 */
  return "1970-01-01";
};
const jp = (s, f) => {
  try {
    return JSON.parse(s);
  } catch {
    return f;
  }
};
const gl = (k, f) => {
  try {
    const r = window.localStorage.getItem(k);
    return r ? jp(r, f) : f;
  } catch {
    return f;
  }
};
/* 訂單本機快取保留的月數（含本月）：只影響開頁那一下先畫出來的內容，雲端到齊後就是全量 */
const CACHE_MONTHS = 6;
const recentOrdersForCache = (orders, now = new Date()) => {
  const d = new Date(now.getFullYear(), now.getMonth() - (CACHE_MONTHS - 1), 1);
  const cut = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  const out = {};
  Object.entries(orders || {}).forEach(([k, o]) => {
    if (String(o?.date || "").slice(0, 7) >= cut) out[k] = o;
  });
  return out;
};
/* 自訂區間剛好是一個會計年度（4/1～翌年 3/31）就回傳起始年，選單顯示 FY 而不是「自訂區間」 */
const fyOfRange = (range) => {
  const m = /^(\d{4})-04-01$/.exec(range?.from || "");
  return m && range?.to === `${Number(m[1]) + 1}-03-31` ? Number(m[1]) : null;
};
/* 區間是不是整月（1 號起、月底止）：整月才能用月度淨利畫趨勢線 */
const isWholeMonthRange = (range) => {
  const f = /^(\d{4})-(\d{2})-01$/.exec(range?.from || "");
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(range?.to || "");
  if (!f || !t) return false;
  return Number(t[3]) === new Date(Number(t[1]), Number(t[2]), 0).getDate();
};
/* 寫不進去（容量滿）就把舊值一併移除：寧可沒有本機快取（開頁等雲端），
   也不要留一份過期的舊版在開頁時先被畫出來（2026-09-23 盤查 F33，約 12 月會滿） */
const sl_s = (k, v) => {
  try {
    window.localStorage.setItem(k, JSON.stringify(v));
    return true;
  } catch {
    try {
      window.localStorage.removeItem(k);
    } catch {}
    return false;
  }
};
const gcid = () => {
  const K = "upc_client_id_v1";
  /* localStorage 被封鎖（私密模式／企業政策）時不能讓整頁在 mount 就炸，退回記憶體 id */
  try {
    const e = window.localStorage.getItem(K);
    if (e) return e;
  } catch {}
  const n = `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    window.localStorage.setItem(K, n);
  } catch {}
  return n;
};
/* 鍵序無關的序列化：用來比對「內容有沒有變」（雲端 echo／兩台互寫時不被鍵序或時間戳騙） */
const metaCoreOf = (m) => {
  if (!m || typeof m !== "object") return null;
  const rest = { ...m };
  delete rest.updatedAtMs;
  delete rest.updatedBy;
  return stableStringify(deepClean(rest));
};
const stableStringify = (v) =>
  JSON.stringify(v, (k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.keys(val)
          .sort()
          .reduce((a, key) => {
            a[key] = val[key];
            return a;
          }, {})
      : val
  );
const deepClean = (o) => {
  if (Array.isArray(o)) return o.map(deepClean).filter((v) => v !== undefined);
  if (o && typeof o === "object") {
    const c = {};
    Object.entries(o).forEach(([k, v]) => {
      if (v !== undefined) c[k] = deepClean(v);
    });
    return c;
  }
  return o === undefined ? undefined : o;
};
/* 設定（成本／配方／原料／分潤…）逐鍵合併：別台的設定送到時，這台還沒存出去的那幾格不能被整包蓋掉。
   base＝上次跟雲端一致的內容。本機這一格跟 base 一樣（沒改過）→用雲端的；改過（含刪掉）→留本機的。
   兩邊都改了同一格、而且改得不一樣，才呼叫 onHit。本機完全沒改就直接回傳雲端那份 */
const mergeMeta = (base, local, cloud, onHit) => {
  if (!base) return cloud;
  const same = (a, b) => a === b || stableStringify(a) === stableStringify(b);
  if (Array.isArray(cloud) || Array.isArray(local)) {
    if (same(local, base) || same(local, cloud)) return cloud;
    if (!same(cloud, base) && onHit) onHit("");
    return local;
  }
  const out = { ...cloud };
  let dirty = false;
  new Set([...Object.keys(base), ...Object.keys(local || {})]).forEach((k) => {
    const mine = local?.[k];
    if (same(mine, base[k]) || same(mine, cloud[k])) return;
    dirty = true;
    if (!same(cloud[k], base[k]) && onHit) onHit(k);
    if (mine === undefined) delete out[k];
    else out[k] = mine;
  });
  return dirty ? out : cloud;
};
const parseCSV = (text) => {
  let p = "",
    row = [""],
    ret = [row],
    i = 0,
    r = 0,
    s = true,
    l;
  for (l of text) {
    if ('"' === l) {
      if (s && l === p) row[i] += l;
      s = !s;
    } else if ("," === l && s) {
      l = row[++i] = "";
    } else if ("\n" === l && s) {
      if ("\r" === p) row[i] = row[i].slice(0, -1);
      row = ret[++r] = [(l = "")];
      i = 0;
    } else {
      row[i] += l;
    }
    p = l;
  }
  if (row[i] === "") row.pop();
  if (ret[ret.length - 1].length <= 1 && ret[ret.length - 1][0] === "")
    ret.pop();
  return ret;
};
const commKey = (yr, mo) =>
  yr === "All" ? "All" : mo === "All" ? yr : `${yr}-${mo}`;

/* 月份是否與自訂區間重疊（自訂區間的月費用以整月計） */
const ymOverlaps = (ym, range) => {
  if (!range) return true;
  /* 起訖填反＝沒有任何一天，分潤也不扣（以前 0 筆訂單卻顯示虧損） */
  if (range.from && range.to && range.from > range.to) return false;
  const start = `${ym}-01`,
    end = `${ym}-31`;
  if (range.from && end < range.from) return false;
  if (range.to && start > range.to) return false;
  return true;
};
/* 期間費用加總：分潤等按月費用用（key 為 YYYY-MM） */
const periodExpense = (map, y, m, range) => {
  const val = (v) =>
    v !== "" && v !== undefined && v !== null ? Number(v) || 0 : 0;
  if (y === "Custom")
    return Object.entries(map || {}).reduce(
      (s, [k, v]) => (ymOverlaps(k, range) ? s + val(v) : s),
      0
    );
  if (y === "All")
    return Object.values(map || {}).reduce((s, v) => s + val(v), 0);
  if (m === "All")
    return Object.entries(map || {}).reduce(
      (s, [k, v]) => (k.startsWith(y + "-") ? s + val(v) : s),
      0
    );
  return val((map || {})[commKey(y, m)]);
};
/* 數字或 null（NaN 不寫入快照；?? 攔不住 NaN） */
/* 空字串／空白要回 null：Number("") 是 0，以前會把「沒填」凍成 0%（F07） */
const numOrNull = (v) =>
  v === null || v === undefined || String(v).trim() === ""
    ? null
    : Number.isFinite(Number(v))
    ? Number(v)
    : null;
/* 重新匯入同一張訂單時保留舊快照：參數整組沿用、成本按品項 key 比對。
   新品項若在舊快照中沒有對應成本，該單會呈現「部分鎖定」提醒使用者重鎖 */
const withOldSnapshot = (oldOrder, next) => {
  if (!oldOrder?.snapshotFeeParams) return next;
  const oldCost = {};
  (oldOrder.items || []).forEach((i) => {
    if (Object.prototype.hasOwnProperty.call(i, "snapshotCost"))
      oldCost[i.key] = { cost: i.snapshotCost, est: i.snapshotEst === true };
  });
  return {
    ...next,
    snapshotFeeParams: oldOrder.snapshotFeeParams,
    items: (next.items || []).map((i) =>
      Object.prototype.hasOwnProperty.call(oldCost, i.key)
        ? { ...i, snapshotCost: oldCost[i.key].cost, snapshotEst: oldCost[i.key].est }
        : i
    ),
  };
};
/* ─── 成本組件（配方制）───────────────────────────────────────
   原料庫 components: { compId: { name, price } }（兩平台共用單價）
   配方 recipes: { costKey: [{ compId, qty }] }（各平台各自掛）
   商品有效成本 = 配方存在 ? Σ(組件單價×用量) : 手填成本。
   改組件單價 → 所有掛配方的商品自動重算；已鎖定月份因快照凍結不受影響 */
const recipeCost = (lines, components) =>
  (lines || []).reduce(
    (s, l) =>
      s + (Number(components?.[l.compId]?.price) || 0) * (Number(l.qty) || 0),
    0
  );
const resolveCosts = (costs, recipes, components) => {
  const eff = { ...costs };
  Object.entries(recipes || {}).forEach(([k, lines]) => {
    if (Array.isArray(lines) && lines.length)
      eff[k] = recipeCost(lines, components);
  });
  return eff;
};
const newCompId = () =>
  `cmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
/* 全歷史用途索引：商品名對照（找回無本期銷售的成本條目名稱）＋最後售出日（清理提醒） */
const buildUsage = (orders) => {
  const nameMap = {};
  const lastSold = {};
  let maxDate = "";
  Object.values(orders || {}).forEach((o) => {
    const d = String(o.date || "");
    if (d > maxDate) maxDate = d;
    (o.items || []).forEach((i) => {
      nameMap[i.key] = { name: i.name, option: i.option };
      if (!lastSold[i.key] || d > lastSold[i.key]) lastSold[i.key] = d;
    });
  });
  return { nameMap, lastSold, maxDate };
};
/* 按月費用（分潤）更新：空值＝刪除該月 key */
/* 月表逐日累計：還沒過完的月份做環比／同比、月中 run-rate 時，
   基期要取「同一天數」而不是整月（2026-09-23 盤查 F17／F18）。byDay 的鍵是 "01"～"31" */
const addDay = (m, date, rev, net, more) => {
  const dd = String(date || "").substring(8, 10);
  if (dd.length !== 2) return;
  const t = m.byDay[dd] || (m.byDay[dd] = { rev: 0, net: 0 });
  t.rev += rev;
  t.net += net;
  /* more＝商品成本、贈品、通路費…（「淨利率差在哪」用）：跟著同一天累計，當月比同天數才切得到 */
  Object.entries(more || {}).forEach(([k, v]) => {
    t[k] = (t[k] || 0) + v;
  });
};
const sumDays = (m, uptoDay) => {
  if (!m || !m.byDay) return null;
  const s = { rev: 0, net: 0 };
  Object.entries(m.byDay).forEach(([d, v]) => {
    if (Number(d) > uptoDay) return;
    Object.keys(v).forEach((k) => {
      s[k] = (s[k] || 0) + v[k];
    });
  });
  return s;
};
/* 同天數加總並扣掉整月分潤：本期跟頁首大字是同一個數，基期也扣整月，兩邊才能比。
   以前按天數比例扣，同一頁會出現兩個不同的淨利率 */
const sumDaysNet = (m, uptoDay) => {
  const s = sumDays(m, uptoDay);
  if (s && m.comm !== undefined) {
    s.comm = m.comm;
    s.net -= m.comm;
  }
  return s;
};
/* 分潤多半月底才填：這個月還沒填、基期有填時，基期也先不扣，免得看起來像進步 */
const sameComm = (cur, prev) =>
  cur && prev && cur.comm === undefined && prev.comm
    ? { ...prev, net: prev.net + prev.comm, comm: undefined, noComm: true }
    : prev;
/* 整月：營收與淨利用月表原值，成本等細項從逐日加回來 */
const monthAll = (m) => (m ? { ...sumDays(m, 31), ...m } : null);
const maxDayOf = (m) =>
  m && m.byDay ? Math.max(0, ...Object.keys(m.byDay).map(Number)) : 0;
const daysInYm = (ym) =>
  new Date(Number(String(ym).slice(0, 4)), Number(String(ym).slice(5, 7)), 0).getDate();

const monthlyUpd = (setter, key, value) =>
  setter((prev) => {
    /* 值沒變就回傳原物件：點進去沒改就離開，以前也會讓全部訂單重算一次、燈閃「待同步」 */
    if (value === "" || value === null || value === undefined) {
      if (!(key in prev)) return prev;
      const n = { ...prev };
      delete n[key];
      return n;
    }
    if (prev[key] === Number(value)) return prev;
    return { ...prev, [key]: Number(value) };
  });
/* 輸入防抖：搜尋框用，避免每個按鍵觸發全表過濾 */
const useDebounced = (value, delay = 200) => {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return v;
};

/* 窄螢幕（手機）判定：只給「CSS 改不動」的東西用——圖表要吃 width/height 數字。
   桌機一律回 false，走的是和以前完全一樣的那條路徑（老闆 2026-09-06：電腦版不動）。
   版面壓縮一律寫在 CSS 的 @media(max-width:600.98px) 裡，不要在這裡長條件。
   斷點一律寫 N.98：視窗寬度會有小數（Windows 縮放 125% 時 751 個實體像素＝600.8），
   寫成 max-width:600px 配 min-width:601px 的話 600～601 之間兩邊都不套用（2026-11-12 正式站實測）。 */
const useIsNarrow = (q = "(max-width:600.98px)") => {
  const [v, setV] = useState(
    () => typeof window !== "undefined" && !!window.matchMedia?.(q).matches
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const m = window.matchMedia(q);
    const on = () => setV(m.matches);
    setV(m.matches);
    /* Safari 14 以前只有 addListener */
    if (m.addEventListener) m.addEventListener("change", on);
    else m.addListener(on);
    /* resize 是保險絲：手機轉向、或某些環境沒送出 change 事件時仍會校正
       （值相同時 React 自己會跳過重繪，不會多跑） */
    window.addEventListener("resize", on);
    return () => {
      if (m.removeEventListener) m.removeEventListener("change", on);
      else m.removeListener(on);
      window.removeEventListener("resize", on);
    };
  }, [q]);
  return v;
};

/* ─── CSS ─────────────────────────────────────────────────────── */
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;600;700;800&family=Noto+Sans+TC:wght@400;500;600;700;800;900&family=Inter:wght@400;500;600;700;800&display=swap');
[data-theme="light"]{
  --bg:#FFFFFF;--s1:#FFFFFF;--s2:#F8F8F6;--s3:#EAEAE6;--s4:#D8D8D2;
  --t1:#1A1A18;--t2:#5C5C54;--t3:#6E6E64;--t4:#96968C;
  --accent:#1A6B3C;--accent-dim:rgba(26,107,60,0.06);--accent-bdr:rgba(26,107,60,0.18);--accent-text:#1A6B3C;
  --up:#1A6B3C;--up-dim:rgba(26,107,60,0.06);--up-bdr:rgba(26,107,60,0.18);
  --dn:#C0392B;--dn-dim:rgba(192,57,43,0.05);--dn-bdr:rgba(192,57,43,0.18);
  --wn:#AD5A09;--wn-dim:rgba(173,90,9,0.05);--wn-bdr:rgba(173,90,9,0.18);
  --blue:#2E6DA4;--purple:#7B5EA7;--orange:#D4820A;--gold:#8B6914;
  --header-bg:rgba(255,255,255,0.92);
  --bar-track:#EAEAE6;
  --row-loss:rgba(192,57,43,0.04);
  --sp-accent:#EE4D2D;--sp-accent-dim:rgba(238,77,45,0.06);--sp-accent-bdr:rgba(238,77,45,0.2);--sp-tab:#D63F1E;
  --pos-accent:#7B5EA7;--pos-accent-dim:rgba(123,94,167,0.06);--pos-accent-bdr:rgba(123,94,167,0.2);
}
/* 深色主題（2026-11-14 改版，老闆：「深色配色有點花，所以我都用淺色；但看完 Claude 深色畫面
   再移過去不太好」）。以前是近黑的藍底配高彩度的亮綠／亮橘／亮藍／紫，整頁同時十來種亮色。
   改成跟 Claude 深色介面同一個調子，也跟營收戰情室同日改的那套一致：
     底＝暖灰黑（#1F1E1D 頁面／#262624 卡片／#30302E 卡片內層），字＝米白三階；
     狀態色（綠／紅／琥珀）與平台色降彩度、提高明度——當文字時對 s1／s2／s3 都 ≥4.5:1，
     當底色時配深字（#1F1E1D）≥7:1；
     圖表的色塊另外一組更沉的顏色，在總覽元件裡（greenC／spC／posC／posChColor）。
   要改顏色先讀交接檔七之十八：哪個值從哪裡來、怎麼驗 */
[data-theme="dark"]{
  --bg:#1F1E1D;--s1:#262624;--s2:#30302E;--s3:#3A3936;--s4:#4C4B46;
  --t1:#F0EEE6;--t2:#C2C0B6;--t3:#A6A49B;--t4:#807E76;
  --accent:#7DBD96;--accent-dim:rgba(125,189,150,0.10);--accent-bdr:rgba(125,189,150,0.26);--accent-text:#7DBD96;
  --up:#7DBD96;--up-dim:rgba(125,189,150,0.10);--up-bdr:rgba(125,189,150,0.26);
  --dn:#EA9485;--dn-dim:rgba(234,148,133,0.08);--dn-bdr:rgba(234,148,133,0.26);
  --wn:#D9B86F;--wn-dim:rgba(217,184,111,0.09);--wn-bdr:rgba(217,184,111,0.26);
  --blue:#86B4D6;--purple:#B8A1DB;--orange:#E3A968;--gold:#CDA85F;
  /* KPI 卡上沒有好壞意義的數字（預估總入帳、通路總成本佔比、真實抽成率、加購滲透率、加購品營收）：
     淺色是藍／紫，深色改成跟一般數字一樣的米白——深色版有顏色的數字只剩「達標／注意／警戒」。
     想要藍紫回來：這兩個值改成 --blue、--purple 的值就好 */
  --header-bg:rgba(31,30,29,0.9);
  --bar-track:#3A3936;
  --row-loss:rgba(234,148,133,0.07);
  --sp-accent:#E69D68;--sp-accent-dim:rgba(230,157,104,0.10);--sp-accent-bdr:rgba(230,157,104,0.28);--sp-tab:#E69D68;
  --pos-accent:#B8A1DB;--pos-accent-dim:rgba(184,161,219,0.10);--pos-accent-bdr:rgba(184,161,219,0.28);
}
/* 原生元件（下拉選單彈出的清單、勾選框、內層捲軸）跟著主題走；不設的話深色頁面會彈出白底清單 */
[data-theme="light"]{color-scheme:light;}
[data-theme="dark"]{color-scheme:dark;}
/* 文字階層（2026-11-12 掃描）：t3＝說明、標籤、判定句等「要讀的小字」，對白底與 s2 底都 ≥4.5:1；
   t4（淺 2.98:1／深 3.4:1）只給「—」佔位、分隔符號、圖示——有內容的字不要用 t4 */
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
::-webkit-scrollbar{width:4px;height:4px;}
::-webkit-scrollbar-track{background:transparent;}
::-webkit-scrollbar-thumb{background:var(--s4);border-radius:99px;}
/* 電腦：捲軸 4px 滑鼠抓不到，加寬到 12px，把手留邊看起來一樣細（2026-12-23 全掃 D-23）；手機不變 */
@media(min-width:601px){
  ::-webkit-scrollbar{width:12px;height:12px;}
  ::-webkit-scrollbar-thumb{border:3px solid transparent;background-clip:content-box;min-height:40px;}
}
@keyframes fadeUp{from{opacity:0;transform:translateY(16px);}to{opacity:1;transform:translateY(0);}}
@keyframes spin{to{transform:rotate(360deg);}}
@keyframes toastIn{from{opacity:0;transform:translateX(100%);}to{opacity:1;transform:translateX(0);}}
@keyframes toastOut{from{opacity:1;}to{opacity:0;transform:translateX(100%);}}
@keyframes dlgIn{from{opacity:0;transform:scale(.96);}to{opacity:1;transform:scale(1);}}
.spin{animation:spin 1s linear infinite;}
.f0{animation:fadeUp .42s cubic-bezier(.16,1,.3,1) both;}
.f1{animation:fadeUp .42s cubic-bezier(.16,1,.3,1) .06s both;}
.f2{animation:fadeUp .42s cubic-bezier(.16,1,.3,1) .12s both;}
.f3{animation:fadeUp .42s cubic-bezier(.16,1,.3,1) .18s both;}
.f4{animation:fadeUp .42s cubic-bezier(.16,1,.3,1) .24s both;}
.f5{animation:fadeUp .42s cubic-bezier(.16,1,.3,1) .30s both;}
.gm{display:grid;grid-template-columns:240px 1fr;gap:20px;align-items:start;}
/* minmax(0,1fr)：卡片不被長數字撐寬（1fr 的下限是內容寬，1024 寬時蝦皮卡會超出畫面 11px，
   2026-11-03 稽核）。統計卡數字隨視窗縮字，四欄改兩欄的斷點 1000→1100 */
.g4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;}
.g3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;}
.kpi-num{font-size:clamp(20px,2.1vw,30px)!important;white-space:nowrap;}
.kpi-num-md{font-size:clamp(18px,1.85vw,26px)!important;white-space:nowrap;}
@media(max-width:900.98px){.gm{grid-template-columns:1fr;}.side-sticky{position:static!important;}}
@media(max-width:1100.98px){.g4{grid-template-columns:repeat(2,minmax(0,1fr));}.g3{grid-template-columns:repeat(2,minmax(0,1fr));}}
/* 1024 左右的視窗：訂單表先收掉次要欄，淨利不用右滑才看得到 */
@media(min-width:601px) and (max-width:1100.98px){
  /* 官網 2026-12-23 加了「商品」欄（第 2 欄），後面的欄位整排往後移一格，跟蝦皮同一套 */
  .tb-ord-sl th:nth-child(4),.tb-ord-sl td:nth-child(4),.tb-ord-sl th:nth-child(5),.tb-ord-sl td:nth-child(5){display:none;}
  .tb-ord-sp th:nth-child(4),.tb-ord-sp td:nth-child(4),.tb-ord-sp th:nth-child(5),.tb-ord-sp td:nth-child(5){display:none;}
  .tb-ord-sl,.tb-ord-sp{min-width:0!important;}
  .tb-ord-sl td:nth-child(2)>div,.tb-ord-sp td:nth-child(2)>div{max-width:140px!important;}
}
/* 門市表欄多（minWidth 900）；1101 起九欄都留（2026-12-22 直立螢幕跟主螢幕同一套），這裡只管 1100 以下；商品欄內層 div 也要壓，只壓 td 壓不住 nowrap 的內容寬（2026-11-04 複審） */
@media(min-width:601px) and (max-width:1100.98px){
  .tb-ord th:nth-child(4),.tb-ord td:nth-child(4),.tb-ord th:nth-child(6),.tb-ord td:nth-child(6){display:none;}
  .tb-ord{min-width:0!important;}
  .tb-ord td:nth-child(3)>div{max-width:114px!important;}
}
/* 1100 以下側欄還在、表格更窄：門市再收毛利欄（開單異常 ⚠ 改顯示在淨利欄，同手機） */
@media(min-width:601px) and (max-width:1100.98px){
  .tb-ord th:nth-child(7),.tb-ord td:nth-child(7){display:none;}
  .ord-warn-m{display:inline!important;}
}
/* ─── 601–1279：平板／半個螢幕寬（2026-11-12 掃描，全月份回放量出來的）──────────
   手機規則到 600 為止、完整表格要 1280 才放得下。中間這段以前：成本資料庫要右滑才看得到
   「單位成本」（三頁都是）、門市通路拆解的「開票」在畫面外、損益分解的金額在 901 以下互相壓到
   （蝦皮整年兩個數字重疊 10–17px）。規則只關在這個寬度帶，1280 以上與手機（≤600）都不變 */
/* 成本資料庫：解除最小寬＋內距 14→8 就放得下全部七欄 */
@media(min-width:601px) and (max-width:1279.98px){
  .tb-cost{min-width:0!important;}
  .tb-cost th,.tb-cost td{padding-left:8px!important;padding-right:8px!important;}
  .tb-cost th{white-space:nowrap;}
}
/* 1100 以下側欄還在、表格更窄：收掉毛利貢獻／毛利率（補成本用不到），品名欄收窄 */
@media(min-width:601px) and (max-width:1100.98px){
  .tb-cost th:nth-child(4),.tb-cost td:nth-child(4),.tb-cost th:nth-child(5),.tb-cost td:nth-child(5){display:none;}
  .tb-cost td:nth-child(1){max-width:190px!important;}
  /* 品名下面那行「久未售出・最後 2026-02-10（N 天前）」在收窄的欄裡會被切掉尾巴，改成可換行 */
  .tb-cost td:nth-child(1)>div+div{white-space:normal!important;}
  /* 門市通路拆解：內距 10→6 就放得下十欄 */
  .tb-ch{min-width:0!important;}
  .tb-ch th,.tb-ch td{padding-left:6px!important;padding-right:6px!important;}
}
@media(min-width:601px) and (max-width:1023.98px){
  /* 再窄：成本資料庫連銷量也收（同手機：品名／規格／單位成本／配方與刪除） */
  .tb-cost th:nth-child(3),.tb-cost td:nth-child(3){display:none;}
  /* 通路拆解收掉客單、成本覆蓋（覆蓋不足時毛利率卡的副標會講），通路名可換行 */
  .tb-ch th:nth-child(6),.tb-ch td:nth-child(6),.tb-ch th:nth-child(9),.tb-ch td:nth-child(9){display:none;}
  .tb-ch td:nth-child(2){white-space:normal!important;}
  /* 門市／蝦皮訂單表：內距 14→8、商品欄再收一點，淨利欄不出框；門市再收發票欄
     （同手機：點開明細的稅賦行看得到已開／未開票），表頭不折行（「最終淨利」「發票」以前會被折成兩行） */
  .tb-ord th,.tb-ord td,.tb-ord-sp th,.tb-ord-sp td,.tb-ord-sl th,.tb-ord-sl td{padding-left:8px!important;padding-right:8px!important;}
  .tb-ord td:nth-child(3)>div{max-width:110px!important;}
  .tb-ord-sl td:nth-child(2)>div,.tb-ord-sp td:nth-child(2)>div{max-width:120px!important;}
  .tb-ord th:nth-child(9),.tb-ord td:nth-child(9){display:none;}
  .tb-ord th,.tb-ord-sp th,.tb-ord-sl th{white-space:nowrap;}
}
/* 損益分解：1000 以下一列兩格、拿掉箭頭（跟手機同一個排法，字級維持桌機的 20px）；
   1001–1176 只把字縮一點，門市五格、整年七位數也不會互相碰到 */
@media(min-width:601px) and (max-width:1000.98px){
  .wf-cell{flex:1 1 40%!important;min-width:0!important;margin-bottom:10px;}
  .wf-arr{display:none!important;}
}
@media(min-width:1001px) and (max-width:1176.98px){
  .wf-num{font-size:clamp(15px,1.55vw,20px)!important;}
}
/* 總覽六通路表：601–760 這段還沒吃到手機規則，640 的最小寬會要右滑 */
@media(min-width:601px) and (max-width:760.98px){
  .tb-ov{min-width:0!important;}
  .tb-ov th,.tb-ov td{padding-left:6px!important;padding-right:6px!important;}
  .tb-ov th:nth-child(3),.tb-ov td:nth-child(3),.tb-ov th:nth-child(5),.tb-ov td:nth-child(5),.tb-ov th:nth-child(6),.tb-ov td:nth-child(6),.tb-ov th:nth-child(9),.tb-ov td:nth-child(9){display:none;}
  .tb-ov td:first-child{min-width:110px!important;}
}
@media(max-width:600.98px){.app-header{position:static!important;}}
.gcmp.n4{grid-template-columns:1fr 1px 1fr 1px 1fr 1px 1fr!important;}
.pie-w{display:flex;align-items:center;gap:24px;margin-left:auto;align-self:center;flex:0 0 auto;}
.ch-legend{display:grid;gap:3px;}
.ch-legend>div{display:grid;grid-template-columns:10px auto 3.6em 6.8em;align-items:center;gap:8px;white-space:nowrap;}
.ch-legend>div>span:nth-child(n+3){text-align:right;}
.oth{margin-top:8px;}
.oth>div{padding:7px 2px;border-top:1px solid var(--s3);display:grid;grid-template-columns:8px minmax(0,1fr) auto 4.2em;align-items:center;gap:8px;white-space:nowrap;}
.oth>div:first-child{border-top:0;}
.oth i{width:8px;height:8px;border-radius:2px;}
.oth b{font-family:'JetBrains Mono',monospace;font-weight:700;text-align:right;}
.ov6-sum{display:flex;flex-wrap:wrap;gap:2px 16px;}
.ov6-sum>span{white-space:nowrap;}
.al-b{flex:0 0 auto;white-space:nowrap;}
.al-p{min-width:6.6em;text-align:center;}
.rcp{width:auto!important;padding:0 6px!important;gap:4px;font-weight:600!important;white-space:nowrap;}
.gcmp{display:grid;grid-template-columns:1fr 1px 1fr 1px 1fr;border-top:1px solid var(--s3);padding-top:20px;}
.gcmp-c{padding:0 16px;min-width:0;}
.gcmp-c:first-child{padding-left:0;}
.gcmp-c:last-child{padding-right:0;}
.gcmp-div{background:var(--s3);}
@media(max-width:1499.98px){
  .al-gt{display:none;}
  .gcmp.n4{grid-template-columns:1fr 1px 1fr!important;row-gap:16px;}
  .gcmp.n4>.gcmp-c:not(:last-child) .gk{grid-template-columns:1fr 1.3fr 1fr!important;}
  .gcmp.n4>.gcmp-div:nth-of-type(4){grid-column:1/-1;height:1px;}
  .gcmp.n4>.gcmp-c:nth-of-type(5){padding-left:0;}
  .gcmp.n4>.gcmp-c:nth-of-type(3){padding-right:0;}
}
@media(max-width:1000.98px){.gcmp,.gcmp.n4{grid-template-columns:1fr!important;gap:20px;}.gcmp-div{display:none;}.gcmp-c{padding:0;}}
.hero-num{font-size:clamp(40px,8vw,72px);overflow-wrap:anywhere;}
.hero-num-md{font-size:clamp(36px,7vw,64px);overflow-wrap:anywhere;}
.hero-pct{font-size:clamp(30px,5.5vw,48px);}
.hero-pct-md{font-size:clamp(28px,5vw,44px);}
input,select,button{font-family:'Inter','Noto Sans TC',sans-serif;}
button{cursor:pointer;transition:all .12s;}
button:hover{filter:brightness(1.06);}
button:active{transform:scale(.97);}
tr{transition:background .1s;}
tr:hover td{background:var(--s2)!important;}
tr.rw:hover td{background:var(--wn-dim)!important;}
tr.rl:hover td{background:var(--row-loss)!important;}
.rw td{background:var(--wn-dim)!important;}
.rl td{background:var(--row-loss)!important;}
.iw{border-color:var(--wn)!important;}
.iok{border-color:var(--up-bdr)!important;}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;}}
/* 鍵盤操作要看得到焦點在哪（inp／sel 的 inline 樣式寫了 outline:none）。
   只用 :focus-visible，滑鼠點擊不會出現框；文字輸入框本身有游標，不另加（2026-09-23 盤查 F52） */
select:focus-visible,button:focus-visible,[role=button]:focus-visible,input[type=checkbox]:focus-visible{outline:2px solid var(--accent)!important;outline-offset:1px;}
/* 可排序表頭、可展開的訂單列也用同一圈（以前是瀏覽器預設細框）；框畫在格子內側，才不會被表格的捲動容器切掉 */
th[tabindex]:focus-visible,tr[tabindex]:focus-visible{outline:2px solid var(--accent)!important;outline-offset:-2px;}
/* 文字／數字／日期輸入框：聚焦時邊框變色（以前只有游標，看不出現在打的是哪一格）（2026-11-12 掃描） */
input[type=text]:focus,input[type=number]:focus,input[type=date]:focus,input:not([type]):focus{border-color:var(--accent)!important;}
input[type=checkbox]{width:16px;height:16px;flex:0 0 auto;}
/* 輸入框裡的灰色提示字（搜尋商品名稱…）：沒指定時是瀏覽器預設的 #757575，淺色 4.33:1、深色 3.82:1。
   改用 t3（兩種主題對輸入框底色都 ≥4.5）。提示字不是文字節點，量測工具以前走不到（2026-11-13） */
input::placeholder,textarea::placeholder{color:var(--t3);opacity:1;}
/* 門市訂單淨利欄的開單異常 ⚠：桌機在毛利欄已經有，只在手機（毛利欄被隱藏）顯示（F28） */
.ord-warn-m{display:none;}
/* 手機版專用的東西：電腦與平板一律看不到、也不佔位置（Fold 的外層用 display:contents＝等於沒有這一層） */
.mf,.mf-body{display:contents;}
.mf-btn,.m-only,.m-inl,.m-rev,.m-chev{display:none;}
/* ─── 電腦版字放大（2026-12-22，照同天老闆核准的營收戰情室電腦版：最小字 14、能按的至少 40px 高、內容寬到 1880）──
   只關在 601px 以上，手機（≤600）走下面那一段，兩邊互不影響。顏色、數字算法、欄位都不變。
   字級一樣是比對 inline style 字串（React 會寫成「font-size: 11px」）；程式裡新加一級字，這裡和手機那段都要補。
   有自己 class 的要在前面加 [data-theme]，不然會被這幾條蓋掉。 */
@media(min-width:601px){
  [data-theme] [style*="font-size: 10px"]{font-size:14px!important;}
  [data-theme] [style*="font-size: 11px"],[data-theme] [style*="font-size: 12px"]{font-size:15px!important;}
  [data-theme] [style*="font-size: 13px"],[data-theme] [style*="font-size: 14px"]{font-size:16px!important;}
  [data-theme] [style*="font-size: 15px"],[data-theme] [style*="font-size: 16px"]{font-size:18px!important;}
  [data-theme] input[style],[data-theme] select[style]{font-size:16px!important;}
  [data-theme] svg[width="10"],[data-theme] svg[width="11"],[data-theme] svg[width="12"],[data-theme] svg[width="13"]{width:16px;height:16px;flex:0 0 auto;}
  /* ── 能按的東西 ── */
  [data-theme] button,[data-theme] select,[data-theme] input:not([type=checkbox]),[data-theme] [role=button]{min-height:40px!important;}
  [data-theme] button[style*="width: 24px"]{min-width:36px!important;}
  [data-theme] button[style*="width: 24px"] svg{width:18px;height:18px;}
  [data-theme] button[aria-label$="一頁"]{min-width:40px!important;font-size:18px!important;}
  [data-theme] span[role=button]{align-items:center;}
  input[type=checkbox]{width:20px;height:20px;}
  .page-wrap label{min-height:40px;}
  /* ── 頁首 ── */
  .hd-wrap,.page-wrap{max-width:1928px!important;}
  [data-theme] .hd-l h1{font-size:20px!important;}
  [data-theme] .hd-tabs>button{font-size:16px!important;padding:0 20px!important;}
  .hd-theme{width:40px!important;height:40px!important;}
  .hd-sel{field-sizing:content;min-width:104px;max-width:300px;}
  .tt-pct{width:64px!important;flex-shrink:0;}
  .side-sticky{top:76px!important;}
  /* ── 主卡 ── */
  [data-theme] .hx-k{font-size:16px!important;}
  [data-theme] b.ov-rev{font-size:22px!important;}
  [data-theme] .wf-cell>div:first-child{font-size:15px!important;}
  [data-theme] .wf-num{font-size:clamp(20px,1.5vw,26px)!important;}
  [data-theme] .kpi-num{font-size:clamp(24px,2.1vw,36px)!important;}
  [data-theme] .kpi-num-md{font-size:clamp(22px,1.85vw,32px)!important;}
  [data-theme] .go-btn{font-size:15px!important;}
  [data-theme] .gk>div>div:nth-child(2){font-size:20px!important;}
  /* ── 表格：字 15、數字不折行；內層捲動區跟著拉高，一次看到的列數不變少 ── */
  .page-wrap [style*="max-height: 500px"],.page-wrap [style*="max-height: 480px"]{max-height:min(74vh,820px)!important;}
  [data-theme] table th{font-size:15px!important;}
  [data-theme] table td[style*="font-size: 12px"],[data-theme] table td[style*="font-size: 13px"]{font-size:16px!important;}
  .tb-cost td{padding-top:6px!important;padding-bottom:6px!important;}
  /* 品名下面那行「久未售出・最後 2026-02-10（N 天前）」放不下就換行，不要切掉 */
  .tb-cost td:nth-child(1)>div+div{white-space:normal!important;}
  .fp-h{flex-wrap:wrap;row-gap:0!important;}
  .snap-nb{display:inline-block;}
  /* ── 寫死寬度的輸入框（字放大後數字會被切）── */
  [data-theme] input[style*="width: 60px"],[data-theme] input[style*="width: 72px"],[data-theme] input[style*="width: 76px"],[data-theme] input[style*="width: 80px"]{width:96px!important;}
  [data-theme] input[style*="width: 110px"]{width:190px!important;}
  [data-theme] input[style*="width: 170px"],[data-theme] input[style*="width: 180px"],[data-theme] input[style*="width: 200px"]{width:250px!important;}
  [data-theme] input[style*="max-width: 300px"],[data-theme] [style*="max-width: 360px"]{max-width:460px!important;}
  .dlg{max-width:520px!important;}
}
/* 損益分解從營收開始寫、多了兩三格：格子內距收一點；原料庫分類一列三個，點開的那個佔滿一列 */
@media(min-width:1001px){
  .wf7 .wf-cell{min-width:0!important;padding:0 4px!important;}
  .imp-ov{display:inline-flex;align-items:center;gap:10px;color:var(--t3);font-weight:600;}
  .g5{grid-template-columns:repeat(5,minmax(0,1fr));}
  .g5>div{padding-left:18px!important;padding-right:12px!important;}
  .cp-cats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 8px;}
  .cp-cats>.on{grid-column:1/-1;}
}
/* 主螢幕（1500 以上）：側欄加寬；總覽的「需要注意」和「月度趨勢」並排，少捲一段 */
@media(min-width:1500px){
  .gm{grid-template-columns:304px minmax(0,1fr);}
  .snap-li{font-family:inherit!important;white-space:nowrap;}
  /* 成本表右邊有空位，品名多露一點 */
  .tb-cost td:nth-child(1){max-width:min(560px,calc(100vw - 1120px))!important;}
  .tb-ord td:nth-child(3){max-width:none!important;}
  .tb-ord td:nth-child(3)>div{max-width:min(380px,calc(100vw - 1330px))!important;}
  /* 官網、蝦皮的商品欄在主螢幕也放寬（以前蝦皮固定 200px，拿掉店名後只看得到兩個字） */
  .tb-ord-sl td:nth-child(2)>div,.tb-ord-sp td:nth-child(2)>div{max-width:min(600px,calc(100vw - 1330px))!important;}
}
/* 1101 以上（主螢幕與直立螢幕）：圓環同一排、兩塊並排 */
@media(min-width:1101px){
  /* 圓環留在右邊，左邊那幾行說明放不下就自己換行 */
  .hero-row{flex-wrap:nowrap!important;}
  .hero-row>:first-child{flex:0 1 auto;min-width:0;}
  .ov-root{display:grid!important;grid-template-columns:minmax(0,1fr) minmax(0,1fr);}
  .ov-root>*{grid-column:1/-1;min-width:0;}
  .ov-root>.ov-alert:has(+.ov-trend){grid-column:1;}
  .ov-root>.ov-alert+.ov-trend{grid-column:2;}
}
/* 1001–1100：總覽主卡左邊放淨利與兩個比率、右邊放圓環，圓環不再掉到下一排空一大塊 */
@media(min-width:1001px) and (max-width:1100.98px){
  .hero-row{display:grid!important;grid-template-columns:minmax(0,auto) minmax(0,auto) auto;justify-content:space-between;gap:22px 36px!important;}
  .hero-row>:first-child{grid-column:1/3;}
  .hero-row>.ov-k1{grid-column:1;}
  .hero-row>.ov-k2{grid-column:2;}
  .hero-row>.pie-w{grid-column:3;grid-row:1/3;}
}
/* 字放大後表格要更寬才放得下，收欄的寬度跟著往上移（收的欄位和順序照原本：次要欄先收，點那一列都看得到） */
@media(min-width:601px) and (max-width:1100.98px){
  .tb-cost th,.tb-cost td{padding-left:6px!important;padding-right:6px!important;}
  .tb-cost td:nth-child(1){max-width:225px!important;}
  .tb-ch{min-width:0!important;}
  .tb-ch th,.tb-ch td{padding-left:5px!important;padding-right:5px!important;}
}
@media(min-width:601px) and (max-width:1100.98px){
  .tb-ch th:nth-child(6),.tb-ch td:nth-child(6),.tb-ch th:nth-child(9),.tb-ch td:nth-child(9){display:none;}
  .tb-ch td:nth-child(2){white-space:normal!important;}
}
@media(min-width:601px) and (max-width:960.98px){
  .sync-dot .m-hide{display:none;}
  .tb-ov{min-width:0!important;}
  .tb-ov th,.tb-ov td{padding-left:6px!important;padding-right:6px!important;}
  .tb-ov th:nth-child(5),.tb-ov td:nth-child(5),.tb-ov th:nth-child(6),.tb-ov td:nth-child(6),.tb-ov th:nth-child(9),.tb-ov td:nth-child(9){display:none;}
  .tb-ch th:nth-child(4),.tb-ch td:nth-child(4),.tb-ch th:nth-child(5),.tb-ch td:nth-child(5){display:none;}
  .tb-cost th,.tb-cost td{padding-left:4px!important;padding-right:4px!important;}
  .tb-cost td:nth-child(1)>div{white-space:normal!important;}
  .tb-ord th,.tb-ord td,.tb-ord-sp th,.tb-ord-sp td,.tb-ord-sl th,.tb-ord-sl td{padding-left:5px!important;padding-right:5px!important;}
  .tb-ord td:nth-child(3)>div,.tb-ord-sl td:nth-child(2)>div,.tb-ord-sp td:nth-child(2)>div{max-width:90px!important;}
}
/* 601–680：三張訂單表都多了商品欄，毛利再收掉，淨利不用右滑（點那一列看得到毛利） */
@media(min-width:601px) and (max-width:680.98px){
  .tb-ord-sl th:nth-child(6),.tb-ord-sl td:nth-child(6),.tb-ord-sp th:nth-child(6),.tb-ord-sp td:nth-child(6){display:none;}
  .tb-ord td:nth-child(3)>div{max-width:66px!important;}
}
/* 通路名稱與「老闆關係單」放不下時標籤換到下一行，讓位給金額 */
@media(min-width:601px) and (max-width:1439.98px){
  .tb-ch td:nth-child(2){white-space:normal!important;}
  .tb-ch td:nth-child(2)>span{display:inline-block;}
}
@media(min-width:1101px){
  /* 淨利率固定在主卡右邊，左邊說明太長就自己換行 */
  .hx-main{flex-wrap:nowrap!important;}
  .hx-main>.hx-l{min-width:0;flex:1 1 auto;}
  .hx-main>.hero-side{flex:0 0 auto;}
}
@media(min-width:601px){
  .tb-ch input[type=checkbox]{display:block;}
}
/* 1101–1499：品名改成最多兩行（只露一行時，蝦皮的品名會只剩店名，看不出是哪一款） */
@media(min-width:1101px) and (max-width:1499.98px){
  .tb-cost td:nth-child(1)>div:first-child,.tb-ord-sl td:nth-child(2)>div:first-child,.tb-ord-sp td:nth-child(2)>div:first-child{white-space:normal!important;display:-webkit-box!important;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-height:1.4;}
  .tb-ord-sl td:nth-child(2)>div,.tb-ord-sp td:nth-child(2)>div{max-width:320px!important;}
  .tb-ord th,.tb-ord td:nth-child(9){white-space:nowrap;}
}
@media(min-width:1001px) and (max-width:1100.98px){
  [data-theme] .kpi-num{font-size:2.1vw!important;letter-spacing:-0.06em!important;}
  [data-theme] .wf-num{font-size:clamp(16px,1.55vw,20px)!important;}
}
/* 自訂區間多兩個日期格：同步時間先收，頁首少疊一排 */
@media(min-width:601px) and (max-width:1499.98px){
  .hd-r:has(.hd-range) .sync-dot .m-hide{display:none;}
}
/* 上面收掉的通路表欄位：點那一列往下展開就看得到（跟手機同一套，斷點要跟 JSX 的 tapCh 一致） */
@media(min-width:601px) and (max-width:1100.98px){
  .tb-ch .m-chev{display:inline-block;vertical-align:-3px;margin-left:4px;color:var(--t3);}
  .tb-ch tr[tabindex]{cursor:pointer;}
}
@media(min-width:601px) and (max-width:960.98px){
  .tb-ov .m-chev{display:inline-block;color:var(--t3);}
  .tb-ov tr[tabindex]{cursor:pointer;}
}
@media(min-width:601px) and (max-width:1100.98px){
  .m-chev.on{transform:rotate(180deg);}
  .page-wrap .row-more>td:first-child{padding:8px 14px!important;background:var(--s2)!important;border-bottom:1px solid var(--s3);}
  .rm-grid{font-size:16px;text-align:left;display:grid;grid-template-columns:1fr 1fr;gap:0 40px;}
  .rm-grid>div{display:flex;justify-content:space-between;gap:12px;padding:5px 0;}
  .rm-grid span{color:var(--t3);}
  .rm-grid b{font-family:'JetBrains Mono',monospace;font-weight:700;}
}
@media(min-width:601px) and (max-width:760.98px){
  .tb-ov td:first-child>div:first-child{flex-wrap:wrap;gap:2px 6px!important;}
}
/* ─── 直立螢幕（1101–1499）：排法跟主螢幕同一套，尺寸收小（老闆 2026-12-22「其他系統也照這樣排版」）──
   他的直立螢幕約 1198 寬，100% 縮放就要看到跟主螢幕一樣的左右並排、一樣的欄數。
   --d 是「離主螢幕多近」：1198 寬＝0px、1500 寬＝1px，中間連續變化；尺寸寫成 小的 + 差多少*var(--d)。
   主螢幕（1500 以上）、1100 以下與手機都不吃這一段。 */
@media(min-width:1101px) and (max-width:1499.98px){
  /* 趨勢圖提示框：這個寬度左右兩邊都放不下原本的寬，中間的柱子會被壓到 */
  .tt-box{padding:10px!important;}
  .tt-row{gap:6px!important;}
  .tt-pct{width:44px!important;padding:1px 0!important;}
  [data-theme]{--d:calc((100vw - 1198px) / 302);}
  /* 字 */
  [data-theme] [style*="font-size: 10px"]{font-size:calc(13px + 1*var(--d))!important;}
  [data-theme] [style*="font-size: 11px"],[data-theme] [style*="font-size: 12px"]{font-size:calc(14px + 1*var(--d))!important;}
  [data-theme] [style*="font-size: 13px"],[data-theme] [style*="font-size: 14px"]{font-size:calc(15px + 1*var(--d))!important;}
  [data-theme] [style*="font-size: 15px"],[data-theme] [style*="font-size: 16px"]{font-size:calc(16px + 2*var(--d))!important;}
  [data-theme] input[style],[data-theme] select[style]{font-size:calc(15px + 1*var(--d))!important;}
  [data-theme] .hx-k{font-size:calc(15px + 1*var(--d))!important;}
  [data-theme] b.ov-rev{font-size:calc(20px + 2*var(--d))!important;}
  [data-theme] .wf-cell>div:first-child,[data-theme] .go-btn{font-size:calc(14px + 1*var(--d))!important;}
  [data-theme] .hero-num{font-size:calc(54px + 18*var(--d))!important;}
  [data-theme] .hero-num-md{font-size:calc(50px + 14*var(--d))!important;}
  [data-theme] .hero-pct{font-size:calc(38px + 10*var(--d))!important;}
  [data-theme] .hero-pct-md{font-size:calc(35px + 9*var(--d))!important;}
  [data-theme] .kpi-num{font-size:calc(25px + 6.5*var(--d))!important;letter-spacing:-0.03em!important;}
  [data-theme] .kpi-num-md{font-size:calc(23px + 4.75*var(--d))!important;}
  [data-theme] .g5 .kpi-num{font-size:calc(21px + 10*var(--d))!important;}
  [data-theme] .g5 .kpi-num-md{font-size:calc(21px + 6.5*var(--d))!important;}
  [data-theme] .wf-num{font-size:calc(16.5px + 6*var(--d))!important;letter-spacing:-0.04em!important;}
  [data-theme] .gk>div>div:nth-child(2){font-size:calc(17px + 3*var(--d))!important;}
  /* 按鈕、輸入框：矮一點，還是好點 */
  [data-theme] button,[data-theme] select,[data-theme] input:not([type=checkbox]),[data-theme] [role=button]{min-height:max(36px,calc(36px + 4*var(--d)))!important;}
  [data-theme] button[style*="width: 24px"]{min-width:max(32px,calc(32px + 4*var(--d)))!important;min-height:max(32px,calc(32px + 8*var(--d)))!important;}
  [data-theme] button[aria-label$="一頁"]{min-width:36px!important;}
  .page-wrap label{min-height:max(36px,calc(36px + 4*var(--d)));}
  .hd-theme{width:36px!important;height:36px!important;}
  /* 頁首、側欄、卡片的留白 */
  [data-theme] .hd-wrap{padding:calc(8px + 2*var(--d)) calc(16px + 8*var(--d))!important;}
  [data-theme] .hd-tabs>button{padding:0 calc(17px + 3*var(--d))!important;}
  [data-theme] .page-wrap{padding:calc(14px + 6*var(--d)) calc(16px + 8*var(--d)) 60px!important;}
  .gm{grid-template-columns:calc(214px + 90*var(--d)) minmax(0,1fr);gap:calc(14px + 6*var(--d));}
  .side-sticky{top:calc(64px + 12*var(--d))!important;padding:calc(12px + 4*var(--d))!important;}
  .g4,.g3{gap:calc(10px + 2*var(--d));}
  .ov-root{grid-template-columns:minmax(0,5fr) minmax(0,7fr)!important;} /* 趨勢圖給寬一點：12 個月的月份才不會擠在一起 */
  .ov-root{gap:calc(12px + 4*var(--d))!important;}
  .page-wrap [style*="padding: 24px"]{padding:calc(16px + 8*var(--d))!important;}
  .page-wrap [style*="padding: 22px 24px"]{padding:calc(13px + 9*var(--d)) calc(16px + 8*var(--d))!important;}
  .page-wrap [style*="padding: 32px 36px"]{padding:calc(16px + 16*var(--d)) calc(20px + 16*var(--d))!important;}
  .page-wrap [style*="padding: 28px 36px"]{padding:calc(16px + 12*var(--d)) calc(20px + 16*var(--d))!important;}
  .page-wrap [style*="padding: 20px 22px"]{padding:calc(12px + 8*var(--d)) calc(16px + 6*var(--d))!important;}
  .page-wrap [style*="margin-top: 28px"]{margin-top:calc(16px + 12*var(--d))!important;}
  .page-wrap [style*="padding-top: 20px"],.gcmp{padding-top:calc(13px + 7*var(--d))!important;}
  .page-wrap [style*="margin-bottom: 28px"]{margin-bottom:calc(16px + 12*var(--d))!important;}
  .page-wrap [style*="margin-bottom: 20px"],.page-wrap [style*="margin-bottom: 24px"]{margin-bottom:calc(14px + 7*var(--d))!important;}
  .page-wrap [style*="margin-top: 20px"]{margin-top:calc(13px + 7*var(--d))!important;}
  .gcmp-c{padding:0 calc(11px + 5*var(--d));}
  .gcmp-c:first-child{padding-left:0;}
  .gcmp-c:last-child{padding-right:0;}
  .hero-row{gap:calc(22px + 18*var(--d))!important;}
  .ov-inv span{display:inline-block;margin-left:0!important;}
  .hero-row>.ov-k,.hero-row>.pie-w{flex:0 0 auto;white-space:nowrap;}
  .pie-w{gap:calc(14px + 10*var(--d));}
  .page-wrap [style*="padding: 18px 24px"]{padding:calc(14px + 4*var(--d)) calc(16px + 8*var(--d))!important;}
  /* 說明小字要換行時，換在標點或空格，不把「單月」「檢視」拆成兩行 */
  .g4 div,.g3 div,.hx-l div{word-break:keep-all;overflow-wrap:break-word;}
  [data-theme] .side-sticky input[type=number][style*="width: 7"],[data-theme] .side-sticky input[type=number][style*="width: 6"]{width:calc(82px + 14*var(--d))!important;}
  /* 原料庫的組件：主螢幕一排三個，這裡放兩個（三個會把名稱切掉） */
  .page-wrap div:has(>.cp-item){display:grid!important;grid-template-columns:repeat(auto-fill,minmax(396px,1fr));}
  .page-wrap .cp-item{display:flex!important;min-width:0;}
  [data-theme] .cp-item>input:nth-child(1){flex:1 1 0;width:0!important;min-width:0;}
  [data-theme] .cp-item>input:nth-child(2){flex:0 0 auto;width:max(86px,calc(86px + 16*var(--d)))!important;}
  [data-theme] .cp-item>input:nth-child(3){flex:0 0 78px;width:78px!important;}
  /* 表格：欄數跟主螢幕一樣，靠字級、內距、品名兩行放下 */
  [data-theme] table th{font-size:calc(14px + 1*var(--d))!important;white-space:nowrap;}
  [data-theme] table td[style*="font-size: 12px"],[data-theme] table td[style*="font-size: 13px"]{font-size:calc(15px + 1*var(--d))!important;}
  .tb-ord,.tb-ord-sl,.tb-ord-sp,.tb-cost,.tb-ch{min-width:0!important;}
  .tb-ord-sl th,.tb-ord-sl td,.tb-ord-sp th,.tb-ord-sp td{padding:calc(7px + 3*var(--d)) calc(8px + 6*var(--d))!important;}
  .tb-ord th,.tb-ord td{padding:calc(7px + 3*var(--d)) calc(5px + 3*var(--d))!important;}
  .tb-ord td[colspan],.tb-ord-sl td[colspan],.tb-ord-sp td[colspan],.tb-cost td[colspan]{padding:12px 16px!important;}
  [data-theme] table.tb-ord td[style*="font-size: 13px"]{font-size:calc(14px + 2*var(--d))!important;}
  .tb-ord td:nth-child(3)>div:first-child,.tb-ord-sl td:nth-child(2)>div:first-child,.tb-ord-sp td:nth-child(2)>div:first-child{white-space:normal!important;display:-webkit-box!important;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-height:1.35;}
  .tb-ord td:nth-child(3){max-width:none!important;}
  .tb-ord td:nth-child(3)>div{max-width:calc(168px + 40*var(--d))!important;}
  .tb-cost th,.tb-cost td{padding:4px calc(7px + 3*var(--d))!important;}
  .tb-cost td:nth-child(1){max-width:calc(320px + 60*var(--d))!important;}
  .tb-cost th{padding-top:8px!important;padding-bottom:8px!important;}
  .tb-ch th,.tb-ch td{padding:calc(6px + 3*var(--d)) calc(6px + 4*var(--d))!important;}
}
/* ─── 行動版版面（≤600px）─────────────────────────────────────────
   老闆 2026-09-06：「手機不需要的可以省略，電腦版不動」。
   2026-12-22 改版：字放大、好按（照出貨KPI 新版的字級，顏色沿用這一套）。
   所有規則都關在這個 media query 裡，電腦與平板（>600px）完全不受影響。
   原則：①內文與數字 16px 起、說明字最小 14px ②能按的東西至少 44px 高
   ③淨利／營收／淨利率放最上面放大 ④指標一行一項：左邊名稱、右邊數字
   ⑤成本資料庫、訂單明細、參數先收合（Fold）⑥表格只留必看欄，其餘點那一列看。 */
@media(max-width:600.98px){
  .m-hide,.mf-dup{display:none!important;}
  .m-only{display:block;}
  .m-inl{display:inline;}
  /* ── 字級對照：比對的是 inline style 字串（React 會寫成「font-size: 11px」）── */
  [data-theme] [style*="font-size: 10px"]{font-size:14px!important;}
  [data-theme] [style*="font-size: 11px"]{font-size:15px!important;}
  [data-theme] [style*="font-size: 12px"],[data-theme] [style*="font-size: 13px"]{font-size:16px!important;}
  [data-theme] [style*="font-size: 14px"],[data-theme] [style*="font-size: 15px"]{font-size:18px!important;}
  /* 輸入框一律 16px：小於 16px 時 iPhone 點進去會自動把整頁放大 */
  [data-theme] input[style],[data-theme] select[style]{font-size:16px!important;}
  [data-theme] input{text-overflow:ellipsis;}
  /* ── 能按的東西 ── */
  [data-theme] button,[data-theme] select,[data-theme] input:not([type=checkbox]),[data-theme] [role=button]{min-height:44px!important;}
  [data-theme] button[style*="width: 24px"]{min-width:44px!important;}
  [data-theme] button[style*="width: 24px"] svg{width:20px;height:20px;}
  input[type=checkbox]{width:24px;height:24px;}
  [data-theme] button[aria-label$="一頁"]{min-width:48px!important;font-size:20px!important;}
  .page-wrap label{min-height:44px;white-space:normal!important;gap:10px!important;}
  /* 通路勾選框：框本身 24px，外面那圈也按得到 */
  .ck{display:flex;align-items:center;min-width:32px;cursor:pointer;}
  /* ── 頁首：標題＋同步狀態一行、四顆分頁鈕平分一行、年月＋深淺色一行 ── */
  .hd-wrap{padding:10px 12px 12px!important;gap:10px 8px!important;}
  .hd-r{display:contents!important;}
  .hd-l{order:1;flex:1 1 0;min-width:0;gap:8px!important;}
  .hd-l h1{font-size:18px!important;line-height:1.3;}
  .sync-dot{order:2;flex:0 0 auto;padding:5px 10px!important;}
  .hd-tabs{order:3;flex:1 1 100%;}
  [data-theme] .hd-tabs>button{flex:1 1 0;padding:0!important;font-size:17px!important;}
  .hd-sel{order:4;flex:1 1 0;min-width:0;padding:6px 10px!important;}
  .hd-range{order:6;flex:1 1 100%;flex-wrap:wrap;}
  .hd-range input{flex:1 1 120px;min-width:0;}
  .hd-theme{order:5;width:44px!important;height:44px!important;flex:0 0 auto;}
  .hd-theme svg{width:20px;height:20px;}
  /* 卡片內距 24→14。比對的是 inline style 字串，日後若把 padding 改成別的值，
     這幾行會靜靜失效（不會壞版面），那時同步改這裡的數字即可 */
  .page-wrap{padding:12px 12px 48px!important;}
  .page-wrap [style*="padding: 24px"]{padding:14px!important;}
  .page-wrap [style*="padding: 22px 24px"]{padding:14px!important;}
  .page-wrap [style*="padding: 32px 36px"]{padding:16px 14px!important;}
  .page-wrap [style*="padding: 28px 36px"]{padding:16px 14px!important;}
  .page-wrap [style*="padding: 20px 22px"]{padding:12px 14px!important;}
  .page-wrap [style*="padding: 18px 24px"]{padding:14px!important;}
  .page-wrap [style*="padding: 14px 20px"]{padding:14px!important;}
  .gm{gap:16px;}
  /* ── 主卡：狀態標籤 → 淨利（最大）→ 營收 → 淨利率 → 補充說明 → 損益分解（跟總覽同一個順序）── */
  .hx{display:flex;flex-direction:column;}
  .hx-main{order:1;}
  .hx-tags{order:0;margin:0 0 14px!important;}
  .hx-wf{order:3;margin-top:16px!important;padding-top:14px!important;}
  .hx-main,.hero-row{flex-direction:column!important;flex-wrap:nowrap!important;align-items:stretch!important;gap:0!important;margin-bottom:0!important;}
  .hx-l{display:contents;}
  [data-theme] .hx-k{order:1;font-size:16px!important;letter-spacing:0!important;}
  .hero-num,.hero-num-md{order:2;font-size:clamp(36px,11.4vw,44px);}
  .m-rev{order:3;display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-top:14px;padding:10px 0;border-top:1px solid var(--s3);font-size:16px;font-weight:600;color:var(--t3);}
  .m-rev>b{font-family:'JetBrains Mono',monospace;font-size:26px;line-height:1.15;letter-spacing:-0.04em;font-weight:700;color:var(--t1);white-space:nowrap;}
  .hero-side,.ov-k{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:2px 12px;padding:10px 0;border-top:1px solid var(--s3);text-align:left!important;}
  .hero-side{order:4;}
  .ov-k1{order:4;}
  .ov-k2{order:5;}
  .hero-side>div:first-child,.ov-k>div:first-child{font-size:16px!important;margin-bottom:0!important;}
  .hero-side>div:nth-child(3),.ov-k>div:nth-child(3){grid-column:1/-1;margin-top:0!important;text-align:right;font-size:15px!important;}
  .hero-pct,.hero-pct-md{font-size:26px;letter-spacing:-0.04em;white-space:nowrap;}
  .hx-t{order:6;margin-top:4px!important;line-height:1.6;}
  .hx-cmp{order:7;margin-top:10px!important;}
  .hx-cmp>div,.hx-cmp>button{flex:1 1 100%;}
  .ov-cmpn{order:8;}
  .hx-l>.mf{order:9;margin-top:10px;border-top:1px solid var(--s3);}
  .ov-inv{line-height:1.7;margin:0 0 10px!important;}
  .ov-inv>span{display:block;margin-left:0!important;}
  /* 損益分解：一行一項（左名稱、右金額），拿掉箭頭 */
  .wf-cell{flex:1 1 100%!important;min-width:0!important;display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:8px 0!important;text-align:left!important;}
  .wf-cell>div:first-child{font-size:16px!important;margin-bottom:0!important;}
  .wf-arr{display:none!important;}
  .wf-num{font-size:20px!important;white-space:nowrap;}
  /* ── 指標：一張卡一行一項。每一項上緣一條線、整組往上移 1px，第一項的線剛好被卡片邊緣蓋掉
     （第一項或最後一項在手機收起來時，不會多一條線或少一條線）── */
  .page-wrap .g4,.page-wrap .g3{display:block;overflow:hidden;background:var(--s1);border:1px solid var(--s3);border-radius:16px;}
  .page-wrap .g4>div,.page-wrap .g3>div{position:relative;top:-1px;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:2px 12px;padding:12px 14px!important;border:0!important;border-top:1px solid var(--s3)!important;border-radius:0!important;}
  .page-wrap .g4>div>div,.page-wrap .g3>div>div{margin:0!important;}
  .page-wrap .g4>div>div:nth-child(3),.page-wrap .g3>div>div:nth-child(3){grid-column:1/-1;line-height:1.5;}
  .page-wrap .kpi-num,.page-wrap .kpi-num-md{font-size:24px!important;letter-spacing:-0.04em!important;}
  /* ── 收合 ── */
  .mf{display:block;}
  .mf-btn{display:flex;align-items:center;gap:8px;width:100%;padding:4px 0;border:0;background:none;color:var(--t1);text-align:left;font-size:18px;font-weight:700;}
  .mf-t{min-width:0;}
  .mf-s{margin-left:auto;font-size:15px;font-weight:600;color:var(--t3);text-align:right;white-space:nowrap;}
  .mf-i{flex:0 0 auto;color:var(--t3);transition:transform .15s;}
  .mf-s+.mf-i{margin-left:0;}
  .mf-t+.mf-i{margin-left:auto;}
  .mf[data-open="1"]>.mf-btn .mf-i{transform:rotate(180deg);}
  .mf[data-open="0"]>.mf-body{display:none;}
  .mf[data-open="1"]>.mf-body{display:block;padding-top:10px;}
  .side-sticky .mf[data-open="1"]>.mf-body{display:flex;flex-direction:column;gap:12px;}
  .side-sticky{padding:14px!important;}
  .hx-l>.mf>.mf-btn{font-size:16px;font-weight:600;color:var(--t3);}
  .hx-l>.mf .mf-s{font-family:'JetBrains Mono',monospace;font-size:18px;color:var(--t1);}
  .hx-l>.mf[data-open="1"]>.mf-body{padding-top:0;}
  /* 匯入報表、重置本期＝手機不做的事 */
  .imp-zone,.imp-res,.reset-row{display:none!important;}
  /* 參數側欄移到資料下面（手機一進來先看到數字，不是設定） */
  .side-col{order:2;}
  .page-wrap{overflow-anchor:none;}
  .page-wrap .wf7 .wf-cell{padding-top:4px!important;padding-bottom:4px!important;}
  /* ── 總覽 ── */
  .ov-six{order:1;}
  .ov-trend{order:2;}
  .ov-six~*:not(.ov-trend){order:3;}
  .ov-jump,.imp-ov{display:none!important;}
  .ov-al-m{order:8;margin-top:14px;}
  .ov-al-t{display:flex;align-items:center;gap:6px;font-size:18px;font-weight:700;margin-bottom:10px;}
  .ov-al-b{display:flex;align-items:center;justify-content:center;gap:4px;width:100%;margin-top:8px;border:1px solid var(--s3);border-radius:10px;background:var(--s1);color:var(--t2);font-size:16px;font-weight:700;}
  .ov6-sum{order:3;flex:1 1 100%;}
  .ord-nm{font-size:15px;line-height:1.4;color:var(--t2);margin-top:2px;max-width:40vw;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;}
  .ord-d svg,.page-wrap th svg{width:18px;height:18px;flex:0 0 auto;}
  .so-off{display:none;}
  .page-wrap [style*="max-height: 480px"]{max-height:none!important;}
  /* 官網第三排指標收成一張可以點開的卡 */
  .gm main>.mf{background:var(--s1);border:1px solid var(--s3);border-radius:16px;padding:10px 14px;}
  .gm main>.mf .g4{border:0;border-radius:0;margin:0 -14px;}
  .pie-w{order:10;display:block;margin:14px 0 0;align-self:stretch;}
  .pie-box{margin:0 auto;}
  .ch-legend{grid-template-columns:1fr 1fr;gap:10px 14px;margin:14px 0 18px;}
  .al-gt{display:none;}
  [data-theme] .ch-legend>div{display:flex;font-size:15px!important;gap:6px;letter-spacing:-0.02em;}
  .al-p{min-width:0;}
  .al-r.big{flex-wrap:wrap;gap:4px 8px!important;}
  .al-r.big .al-m{order:4;flex:1 1 100%!important;letter-spacing:-0.02em;}
  .al-r.big .al-b{flex:1 1 auto;font-size:17px!important;}
  .ov-al-t>span{margin-left:auto;font-size:15px;color:var(--dn);}
  .rcp{width:44px!important;padding:0!important;font-size:0!important;}
  .ch-legend>div>div:first-child{width:12px!important;height:12px!important;flex:0 0 auto;}
  .ch-legend>div>span:nth-child(3){margin-left:auto;}
  .lg-amt{display:none!important;}
  .gcmp-c>div:first-child{margin-bottom:4px!important;}
  .gcmp-c>div:first-child span{font-size:18px!important;}
  [data-theme] .go-btn{font-size:15px!important;padding:0 14px!important;}
  /* 三平台：淨利／營收／淨利率一行一項；營業費率；筆數、客單價點「詳細分析」看
     （營業費率留著：詳細頁只有金額，沒有加權後的比率） */
  .gk{display:flex!important;flex-direction:column;gap:0!important;}
  .gk>div{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:0 12px;padding:8px 0!important;border-radius:0!important;background:none!important;border-top:1px solid var(--s3);}
  .gk>div:nth-child(1){order:1;}
  .gk>div:nth-child(3){order:2;}
  .gk>div:nth-child(2){order:3;}
  .gk>div:nth-child(5){order:4;}
  .gk>div:nth-child(4),.gk>div:nth-child(6){display:none;}
  .gk>div>div:first-child{font-size:16px!important;margin-bottom:0!important;}
  .gk>div>div:nth-child(2){font-size:20px!important;letter-spacing:-0.03em;}
  .gk>div>div:nth-child(3){grid-column:1/-1;text-align:right;margin-top:0!important;}
  /* 趨勢圖圖例：允許換行，避免「淨利」被擠成一個字一行 */
  .trend-legend{flex-wrap:wrap!important;gap:4px 14px!important;}
  .trend-legend>span{white-space:nowrap;}
  .trend-legend>span>span{width:12px!important;height:4px!important;}
  .rank-n{white-space:normal!important;}
  /* ── 寬表格：手機只留必看欄並解除 minWidth ── */
  .page-wrap th{font-size:15px!important;}
  .tb-ov th,.tb-ov td,.tb-ch th,.tb-ch td,.tb-ord th,.tb-ord td,.tb-ord-sl th,.tb-ord-sl td,.tb-ord-sp th,.tb-ord-sp td{padding-left:6px!important;padding-right:6px!important;}
  .tb-ov td,.tb-ch td{padding-top:12px!important;padding-bottom:12px!important;}
  /* 六通路表只留 通路／淨利／淨利率，點那一列看營收、毛利率、訂單數、客單價、佔全公司、開票。
     通路欄桌機有 min-width:150（給長條圖），手機解掉並允許換行，否則淨利率會被卡片邊緣切掉
     （表格能用的寬是卡片內容寬，不是視窗寬） */
  .tb-ov{min-width:0!important;}
  .tb-ov th:nth-child(2),.tb-ov td:nth-child(2),.tb-ov th:nth-child(4),.tb-ov td:nth-child(4),.tb-ov th:nth-child(5),.tb-ov td:nth-child(5),.tb-ov th:nth-child(6),.tb-ov td:nth-child(6),.tb-ov th:nth-child(7),.tb-ov td:nth-child(7),.tb-ov th:nth-child(9),.tb-ov td:nth-child(9){display:none;}
  .tb-ov td:first-child{min-width:0!important;white-space:normal!important;}
  .tb-ov td:first-child>div:first-child{flex-wrap:wrap;gap:2px 6px!important;}
  /* 通路拆解只留 勾選／通路／營收／淨利率，其餘點那一列看 */
  .tb-ch{min-width:0!important;}
  .tb-ch th:nth-child(4),.tb-ch td:nth-child(4),.tb-ch th:nth-child(5),.tb-ch td:nth-child(5),.tb-ch th:nth-child(6),.tb-ch td:nth-child(6),.tb-ch th:nth-child(7),.tb-ch td:nth-child(7),.tb-ch th:nth-child(9),.tb-ch td:nth-child(9),.tb-ch th:nth-child(10),.tb-ch td:nth-child(10){display:none;}
  .tb-ch td:nth-child(2){white-space:normal!important;}
  .tb-ch td:nth-child(2)>span{margin-left:0!important;}
  .tb-ch td:first-child{padding:0!important;width:32px;}
  .tb-ov tr[tabindex],.tb-ch tr[tabindex]{cursor:pointer;}
  .m-chev{display:inline-block;vertical-align:-3px;margin-left:2px;color:var(--t3);}
  .m-chev.on{transform:rotate(180deg);}
  .page-wrap .row-more>td:first-child{padding:6px 12px!important;background:var(--s2)!important;border-bottom:1px solid var(--s3);}
  .rm-grid{font-size:16px;text-align:left;}
  .rm-grid>div{display:flex;justify-content:space-between;gap:12px;padding:5px 0;}
  .rm-grid span{color:var(--t3);}
  .rm-grid b{font-family:'JetBrains Mono',monospace;font-weight:700;letter-spacing:-0.03em;}
  /* 成本資料庫只留 商品（規格寫在品名下面）／單位成本／配方；刪除用電腦做 */
  .tb-cost{min-width:0!important;}
  .tb-cost th,.tb-cost td{padding-left:6px!important;padding-right:6px!important;}
  .tb-cost th:nth-child(2),.tb-cost td:nth-child(2),.tb-cost th:nth-child(3),.tb-cost td:nth-child(3),.tb-cost th:nth-child(4),.tb-cost td:nth-child(4),.tb-cost th:nth-child(5),.tb-cost td:nth-child(5){display:none;}
  /* 品名允許換行：長品名原本把單位成本擠到畫面外（2026-11-03 稽核） */
  .tb-cost td:nth-child(1){white-space:normal!important;min-width:0!important;max-width:none!important;word-break:break-word;}
  .tb-cost td:nth-child(1)>div{white-space:normal!important;}
  .cost-opt{margin-top:2px;font-size:15px;font-weight:500;color:var(--t3);}
  /* 訂單表手機只留 日期（通路或單號在下面）／營收／淨利；商品、費用、成本、發票點開那一列看 */
  .tb-ord{min-width:0!important;}
  .ord-warn-m{display:inline!important;}
  .tb-ord th:nth-child(2),.tb-ord td:nth-child(2),.tb-ord th:nth-child(3),.tb-ord td:nth-child(3),.tb-ord th:nth-child(4),.tb-ord td:nth-child(4),.tb-ord th:nth-child(6),.tb-ord td:nth-child(6),.tb-ord th:nth-child(7),.tb-ord td:nth-child(7),.tb-ord th:nth-child(9),.tb-ord td:nth-child(9){display:none;}
  .tb-ord .ord-id{display:none;}
  .ord-id{letter-spacing:-0.05em;}
  /* 訂單表手機不再框成一小塊自己捲（點開的明細會只露一半），直接跟著整頁捲 */
  .page-wrap [style*="max-height: 500px"]{max-height:none!important;}
  .tb-ord th,.tb-ord-sl th,.tb-ord-sp th,.ord-d{white-space:nowrap;}
  .ord-ch{margin-top:2px;font-size:15px;}
  .od-id{margin-bottom:8px;font-size:15px;color:var(--t3);word-break:break-all;}
  .tb-ord-sl{min-width:0!important;}
  .tb-ord-sl th:nth-child(2),.tb-ord-sl td:nth-child(2),.tb-ord-sl th:nth-child(4),.tb-ord-sl td:nth-child(4),.tb-ord-sl th:nth-child(5),.tb-ord-sl td:nth-child(5),.tb-ord-sl th:nth-child(6),.tb-ord-sl td:nth-child(6){display:none;}
  .tb-ord-sp{min-width:0!important;}
  .tb-ord-sp th:nth-child(2),.tb-ord-sp td:nth-child(2),.tb-ord-sp th:nth-child(4),.tb-ord-sp td:nth-child(4),.tb-ord-sp th:nth-child(5),.tb-ord-sp td:nth-child(5),.tb-ord-sp th:nth-child(6),.tb-ord-sp td:nth-child(6){display:none;}
  /* 訂單點開的明細：品名一行、金額一行，金額不折行 */
  .od-grid{grid-template-columns:minmax(0,1fr)!important;}
  .od-item{flex-wrap:wrap;gap:2px 10px!important;}
  .od-item>span:first-child{flex:1 1 100%;}
  .od-item>span:last-child{margin-left:auto;}
  .od-line{gap:12px;}
  .od-line>span:last-child{flex:0 0 auto;white-space:nowrap;}
  /* 工具列：搜尋框自己一行 */
  .tool-row>div{flex:1 1 100%;flex-wrap:wrap;}
  .m-full{flex:1 1 100%;}
  .m-full>input{width:100%!important;}
  /* 配方編輯器：一條組件拆兩行（名稱一行、用量與小計一行）。原本整行不換行最少要 364px，
     編輯器一打開整張成本表被撐寬 81px（320 寬的手機 136px）要左右滑（2026-11-13） */
  .rcp-line{flex-wrap:wrap;row-gap:2px;}
  .rcp-name{flex:1 1 100%;min-width:0!important;}
  .rcp-line>input{width:84px!important;}
  /* 原料庫：一顆原料拆兩行（名稱一行，單價、分類、刪除一行） */
  .cp-box{padding:8px 10px!important;}
  .cp-item{display:flex!important;flex-wrap:wrap;width:100%;gap:6px!important;padding:8px!important;}
  .cp-item>input:nth-child(1){flex:1 1 100%;}
  .cp-item>input:nth-child(2){flex:1 1 80px;min-width:0;}
  .cp-item>input:nth-child(3){flex:1 1 90px;min-width:0;}
  .cp-new{gap:8px!important;}
  .cp-new>input:nth-child(1){flex:1 1 100%;}
  .cp-new>input:nth-child(2){flex:1 1 72px;min-width:0;}
  .cp-new>input:nth-child(3){flex:3 1 150px;min-width:0;}
  .cp-box input[placeholder^="搜尋"]{width:100%!important;max-width:none!important;}
  /* 泛稱品項成本率卡：只留 商品／本期營收／成本率／估算毛利率（2026-11-12 掃描） */
  .tb-ratio th,.tb-ratio td{padding-left:6px!important;padding-right:6px!important;}
  .tb-ratio th:nth-child(4),.tb-ratio td:nth-child(4){display:none;}
  .tb-ratio th{white-space:normal;}
  /* 確認框：兩顆鈕平分一行 */
  .dlg button{flex:1 1 0;justify-content:center;}
}
/* 400 以下：門市訂單表內距再收；單號放不下時可折行（17 碼單號是官網訂單表最寬的東西） */
@media(max-width:400.98px){
  .tb-ord th,.tb-ord td{padding-left:4px!important;padding-right:4px!important;}
  .ord-id{word-break:break-all;}
  /* 通路拆解：合計滿千萬、或淨利率是負兩位數時會多一個字，內距與字距先收、真的放不下由通路名稱讓位 */
  .tb-ch th,.tb-ch td{padding-left:4px!important;padding-right:4px!important;}
  .tb-ch td,.tb-ov td{letter-spacing:-0.05em;}
  .tb-ch td:nth-child(2),.tb-ov td:first-child{overflow-wrap:anywhere;letter-spacing:0;}
  .tb-ch td:nth-child(2)>span,.tb-ov td:first-child span{white-space:normal!important;}
  /* 標籤整顆換到下一行，不從中間斷開 */
  .tb-ch td:nth-child(2)>span{display:inline-block;max-width:100%;}
  /* 訂單表的金額與日期：字距收一點，單筆百萬、大虧損也放得下 */
  .tb-ord td:nth-child(5),.tb-ord td:nth-child(8),.tb-ord-sl td:nth-child(3),.tb-ord-sl td:nth-child(7),.tb-ord-sp td:nth-child(3),.tb-ord-sp td:nth-child(7),.ord-d{letter-spacing:-0.05em;}
}
/* 359 以下（舊款手機、或開了「放大顯示」的手機，最窄 320）：表格內距再收，字級不縮 */
@media(max-width:359.98px){
  .tb-ov th,.tb-ov td,.tb-ord th,.tb-ord td,.tb-ratio th,.tb-ratio td,.tb-cost th,.tb-cost td{padding-left:3px!important;padding-right:3px!important;}
  .tb-ord-sl th,.tb-ord-sl td,.tb-ord-sp th,.tb-ord-sp td{padding-left:3px!important;padding-right:3px!important;}
  .tb-ord-sl th:last-child,.tb-ord-sp th:last-child,.tb-ord th:nth-child(8){white-space:normal;}
  .hd-logo{display:none!important;}
  .tb-ch th,.tb-ch td{padding-left:3px!important;padding-right:3px!important;}
  .m-chev{width:14px;height:14px;margin-left:0;vertical-align:-2px;}
  [data-theme] .go-btn{font-size:14px!important;padding:0 8px!important;white-space:nowrap;}
  .tb-ch .m-chev{width:12px;height:12px;}
  .tb-ch td:nth-child(2){letter-spacing:-0.05em;word-spacing:-3px;}
  .ck{min-width:28px;}
  .tb-ch td:first-child{width:28px;}
}
`;

/* ─── 手機版專用小元件（2026-12-22）──────────────────────────────
   Fold：手機上一張卡先只露標題，點開才看內容。電腦與平板 .mf／.mf-body 是 display:contents、
   標題鈕是 display:none，等於沒有這一層（內容一直都在，不會因為轉向而重新掛載）。
   開合狀態記在 foldMem，切換分頁回來不用再點一次；重新整理就回到收合 */
const foldMem = {};
const openFold = (id) => {
  foldMem[id] = true;
  window.dispatchEvent(new CustomEvent("upc-fold", { detail: id }));
};
const Fold = ({ id, title, sub, children }) => {
  const [open, setOpen] = useState(() => !!foldMem[id]);
  useEffect(() => {
    const on = (e) => {
      if (e.detail === id) setOpen(true);
    };
    window.addEventListener("upc-fold", on);
    return () => window.removeEventListener("upc-fold", on);
  }, [id]);
  return (
    <div className="mf" data-open={open ? "1" : "0"}>
      <button
        type="button"
        className="mf-btn"
        aria-expanded={open}
        onClick={() => {
          foldMem[id] = !open;
          setOpen(!open);
        }}
      >
        <span className="mf-t">{title}</span>
        {sub ? <span className="mf-s">{sub}</span> : null}
        <ChevronDown className="mf-i" size={22} />
      </button>
      <div className="mf-body">{children}</div>
    </div>
  );
};
/* ─── 各頁共用（2026-12-23 全掃）────────────────────────────── */
/* 搜尋比對：用空白切成幾個詞，每個詞都要出現才算；前後多的空白不影響（從後台複製單號常帶空白） */
const matchWords = (query, ...texts) => {
  const ws = safeText(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!ws.length) return true;
  const t = texts.map((x) => String(x ?? "")).join(" ").toLowerCase();
  return ws.every((w) => t.includes(w));
};
/* 蝦皮品名開頭都是【天下第一好茶】，畫面上拿掉才看得到是哪一款；只管顯示，鍵、搜尋、匯出用原值 */
const stripShop = (name) => String(name || "").replace(/^【天下第一好茶】\s*/, "");
/* 搜尋框：有字時右邊出現清除鈕。width 給電腦版寬度，其餘樣式三頁同一套 */
const SearchBox = ({ value, onChange, placeholder, label, wrapStyle, inputStyle }) => (
  <div style={{ position: "relative", ...wrapStyle }}>
    <Search
      size={14}
      color="var(--t4)"
      style={{ position: "absolute", left: 11, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }}
    />
    <input
      type="text"
      placeholder={placeholder}
      aria-label={label || placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && value) onChange("");
      }}
      style={{
        ...inp,
        width: "100%",
        textAlign: "left",
        borderRadius: 10,
        padding: "8px 36px 8px 32px",
        fontSize: 13,
        ...inputStyle,
      }}
    />
    {value ? (
      <button
        type="button"
        className="sb-x"
        aria-label="清除搜尋"
        title="清除搜尋"
        onClick={() => onChange("")}
        style={{
          position: "absolute",
          right: 2,
          top: "50%",
          transform: "translateY(-50%)",
          width: 32,
          height: 32,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "transparent",
          border: "none",
          color: "var(--t3)",
          cursor: "pointer",
        }}
      >
        <X size={14} />
      </button>
    ) : null}
  </div>
);
/* 捲到頁面上的某一塊（扣掉黏在上面的頁首）；等篩選與搜尋的延遲跑完再捲 */
const scrollToSec = (id, delay = 320) =>
  setTimeout(() => {
    const el = document.getElementById(id);
    if (!el) return;
    const top = el.getBoundingClientRect().top + window.scrollY - 76;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, delay);

/* 手機版表格：放不下的欄位收起來，點那一列看。on＝窄螢幕才生效，電腦與平板回傳空物件 */
const tapRow = (on, open, toggle) =>
  on
    ? {
        tabIndex: 0,
        "aria-expanded": open,
        onClick: toggle,
        onKeyDown: (e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          }
        },
      }
    : {};
const RowMore = ({ span, items }) => (
  <tr className="row-more">
    <td colSpan={span}>
      <div className="rm-grid">
        {items.map(([k, v]) => (
          <div key={k}>
            <span>{k}</span>
            <b>{v}</b>
          </div>
        ))}
      </div>
    </td>
  </tr>
);

/* ─── Small UI Components ──────────────────────────────────────── */
const mono = "'JetBrains Mono',monospace";
const inp = {
  border: "1px solid var(--s3)",
  borderRadius: 6,
  padding: "6px 8px",
  fontSize: 13,
  fontWeight: 500,
  outline: "none",
  textAlign: "right",
  fontFamily: mono,
  background: "var(--s2)",
  color: "var(--t1)",
  transition: "border-color .15s",
};
const sel = {
  border: "1px solid var(--s3)",
  borderRadius: 8,
  padding: "6px 12px",
  fontSize: 12,
  fontWeight: 600,
  background: "var(--s1)",
  color: "var(--t1)",
  outline: "none",
  cursor: "pointer",
};
const th = {
  position: "sticky",
  top: 0,
  background: "var(--s2)",
  fontSize: 11,
  color: "var(--t3)",
  fontWeight: 700,
  padding: "10px 14px",
  borderBottom: "1px solid var(--s3)",
  zIndex: 1,
  userSelect: "none",
  /* 手指游標只給可排序的表頭（SortTh 自己加）：以前寫在這裡，「通路／商品／備註／發票」
     這些不能排序的表頭也變手指，像是可以點（2026-11-12 掃描） */
};
/* 圖示鈕（配方／刪除／移除）的點擊範圍一律 24×24：以前是圖示 11–12px＋內距 2px＝16–18px，
   手機上很難點中（WCAG 2.2 建議至少 24×24）（2026-11-12 掃描） */
const iconBtn = {
  padding: 0,
  width: 24,
  height: 24,
  justifyContent: "center",
  flex: "0 0 auto",
};
const td2 = {
  padding: "10px 14px",
  borderBottom: "1px solid var(--s3)",
  fontSize: 13,
  verticalAlign: "middle",
  background: "var(--s1)",
};

const SyncDot = ({ status, last }) => {
  const m = {
    idle: { l: "離線", c: "var(--t3)" },
    connecting: { l: "連線中", c: "var(--wn)" },
    synced: { l: "已同步", c: "var(--up)" },
    pending: { l: "待同步", c: "var(--wn)" },
    saving: { l: "儲存中", c: "var(--orange)" },
    error: { l: "失敗", c: "var(--dn)" },
  };
  const v = m[status] || m.idle;
  const t = last
    ? new Date(last).toLocaleString("zh-TW", { hour12: false })
    : "—";
  return (
    <div
      role="status"
      className="sync-dot"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "5px 12px",
        borderRadius: 99,
        fontSize: 11,
        fontWeight: 600,
        background: "var(--s2)",
        color: v.c,
        fontFamily: mono,
      }}
    >
      <div style={{ width: 6, height: 6, borderRadius: 99, background: v.c }} />
      {(status === "connecting" || status === "saving") && (
        <Loader2 size={11} className="spin" />
      )}
      <span>{v.l}</span>
      <span className="m-hide" style={{ color: "var(--s4)" }}>·</span>
      <span className="m-hide" style={{ color: "var(--t2)", fontSize: 10 }}>{t}</span>
    </div>
  );
};

const Tag = ({ children, v = "default", style: st = {}, onClick, className }) => {
  const vs = {
    default: { bg: "var(--s2)", c: "var(--t2)", bd: "var(--s3)" },
    ok: { bg: "var(--up-dim)", c: "var(--up)", bd: "var(--up-bdr)" },
    bad: { bg: "var(--dn-dim)", c: "var(--dn)", bd: "var(--dn-bdr)" },
    warn: { bg: "var(--wn-dim)", c: "var(--wn)", bd: "var(--wn-bdr)" },
  };
  const s = vs[v] || vs.default;
  /* 可點的 Tag（例如 Hero「未填成本 N」跳轉）要能用鍵盤到達，
     與檔內其他可點非按鈕元素同一套：role/tabIndex/onKeyDown */
  const clickable = typeof onClick === "function";
  return (
    <span
      className={className}
      onClick={onClick}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick(e);
              }
            }
          : undefined
      }
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "4px 10px",
        borderRadius: 6,
        fontSize: 11,
        fontWeight: 700,
        background: s.bg,
        color: s.c,
        border: `1px solid ${s.bd}`,
        ...st,
      }}
    >
      {children}
    </span>
  );
};

/* 跟目標差多少：兩個百分比相減寫「百分點」，不寫 %，免得看成比例 */
const PtGap = ({ d }) => (
  <span style={{ marginLeft: "1em", color: d >= 0 ? "var(--up)" : "var(--wn)" }}>
    {d >= 0 ? "高" : "差"} {Math.abs(d).toFixed(2)} 百分點
  </span>
);
/* 各平台頁首的狀態：跟總覽同一句話。手機放不下，前面四個字收起來 */
const StTag = ({ m, target, none }) => {
  const r = roundRate(m);
  return (
    <Tag v={none ? "default" : r >= target ? "ok" : r > 0 ? "warn" : "bad"}>
      {none ? (
        "無資料"
      ) : r >= target ? (
        "達標"
      ) : r > 0 ? (
        <span>
          <span className="m-hide">有賺，但</span>未達目標 {Number((target * 100).toFixed(2))}%
        </span>
      ) : (
        "虧損"
      )}
    </Tag>
  );
};

const Btn = ({ children, v = "default", style: st = {}, ...p }) => {
  const vs = {
    default: {
      background: "var(--s2)",
      color: "var(--t1)",
      border: "1px solid var(--s3)",
    },
    primary: {
      background: "var(--accent-dim)",
      color: "var(--accent-text)",
      border: "1px solid var(--accent-bdr)",
    },
    danger: {
      background: "var(--dn-dim)",
      color: "var(--dn)",
      border: "1px solid var(--dn-bdr)",
    },
    ghost: {
      background: "transparent",
      color: "var(--t3)",
      border: "1px solid transparent",
    },
    shopee: {
      background: "var(--sp-accent-dim)",
      color: "var(--sp-accent)",
      border: "1px solid var(--sp-accent-bdr)",
    },
  };
  const s = vs[v] || vs.default;
  return (
    <button
      {...p}
      style={{
        ...s,
        borderRadius: 8,
        padding: "7px 14px",
        fontSize: 11,
        fontWeight: 700,
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        whiteSpace: "nowrap",
        ...st,
      }}
    >
      {children}
    </button>
  );
};

const Lbl = ({ children }) => (
  <div
    style={{
      fontSize: 12,
      fontWeight: 600,
      color: "var(--t3)",
      marginBottom: 4,
    }}
  >
    {children}
  </div>
);

const SortTh = ({ children, sortKey, currentSort, onSort, align = "left" }) => {
  const isActive = currentSort.key === sortKey;
  const dir = isActive ? currentSort.dir : null;
  return (
    <th
      scope="col"
      tabIndex={0}
      aria-sort={
        isActive ? (dir === "asc" ? "ascending" : "descending") : "none"
      }
      onClick={() => onSort(sortKey)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSort(sortKey);
        }
      }}
      style={{ ...th, cursor: "pointer", textAlign: align }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          justifyContent: align === "right" ? "flex-end" : "flex-start",
        }}
      >
        {children}
        {isActive ? (
          dir === "asc" ? (
            <ChevronUp size={10} />
          ) : (
            <ChevronDown size={10} />
          )
        ) : (
          /* 看得出來可以按；跟作用中的箭頭同大小，按下去欄名不會跳（D-20） */
          <ChevronDown className="so-off" size={10} style={{ opacity: 0.55 }} />
        )}
      </div>
    </th>
  );
};

/* 成本輸入框：本地草稿、失焦才寫回，避免每個按鍵觸發全表重算與雲端寫入 */
const CostInput = React.memo(function CostInput({
  costKey,
  label,
  value,
  miss,
  onCommit,
}) {
  const norm = (v) =>
    v === undefined || v === null || v === "" || Number(v) === 0
      ? ""
      : String(v);
  const [draft, setDraft] = useState(() => norm(value));
  const focused = useRef(false);
  /* 點進來那一刻框裡的字：離開時還是同一串＝沒動過，不送。別台這時剛改了同一格，才不會被舊值蓋回去 */
  const start = useRef("");
  useEffect(() => {
    if (!focused.current) setDraft(norm(value));
    // eslint-disable-next-line
  }, [value]);
  return (
    <input
      type="number"
      value={draft}
      placeholder="—"
      aria-label={label}
      onFocus={() => {
        focused.current = true;
        start.current = draft;
      }}
      onChange={(e) => setDraft(e.target.value)}
      /* 游標停在已聚焦的數字框上滾滑鼠滾輪，瀏覽器會直接加減數字；捲頁面時不小心就改到成本。
         滾輪一動就讓框失焦＝照常捲頁、數字不變（2026-11-12 掃描） */
      onWheel={(e) => e.currentTarget.blur()}
      onBlur={() => {
        focused.current = false;
        if (draft === start.current) {
          setDraft(norm(value));
          return;
        }
        const n = parseFloat(draft);
        /* 負數＝誤按，退回原值；呼叫端回 false＝被拒（雲端未就緒等），也退回——
           以前框裡留著沒存進去的數字，看起來像已存檔（2026-11-03 稽核，比照 FpInput） */
        if (Number.isFinite(n) && n < 0) {
          setDraft(norm(value));
          return;
        }
        /* 沒改就不送：以前點一下空白格再離開會寫一個 0 進成本表（多一次無謂的雲端寫入） */
        if (norm(draft) === norm(value)) {
          setDraft(norm(value));
          return;
        }
        if (onCommit(costKey, Number.isFinite(n) ? n : 0) === false)
          setDraft(norm(value));
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        e.currentTarget.blur();
      }}
      className={miss ? "iw" : Number(value) > 0 ? "iok" : ""}
      style={{ ...inp, width: 80 }}
    />
  );
});

/* 財務參數輸入框：同樣失焦才提交，避免每個按鍵觸發全部訂單重算＋雲端寫入 */
const FpInput = React.memo(function FpInput({ field, label, value, onCommit }) {
  const [draft, setDraft] = useState(() => String(value ?? ""));
  const focused = useRef(false);
  /* 同 CostInput：沒動過就不送 */
  const start = useRef("");
  useEffect(() => {
    if (!focused.current) setDraft(String(value ?? ""));
    // eslint-disable-next-line
  }, [value]);
  return (
    <input
      type="number"
      step="0.1"
      aria-label={label}
      value={draft}
      onFocus={() => {
        focused.current = true;
        start.current = draft;
      }}
      onChange={(e) => setDraft(e.target.value)}
      /* 滾輪不改數字（同 CostInput） */
      onWheel={(e) => e.currentTarget.blur()}
      onBlur={() => {
        focused.current = false;
        if (draft === start.current) {
          setDraft(String(value ?? ""));
          return;
        }
        /* 清空或打了非數字就失焦＝取消，退回原值：以前會把空字串寫進去，
           營業費／稅率變 0%、組件單價歸零，當下按鎖定還會把 0 凍進快照（2026-09-23 盤查 F07） */
        const t = String(draft ?? "").trim();
        /* 負數這裡的欄位都用不到（費率、單價、用量），一起退回（複審 C4） */
        if (t === "" || !Number.isFinite(Number(t)) || Number(t) < 0) {
          setDraft(String(value ?? ""));
          return;
        }
        if (t === String(value ?? "")) return;
        /* 呼叫端回 false＝被拒（雲端未就緒等），框內退回原值，不要留著沒生效的數字 */
        if (onCommit(field, t) === false) setDraft(String(value ?? ""));
      }}
      /* 擋掉 Enter 的預設動作：離開時若跳出確認框，同一下 Enter 會直接按到「確定」 */
      onKeyDown={(e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        e.currentTarget.blur();
      }}
      style={{ ...inp, width: 60, fontSize: 12 }}
    />
  );
});

/* 配方組件選擇器：可搜尋、點選後保持焦點連續加入（取代長下拉） */
const CompPicker = React.memo(function CompPicker({ compGroups, onPick }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  /* 清單（最高 260px）開在成本資料庫捲動區的下半部時，下半截會被捲動區切掉、要自己再捲才看得到。
     打開的時候自動捲到整個清單看得見；只在打開那一下捲，打字篩選時不動 */
  const listRef = useRef(null);
  useEffect(() => {
    if (open && listRef.current && listRef.current.scrollIntoView)
      listRef.current.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [open]);
  const groups = compGroups
    .map(([cat, list]) => [cat, list.filter(([, c]) => matchWords(q, c.name, c.cat))])
    .filter(([, l]) => l.length);
  const flat = groups.flatMap(([, l]) => l);
  const pick = (id) => {
    onPick(id);
    setQ("");
  };
  return (
    <div
      style={{ position: "relative", flex: "1 1 220px", maxWidth: 300 }}
      /* 焦點離開整個選擇器（輸入框＋清單）才關閉：以前輸入框失焦 120ms 就關，
         用 Tab 進清單時選項會被移除、焦點掉回頁面（2026-09-23 盤查 F52） */
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <input
        value={q}
        placeholder="＋ 搜尋組件加入（Enter 加第一筆）…"
        aria-label="搜尋組件加入配方"
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && flat.length) {
            e.preventDefault();
            pick(flat[0][0]);
          }
          if (e.key === "Escape") setOpen(false);
        }}
        style={{
          ...inp,
          width: "100%",
          textAlign: "left",
          fontSize: 12,
          padding: "7px 10px",
          fontFamily: "'Inter','Noto Sans TC',sans-serif",
        }}
      />
      {open && (
        <div
          ref={listRef}
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            zIndex: 30,
            /* 跟輸入框同寬（最寬 300）：清單就一定落在表格捲動區裡面。以前用
               min(320px, 100vw − 64px)，手機上比捲動區寬，右邊被切 14–20px */
            width: "100%",
            maxHeight: 260,
            overflowY: "auto",
            background: "var(--s1)",
            border: "1px solid var(--s3)",
            borderRadius: 10,
            boxShadow: "0 12px 40px rgba(0,0,0,.18)",
            padding: 4,
          }}
        >
          {groups.length === 0 && (
            <div style={{ padding: 10, fontSize: 11, color: "var(--t3)" }}>
              找不到符合的組件
            </div>
          )}
          {groups.map(([cat, list]) => (
            <div key={cat}>
              <div
                style={{
                  fontSize: 10,
                  fontWeight: 800,
                  color: "var(--accent-text)",
                  padding: "6px 8px 2px",
                  letterSpacing: "0.05em",
                }}
              >
                {cat}
              </div>
              {list.map(([id, c]) => (
                <div
                  key={id}
                  role="button"
                  tabIndex={0}
                  onMouseDown={(e) => {
                    /* mousedown（blur 前）選取＋保留輸入框焦點，連續加入 */
                    e.preventDefault();
                    pick(id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      pick(id);
                    }
                  }}
                  onMouseEnter={(e) =>
                    (e.currentTarget.style.background = "var(--s2)")
                  }
                  onMouseLeave={(e) =>
                    (e.currentTarget.style.background = "transparent")
                  }
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "5px 8px",
                    borderRadius: 6,
                    cursor: "pointer",
                    fontSize: 12,
                  }}
                >
                  <span
                    style={{
                      color: "var(--t1)",
                      fontWeight: 600,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {c.name}
                  </span>
                  <span
                    style={{
                      fontFamily: mono,
                      color: "var(--t3)",
                      fontSize: 11,
                      flexShrink: 0,
                    }}
                  >
                    {fmt$d(c.price)}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

/* ─── 成本資料庫的表格（官網／蝦皮／門市共用）─────────────────
   獨立出來並記住結果：訂單搜尋打字、同步燈換燈號時整張表不用重畫。
   官網有一千三百多列，先畫 60 列，捲到接近底部再補（2026-12-23 全掃 C-5） */
const COST_ROWS = 60;
/* 配方寫成一行字：「茶皇75g×4、茶罐(單罐)×2」 */
const recipeText = (lines, components) =>
  (lines || [])
    .map((l) => `${components?.[l.compId]?.name || "（組件已刪除）"}×${l.qty}`)
    .join("、");
const CostRow = React.memo(function CostRow({
  p,
  miss,
  cost,
  eff,
  ratio,
  hasRecipe,
  suggest,
  onEdit,
  onCost,
  onDelete,
}) {
  const profitVal = p.profitContribution ?? p.estProfit ?? 0;
  /* 還沒填成本：毛利寫「—」，不印整筆營收和 100%（跟訂單表同一套） */
  const noCost = miss && p.soldQty > 0;
  /* 整期都是送出去的（沒有收到錢）：毛利是負的只是贈品成本，不是賠錢，不用紅字 */
  const giftOnly = !(p.totalRevenue > 0);
  const gmVal =
    !noCost && p.totalRevenue > 0
      ? (p.totalRevenue - p.totalCost) / p.totalRevenue
      : null;
  const canDelete = hasRecipe || cost !== undefined;
  /* 鎖定的月份，本期算毛利用的成本跟現在的成本不同時才有值 */
  const usedC =
    p.soldQty > 0 &&
    p.unsnapped === false &&
    p.totalCost > 0 &&
    Math.abs(p.totalCost / p.soldQty - (Number(eff) || 0)) >= 0.05
      ? Math.round((p.totalCost / p.soldQty) * 100) / 100
      : null;
  return (
    <tr className={miss && p.soldQty > 0 ? "rw" : ""}>
      <td
        style={{ ...td2, fontWeight: 600, maxWidth: 260, overflow: "hidden" }}
        title={p.name}
      >
        <div
          style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
        >
          {/* 全部都是滿額贈送出去的（0 元）：毛利貢獻是負的成本，標出來免得看成賠錢商品（2026-11-03 稽核） */}
          {p.soldQty > 0 && p.paidQty === 0 && (
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                color: "var(--t3)",
                border: "1px solid var(--s3)",
                borderRadius: 4,
                padding: "0 4px",
                marginRight: 6,
              }}
            >
              贈品
            </span>
          )}
          {stripShop(p.name)}
        </div>
        {/* 手機：規格寫在品名下面（規格欄收起來） */}
        {p.option && p.option !== "標準規格" ? (
          <div className="m-only cost-opt">{p.option}</div>
        ) : null}
        {p.stale && (
          <div
            style={{
              fontSize: 10,
              fontWeight: 700,
              marginTop: 2,
              whiteSpace: "nowrap",
              color: p.neverSold ? "var(--t3)" : "var(--wn)",
            }}
          >
            {p.neverSold
              ? "無銷售紀錄"
              : `久未售出・最後 ${p.lastSold}（${p.staleDays} 天前）`}
          </div>
        )}
        {p.excludedOnly && (
          <div
            style={{
              fontSize: 10,
              fontWeight: 700,
              marginTop: 2,
              whiteSpace: "nowrap",
              color: "var(--t3)",
            }}
            title="這支只在「未計入 KPI」的通路賣出：不算進本期毛利，但鎖定時會一起凍結，成本照樣要填"
          >
            只在未計入通路賣出
          </div>
        )}
      </td>
      <td style={{ ...td2, color: "var(--t3)", fontSize: 12 }}>{p.option}</td>
      <td style={{ ...td2, textAlign: "right", fontWeight: 700, fontFamily: mono }}>
        {p.soldQty}
      </td>
      <td
        style={{
          ...td2,
          textAlign: "right",
          fontWeight: 700,
          fontFamily: mono,
          color: noCost
            ? "var(--t4)"
            : giftOnly
            ? "var(--t2)"
            : profitVal >= 0
            ? "var(--up)"
            : "var(--dn)",
        }}
      >
        {noCost ? "—" : fmt$(profitVal)}
      </td>
      <td
        style={{
          ...td2,
          textAlign: "right",
          fontWeight: 600,
          fontFamily: mono,
          color:
            gmVal === null
              ? "var(--t4)"
              : gmVal < 0
              ? "var(--dn)"
              : gmVal < 0.35
              ? "var(--wn)"
              : "var(--t1)",
        }}
      >
        {gmVal === null ? "—" : fmtP(gmVal)}
      </td>
      <td style={{ ...td2, textAlign: "right" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 4,
          }}
        >
          {/* 未填成本的列：輸入框本身已經是橘框＋「—」佔位，前面不再多放一個橘色「—」
              （兩個破折號並排）（2026-11-12 掃描） */}
          {/* 掛了率的門市鍵：標「估 X%」但輸入框保留——填了手填成本，
              率自動失效（優先序：配方 > 手填 > 率） */}
          {ratio > 0 && !hasRecipe && !(Number(cost) > 0) && (
            <span
              title="目前用成本率估算（上方「泛稱品項成本率」卡調整）。在右邊填入單位成本即可改用真成本，率自動失效"
              style={{
                fontFamily: mono,
                fontWeight: 700,
                fontSize: 11,
                color: "var(--wn)",
                whiteSpace: "nowrap",
              }}
            >
              估 {ratio}%
            </span>
          )}
          {hasRecipe ? (
            <span
              role="button"
              tabIndex={0}
              title={usedC === null ? "配方計算值——點擊編輯配方" : "這個月已鎖定，毛利用這個成本算；點擊編輯配方"}
              onClick={() => onEdit(p.key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onEdit(p.key);
                }
              }}
              style={{
                fontFamily: mono,
                fontWeight: 700,
                fontSize: 13,
                color: "var(--t1)",
                cursor: "pointer",
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                minHeight: 24,
              }}
            >
              {fmt$d(usedC === null ? eff : usedC)}
            </span>
          ) : (
            <CostInput
              costKey={p.key}
              label={`${p.name} ${p.option || ""} 單位成本`}
              value={cost}
              miss={miss}
              onCommit={onCost}
            />
          )}
        </div>
        {/* 已鎖月份的毛利是用鎖定時的成本算的，跟現在的成本不同就兩個都寫，乘起來才對得上。
            配方：大字是本期用的；手填：大字是可以改的那一格，所以本期用的寫在下面 */}
        {usedC !== null && (
          <div style={{ fontSize: 10, color: "var(--t3)", whiteSpace: "nowrap" }}>
            {hasRecipe ? `現在 ${fmt$d(eff)}` : `本期用 ${fmt$d(usedC)}`}
          </div>
        )}
        {/* 有配方可以照抄的：先看得到金額，點了打開配方再決定要不要套用 */}
        {miss && suggest ? (
          <Btn
            onClick={() => onEdit(p.key)}
            title={suggest.why}
            style={{
              marginTop: 4,
              padding: "4px 8px",
              fontSize: 10,
              color: suggest.sure ? "var(--accent-text)" : "var(--wn)",
            }}
          >
            {suggest.sure ? "建議" : "請確認"} {fmt$d(suggest.cost)}
          </Btn>
        ) : null}
      </td>
      <td style={{ ...td2, textAlign: "center" }}>
        <div style={{ display: "flex", gap: 2, justifyContent: "center" }}>
          <Btn
            v="ghost"
            aria-label={`編輯 ${p.name} 的配方`}
            title="配方（組件×用量）"
            onClick={() => onEdit(p.key)}
            className="rcp"
            style={{ ...iconBtn, color: hasRecipe ? "var(--accent-text)" : "var(--t3)" }}
          >
            <Layers size={12} />
            <span className="m-hide">配方</span>
          </Btn>
          <Btn
            v="ghost"
            /* 刪除在手機收起來（同「重置本期」：破壞性操作用電腦做） */
            className="m-hide"
            aria-label={`刪除 ${p.name} 的成本設定`}
            title={canDelete ? "刪除手填成本與配方" : "這一項還沒有成本設定，沒有東西可刪"}
            disabled={!canDelete}
            onClick={() => onDelete(p)}
            style={
              canDelete
                ? { ...iconBtn, opacity: p.soldQty > 0 ? 0.55 : 1 }
                : { ...iconBtn, opacity: 0.35, cursor: "default" }
            }
          >
            <Trash2 size={12} color="var(--t3)" />
          </Btn>
        </div>
      </td>
    </tr>
  );
});
/* 編輯器最上面那塊建議：寫明照抄哪一條、用了什麼、成本與套用後的毛利率 */
const SuggestBox = ({ suggest, components, onApply }) => (
  <div
    style={{
      border: "1px solid var(--s3)",
      borderRadius: 10,
      background: "var(--s1)",
      padding: "8px 12px",
      marginBottom: 8,
      fontSize: 12,
      lineHeight: 1.6,
      color: "var(--t2)",
      whiteSpace: "normal",
    }}
  >
    {suggest ? (
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
        <div style={{ flex: "1 1 260px", minWidth: 0 }}>
          <div style={{ color: "var(--t1)", fontWeight: 700 }}>
            <span style={{ color: suggest.sure ? "var(--accent-text)" : "var(--wn)" }}>
              {suggest.sure ? "建議" : "請確認"}：
            </span>
            {suggest.why}
          </div>
          <div>{recipeText(suggest.lines, components)}</div>
          <div>
            單位成本{" "}
            <b style={{ fontFamily: mono, color: "var(--t1)" }}>{fmt$d(suggest.cost)}</b>
            {suggest.gm !== null && (
              <span style={{ color: suggest.odd ? "var(--wn)" : undefined }}>
                {`，套用後毛利率 ${fmtP(suggest.gm)}`}
                {suggest.odd ? "，跟平常差很多，先核對份量" : ""}
              </span>
            )}
          </div>
        </div>
        <Btn v="primary" onClick={onApply}>
          套用
        </Btn>
      </div>
    ) : (
      "找不到可以照抄的配方，請從下面選組件。"
    )}
  </div>
);
const CostTable = React.memo(function CostTable({
  rows,
  viewKey,
  noData,
  query,
  onClear,
  sort,
  onSort,
  missSet,
  locked,
  costs,
  costsEff,
  recipes,
  components,
  compGroups,
  ratios,
  suggest,
  editKey,
  onEdit,
  onCost,
  onLine,
  onAddLine,
  onRemoveRecipe,
  onDelete,
  onApply,
}) {
  const box = useRef(null);
  const narrow = useIsNarrow();
  const first = narrow ? 20 : COST_ROWS;
  const [limit, setLimit] = useState(first);
  /* 換期間、搜尋、篩選、排序＝重新從第一列看起；改成本、改配方不算，位置不能跳掉 */
  const [shownView, setShownView] = useState(viewKey);
  if (shownView !== viewKey) {
    setShownView(viewKey);
    setLimit(first);
  }
  useEffect(() => {
    if (box.current) box.current.scrollTop = 0;
  }, [viewKey]);
  /* 正在編輯配方的那一列一定要畫出來（「下一個未填」可能在很下面） */
  const editIdx = editKey ? rows.findIndex((p) => p.key === editKey) : -1;
  if (editIdx >= limit) setLimit(editIdx + 20);
  const nextMiss =
    editIdx < 0 || locked
      ? null
      : [...rows.slice(editIdx + 1), ...rows.slice(0, editIdx)].find((p) =>
          missSet.has(p.key)
        );
  return (
    <div
      ref={box}
      onScroll={(e) => {
        const b = e.currentTarget;
        if (limit < rows.length && b.scrollHeight - b.scrollTop - b.clientHeight < 900)
          setLimit((n) => n + COST_ROWS * 2);
      }}
      style={{
        overflowX: "auto",
        overflowY: "auto",
        maxHeight: 480,
        border: "1px solid var(--s3)",
        borderRadius: 12,
      }}
    >
      {/* 手機隱藏銷量／毛利貢獻／毛利率，留商品名稱·規格·單位成本（補成本才是手機會做的事） */}
      <table
        className="tb-cost"
        style={{ width: "100%", borderCollapse: "collapse", minWidth: 760 }}
      >
        <thead>
          <tr>
            <SortTh sortKey="name" currentSort={sort} onSort={onSort}>
              商品名稱
            </SortTh>
            <th scope="col" style={{ ...th, textAlign: "left" }}>
              規格
            </th>
            <SortTh sortKey="soldQty" currentSort={sort} onSort={onSort} align="right">
              銷量
            </SortTh>
            <SortTh sortKey="profit" currentSort={sort} onSort={onSort} align="right">
              {/* 三平台一律＝營收−商品成本（未扣通路費／營業費／稅）；以前叫「淨利貢獻」
                  但官網門市其實是毛利、蝦皮又多扣了營業費與稅（F26） */}
              <span title="營收−商品成本（未扣通路費、營業費、稅）">毛利貢獻</span>
            </SortTh>
            <SortTh sortKey="margin" currentSort={sort} onSort={onSort} align="right">
              毛利率
            </SortTh>
            <SortTh sortKey="cost" currentSort={sort} onSort={onSort} align="right">
              單位成本
            </SortTh>
            <th
              scope="col"
              aria-label="配方與刪除"
              style={{ ...th, textAlign: "center", width: 52 }}
            ></th>
          </tr>
        </thead>
        <tbody>
          {!rows.length && (
            <tr>
              <td
                colSpan={7}
                style={{ ...td2, textAlign: "center", color: "var(--t3)", padding: 40 }}
              >
                {/* 被搜尋／篩選濾光，跟真的沒資料分開講 */}
                {noData ? (
                  "還沒有商品，匯入報表後會出現在這裡"
                ) : (
                  <>
                    <div style={{ marginBottom: 10 }}>
                      {query ? `沒有符合「${query}」的商品` : "目前的篩選沒有商品"}
                    </div>
                    <Btn onClick={onClear}>清除搜尋與篩選</Btn>
                  </>
                )}
              </td>
            </tr>
          )}
          {rows.slice(0, limit).map((p) => {
            const lines = recipes[p.key];
            const hasRecipe = Array.isArray(lines) && lines.length > 0;
            const sug = suggest?.get(p.key);
            return (
              <React.Fragment key={p.key}>
                <CostRow
                  p={p}
                  miss={missSet.has(p.key)}
                  cost={costs[p.key]}
                  eff={costsEff[p.key]}
                  ratio={Number(ratios?.[p.key]) || 0}
                  hasRecipe={hasRecipe}
                  suggest={sug}
                  onEdit={onEdit}
                  onCost={onCost}
                  onDelete={onDelete}
                />
                {editKey === p.key && (
                  <tr id="recipe-editor-row">
                    <td
                      colSpan={7}
                      style={{ ...td2, background: "var(--s2)", padding: "14px 18px" }}
                    >
                      <div
                        style={{
                          fontSize: 12,
                          fontWeight: 700,
                          color: "var(--t1)",
                          marginBottom: 8,
                        }}
                      >
                        配方：{stripShop(p.name)}
                        {p.option && p.option !== "標準規格" ? `（${p.option}）` : ""}
                        <span
                          style={{
                            color: "var(--t3)",
                            fontWeight: 500,
                            marginLeft: 8,
                            fontSize: 11,
                          }}
                        >
                          單位成本＝各組件單價×用量加總
                        </span>
                      </div>
                      {!hasRecipe && sug !== undefined && (
                        <SuggestBox
                          suggest={sug}
                          components={components}
                          onApply={() => onApply([p])}
                        />
                      )}
                      {(lines || []).map((l, li) => {
                        const comp = components[l.compId];
                        return (
                          <div
                            key={li}
                            /* rcp-line／rcp-name：手機上一條組件拆兩行（名稱一行、用量與小計一行）。
                               不換行的話這一行最少要 364px，會把整張成本表撐寬、要左右滑 */
                            className="rcp-line"
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              padding: "3px 0",
                              fontSize: 12,
                            }}
                          >
                            <span
                              className="rcp-name"
                              style={{
                                minWidth: 150,
                                color: comp ? "var(--t1)" : "var(--dn)",
                                fontWeight: 600,
                              }}
                            >
                              {comp ? comp.name : "（組件已刪除，成本以 0 計）"}
                            </span>
                            <span style={{ color: "var(--t4)", fontSize: 11 }}>×</span>
                            <FpInput
                              field={li}
                              label="用量"
                              value={l.qty}
                              onCommit={(idx, v) =>
                                onLine(p.key, idx, { qty: Number(v) || 0 })
                              }
                            />
                            <span
                              style={{
                                fontFamily: mono,
                                color: "var(--t2)",
                                fontSize: 11,
                                minWidth: 88,
                                textAlign: "right",
                              }}
                            >
                              ={" "}
                              {fmt$d((Number(comp?.price) || 0) * (Number(l.qty) || 0))}
                            </span>
                            <Btn
                              v="ghost"
                              aria-label="移除此組件"
                              onClick={() => onLine(p.key, li, null)}
                              style={iconBtn}
                            >
                              <X size={12} color="var(--t3)" />
                            </Btn>
                          </div>
                        );
                      })}
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          marginTop: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <CompPicker
                          compGroups={compGroups}
                          onPick={(id) => onAddLine(p.key, id)}
                        />
                        <span
                          style={{
                            fontFamily: mono,
                            fontWeight: 800,
                            fontSize: 13,
                            color: "var(--accent-text)",
                            marginLeft: "auto",
                          }}
                        >
                          合計 {fmt$d(recipeCost(lines, components))}
                        </span>
                        {hasRecipe && (
                          <Btn
                            v="danger"
                            onClick={() => onRemoveRecipe(p)}
                            style={{ fontSize: 10 }}
                          >
                            移除配方
                          </Btn>
                        )}
                        {nextMiss && (
                          <Btn
                            v="primary"
                            onClick={() => onEdit(nextMiss.key)}
                            style={{ fontSize: 10 }}
                          >
                            下一個未填
                          </Btn>
                        )}
                        <Btn onClick={() => onEdit(p.key)} style={{ fontSize: 10 }}>
                          完成
                        </Btn>
                      </div>
                      {Object.keys(components).length === 0 && (
                        <div style={{ fontSize: 11, color: "var(--wn)", marginTop: 6 }}>
                          原料庫還沒有組件——先在上方「原料庫」新增（例：高山茶
                          150g、茶包袋、禮盒A、提袋）
                        </div>
                      )}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
          {limit < rows.length && (
            <tr>
              <td
                colSpan={7}
                style={{ ...td2, textAlign: "center", color: "var(--t3)", fontSize: 11 }}
              >
                {narrow ? (
                  <Btn onClick={() => setLimit((n) => n + 30)}>
                    再看 30 項（還有 {rows.length - limit} 項）
                  </Btn>
                ) : (
                  `先列出前 ${limit} 項，往下捲會接著出現`
                )}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
});

/* ─── 門市 POS Dashboard ────────────────────────────────────── */
/* 視覺語彙與官網／蝦皮同一套：Hero（狀態列＋大字淨利＋淨利率＋Waterfall）→ KPI 卡 → 表格 */
const posCard = {
  background: "var(--s1)",
  border: "1px solid var(--s3)",
  borderRadius: 16,
  padding: 24,
};
/* 小字說明用「｜」分段：放不下時整段換行，不把「取消」和金額拆成兩行 */
const segs = (...list) =>
  list.filter(Boolean).map((x, i, l) => (
    <React.Fragment key={i}>
      <span style={{ whiteSpace: "nowrap" }}>
        {x}
        {i < l.length - 1 ? " ｜" : ""}
      </span>{" "}
    </React.Fragment>
  ));
/* 與官網 KPI 卡同規格：Lbl ＋ 30px mono 數字 ＋ 11px 說明 */
const PosKpi = ({ label, value, sub, color, className }) => (
  <div
    className={className}
    style={{
      background: "var(--s1)",
      border: "1px solid var(--s3)",
      borderRadius: 14,
      padding: "22px 24px",
    }}
  >
    <Lbl>{label}</Lbl>
    <div
      className="kpi-num"
      style={{
        fontSize: 30,
        fontWeight: 700,
        fontFamily: mono,
        letterSpacing: "-0.03em",
        color: color || "var(--t1)",
        marginTop: 6,
      }}
    >
      {value}
    </div>
    {sub && (
      <div style={{ fontSize: 11, color: "var(--t3)", marginTop: 8 }}>{sub}</div>
    )}
  </div>
);
/* 門市統一淨利目標（六通路一個數字，2026-08-25 老闆拍板 12%）：
   側欄可調（slFp.posTargetNet），此常數只是無存值時的後備 */
const POS_TARGET_DEFAULT = 0.12;
/* 目標值解析：只有空值／非數字才退預設；填 0 就是 0（以前 `|| 預設` 把 0 吃掉，
   側欄顯示 0、Hero 卻用 15，2026-11-03 稽核） */
const pctOr = (v, d) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
};
const posTargetOf = (fp) => pctOr(fp?.posTargetNet, 12) / 100;
/* 門市三個指標的色彩門檻——Hero／KPI／通路拆解／總覽六通路表一律呼叫這三支，
   不各自寫死數字（2026-08-18 審查：三處門檻不一致導致同頁自相矛盾） */
/* 比率先四捨五入到畫面精度（百分比兩位小數）再跟目標比：畫面寫 12.00% 就該算達標，
   不要因為 11.996% 亮黃燈（2026-09-23 複審 B3，全站同一個判準） */
const roundRate = (x) => Math.round((Number(x) || 0) * 10000) / 10000;
/* 全站數字的顏色（老闆 2026-12-24）：賺、達標＝綠，沒達標或變差＝橘，賠錢＝紅，其他一律黑灰。
   例外：總覽的綜合淨利率跌破 10% 紅線仍是紅（老闆 08-25 定的） */
const posNetColor = (nm, target = POS_TARGET_DEFAULT) => {
  const r = roundRate(nm);
  return r >= target ? "var(--up)" : r > 0 ? "var(--wn)" : "var(--dn)";
};
const posGmColor = (gm) => {
  const r = roundRate(gm);
  return r >= 0.45 ? "var(--up)" : r > 0 ? "var(--wn)" : "var(--dn)";
};
const posCovColor = (cov) => {
  return roundRate(cov) >= 0.9 ? "var(--up)" : "var(--wn)";
};
/* 官網真正沒成交的取消。刷卡沒過的單會自動取消、客人馬上再下一次，同一筆就算好幾次
   （2026-11-18 有一位刷 14 次沒過、第 15 次成立，整個月的取消率被灌成 35.70%，實際 2.84%）。
   同一天同金額只算一筆；當天或隔天有同金額的單成立＝重下成功，不算。again＝重下的筆數 */
const slRealCancel = (orders, inP) => {
  const cx = {};
  const ok = new Set();
  let all = 0;
  (orders || []).forEach((o) => {
    const rev = Number(o.revenue) || 0;
    const back = Number(o.refunded) || 0;
    const st = String(o.status || "");
    const k = `${String(o.date || "").slice(0, 10)}|${rev}`;
    const off = st.includes("取消") || st.includes("刪除") || (back > 0 && rev - back <= 0);
    if (!off) ok.add(k);
    if (!inP(o.date)) return;
    all += rev;
    if (off) cx[k] = (cx[k] || 0) + 1;
  });
  let n = 0;
  let amt = 0;
  let again = 0;
  let dup = 0;
  Object.keys(cx).forEach((k) => {
    const [d, v] = k.split("|");
    const t = Date.parse(`${d}T00:00:00Z`);
    const next = t ? new Date(t + 864e5).toISOString().slice(0, 10) : "";
    const one = ok.has(k) || ok.has(`${next}|${v}`) ? 0 : 1;
    n += one;
    amt += one * Number(v);
    again += cx[k] - one;
    dup += (cx[k] - one) * Number(v);
  });
  return { n, amt, again, all, r: all - dup > 0 ? amt / (all - dup) : 0 };
};
/* 扣掉重下的之後，比上月多 5 個百分點、而且至少 5 筆才提醒
   （2026 年 1–11 月整月回測 0 次；單月最多升 4.68） */
const slCancelUp = (now, prev) =>
  !!now && !!prev && now.n >= 5 && roundRate(now.r) - roundRate(prev.r) >= 0.05;
/* 營業費率分級（總覽大磚與三平台卡共用）：0 在目標內／1 FY2026 可接受帶／
   2 活動月加碼帶／3 需檢討。先四捨五入到顯示精度（百分比兩位）再比，
   否則 35.00% 會因浮點誤差 0.35000000000000003 被判成超標 */
const opexBandOf = (r) => {
  const v = Math.round((Number(r) || 0) * 10000) / 10000;
  return v <= 0.3 ? 0 : v <= 0.33 ? 1 : v <= 0.35 ? 2 : 3;
};
/* CSV 匯出共用工具（門市頁與官網／蝦皮共用同一份，避免兩份複製貼上各自漂移）。
   公式注入防護：OWASP 觸發字元 = + - @ 與 tab/CR 開頭一律前綴單引號，
   但純數字與百分比（含負的 -3.21%）是我們自己算出來的值，不能被加引號變成髒值。
   換行判斷含 \r：備註裡的單獨 CR 沒加引號會把一列拆成兩列 */
const csvEscape = (v0) => {
  const v = String(v0 ?? "");
  const safe = /^-?\d+(\.\d+)?%?$/.test(v);
  const body = !safe && /^[=@+\-\t\r]/.test(v) ? "'" + v : v;
  return /[",\r\n]/.test(body) ? `"${body.replace(/"/g, '""')}"` : body;
};
const downloadBlob = (blob, filename) => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
};
const downloadCsv = (rows, filename) => {
  const csv = "﻿" + rows.map((r) => r.map(csvEscape).join(",")).join("\r\n");
  downloadBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), filename);
};
/* 門市通路彙總：門市頁與總覽各自 reduce 一份會分岔（要加欄位容易只加一邊），
   統一走這支；呼叫端自己挑要用的欄位 */
const POS_CH_SUM_KEYS = [
  "rev",
  "cost",
  "gp",
  "net",
  "op",
  "tax",
  "orders",
  "noCostRev",
  "noCostCount",
  "estRev",
  "estCost",
  "estCount",
  "invoiceRev",
  "coveredRev",
  "coveredGp",
  "coveredNet",
  "coveredOp",
  "coveredTax",
  "payFee",
  "coveredPayFee",
  "lossCount",
];
const sumPosChannels = (list) =>
  (list || []).reduce((a, c) => {
    POS_CH_SUM_KEYS.forEach((k) => {
      a[k] = (a[k] || 0) + (Number(c?.[k]) || 0);
    });
    return a;
  }, Object.fromEntries(POS_CH_SUM_KEYS.map((k) => [k, 0])));
/* 交接檔陷阱③：單價≤1 且數量>100 ＝ 疑似開單時單價／數量顛倒（總價打進數量欄） */
const posSwapSuspect = (items) =>
  (items || []).some((it) => (Number(it.price) || 0) <= 1 && (Number(it.qty) || 0) > 100);

/* ─── 三頁訂單表共用（2026-12-23 全掃）───────────────────────── */
/* 一張單買了什麼的整串文字：滑鼠停著的提示與匯出 CSV 同一份，用原品名 */
const orderItemsText = (items) =>
  (items || [])
    .map((i) => `${i.name}${i.option ? `（${i.option}）` : ""}×${i.qty}`)
    .join("；");
/* 「商品」欄：第一行品名、第二行規格與數量，三頁同一個寫法。
   「等 N 項」的項是幾種：以前寫「等 4 件」，那張單其實是 999 件 */
const OrderItemsCell = ({ items }) => {
  const list = items || [];
  const f = list[0];
  if (!f)
    return (
      <div style={{ fontSize: 11, fontWeight: 600, color: "var(--wn)" }}>（無明細）</div>
    );
  return (
    <>
      <div
        style={{
          fontSize: 11,
          fontWeight: 600,
          color: "var(--t2)",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          maxWidth: 190,
        }}
      >
        {stripShop(f.name)}
      </div>
      {/* 規格可以折行，數量自己不拆開：品名被截短時，這行還是看得到買幾包 */}
      <div style={{ fontSize: 10, color: "var(--t3)", marginTop: 2, maxWidth: 190 }}>
        {f.option ? `${f.option} ` : ""}
        <span style={{ whiteSpace: "nowrap" }}>
          ×{f.qty}
          {list.length > 1 ? ` 等 ${list.length} 項` : ""}
        </span>
      </div>
    </>
  );
};
/* 門市整單折扣：商品合計減實收，退掉的錢不算折扣（明細與匯出共用） */
const posDiscountOf = (o) => {
  const lineSum = (o.items || []).reduce(
    (s, it) => s + (Number(it.price) || 0) * (it.qty || 1),
    0
  );
  return lineSum > 0
    ? Math.max(0, lineSum - o.revenue - (Number(o.refundAmt) || 0))
    : 0;
};
/* 折扣額、贈品成本、運費淨額：匯出的三欄和「只看虧損」的小字共用。只整理已經算好的數字，不改算法 */
const orderExtras = (kind, o, costsMap, ratios) => {
  const items = o.items || [];
  const priceOf = (i) => numOrZero(kind === "shopee" ? i.activityPrice : i.price);
  const unitOf = (i) =>
    Object.prototype.hasOwnProperty.call(i, "snapshotCost") && i.snapshotCost !== null
      ? Number(i.snapshotCost) || 0
      : kind === "pos"
      ? posItemUnit(i, costsMap, ratios)
      : Number(costsMap?.[i.key]) || 0;
  const qtyOf = (i) => (o.soldQtyOf ? o.soldQtyOf(i) : i.qty || 1);
  /* 整張都沒有單價的單（補寄、換貨）不算贈品，那是整單 0 元 */
  const gift = items.some((i) => priceOf(i) > 0)
    ? items.reduce(
        (s, i) =>
          i.isGift === true || !(priceOf(i) > 0) ? s + unitOf(i) * qtyOf(i) : s,
        0
      )
    : 0;
  const shipIn = kind === "shopline" ? numOrZero(o.shippingIncome) : 0;
  return {
    disc:
      kind === "pos"
        ? posDiscountOf(o)
        : numOrZero(kind === "shopee" ? o.sellerVoucher : o.voucherAmount),
    gift,
    ship: kind === "shopline" ? numOrZero(o.sCost) - shipIn : 0,
    shipIn,
  };
};
/* 虧損單為什麼虧：把金額最大的兩項寫出來，不下「主因」的判斷——
   11 月官網 32 張有 18 張是兩項以上各自都救得回，只標一個會查錯方向。
   佔該單營收 3% 以上才列；手續費率平常約兩成，25% 以上才列（百元小單會到 75%）。
   都不突出就寫毛利率和打平點，打平點＝手續費＋運費淨額＋營業費＋稅。
   客人付的運費會進營收、但沒有商品成本，先拿掉再算毛利率，海外單才不會印出 91% */
const lossFacts = ({ rev, cost, fee, opx, tax, disc, gift, ship, shipIn }) => {
  const n = (v) => Math.round(v).toLocaleString("en-US");
  if (!(rev > 0)) return cost > 0 ? ["整單 0 元", `・成本 ${n(cost)}`] : ["整單 0 元"];
  const big = [
    [disc, `折扣 ${n(disc)}`],
    [gift, `贈品 ${n(gift)}`],
    [ship, `運費 ${n(ship)}`],
    [fee / rev >= 0.25 ? fee : 0, `手續費 ${Math.round((fee / rev) * 100)}%`],
  ]
    .filter(([v]) => v >= rev * 0.03)
    .sort((a, b) => b[0] - a[0])
    .slice(0, 2)
    .map(([, t], i) => (i ? `・${t}` : t));
  if (big.length) return big;
  const base = rev - shipIn;
  const inc = shipIn >= 1 ? `含運費收入 ${n(shipIn)}` : "";
  if (!(base > 0)) return [inc];
  const gm = ((base - cost) / base) * 100;
  const need = ((fee + ship + opx + tax) / base) * 100;
  /* 差不到 1 個百分點時多寫一位小數，免得兩個數字看起來一樣 */
  const d = Math.round(gm) === Math.round(need) ? 1 : 0;
  if (gm.toFixed(d) === need.toFixed(d))
    return [`毛利率 ${gm.toFixed(d)}%，`, "差一點就打平", ...(inc ? [`・${inc}`] : [])];
  return [
    `毛利率 ${gm.toFixed(d)}%，`,
    `要 ${need.toFixed(d)}% 才打平`,
    ...(inc ? [`・${inc}`] : []),
  ];
};
/* 淨利下面那行小字；手機欄位窄，不放，點開看明細 */
const LossFacts = ({ facts }) => (
  <div
    className="m-hide"
    style={{
      fontSize: 10,
      fontWeight: 500,
      fontFamily: "inherit",
      color: "var(--t3)",
      marginTop: 2,
    }}
  >
    {facts.map((t) => (
      <span key={t} style={{ display: "inline-block", whiteSpace: "nowrap" }}>
        {t}
      </span>
    ))}
  </div>
);
/* 訂單表是自己會捲的框：點最下面那一列，明細會開在框外、像沒反應。
   展開後在框裡捲到看得見（扣掉黏住的表頭）；手機的框不會捲，不動 */
const revealOpenRow = (box) => {
  const row = box?.querySelector('tr[aria-expanded="true"]');
  const detail = row?.nextElementSibling;
  if (!detail || box.scrollHeight <= box.clientHeight + 1) return;
  const boxTop = box.getBoundingClientRect().top;
  const headH = box.querySelector("thead")?.offsetHeight || 0;
  const above = row.getBoundingClientRect().top - boxTop - headH;
  const below = detail.getBoundingClientRect().bottom - boxTop - box.clientHeight;
  if (above < 0) box.scrollTop += above;
  else if (below > 0) box.scrollTop += Math.min(below, above);
};
/* 訂單表沒有東西可列時：分清楚「還沒匯入」和「被搜尋或篩選擋住」，後者給一顆清除鈕 */
const NoOrders = ({ hasOrders, single, query, lossOnly, onClear }) => {
  if (!hasOrders)
    return single
      ? "這個月還沒有訂單，匯入報表後會出現在這裡"
      : "這段期間沒有訂單，匯入報表後會出現在這裡";
  const q = safeText(query);
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
      <span>
        {q
          ? `沒有符合「${q}」的${lossOnly ? "虧損" : ""}訂單`
          : "這段期間沒有虧損的訂單"}
      </span>
      <Btn onClick={onClear}>清除搜尋與篩選</Btn>
    </div>
  );
};
function POSDashboard({
  data,
  included,
  onSetIncluded,
  accentColor,
  accentDim,
  accentBdr,
  opExpense,
  taxRate,
  posTarget,
  isLocked,
  snapParams,
  onToggleSnap,
  canLock,
  missN,
  onJumpMiss,
  costsEff,
  recipes,
  components,
  ratios,
  monthly,
  sY,
  sM,
  periodLabel,
  onToggleInvoice,
  onExported,
  focusReq,
  onFocusDone,
}) {
  const s = data.summary;
  /* 先四捨五入到畫面精度再比，免得 11.996% 寫成「12.00%、距目標差 0.00%」還亮紅（F44） */
  const gapVal = Math.round(s.netMargin * 10000) / 10000 - posTarget;
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [openId, setOpenId] = useState(null);
  const [lossOnly, setLossOnly] = useState(false);
  const [sort, setSort] = useState({ key: "date", dir: "desc" });
  const [page, setPage] = useState(0);
  /* 每頁 30 筆，跟官網、蝦皮一樣 */
  const [pageSize, setPageSize] = useState(30);
  useEffect(() => {
    setPage(0);
    setOpenId(null);
  }, [dq, lossOnly, sort, sY, sM]);
  /* 只看虧損：勾起來先看虧最多的，取消就回到日期新到舊 */
  const setLoss = (on) => {
    setLossOnly(on);
    setSort(on ? { key: "net", dir: "asc" } : { key: "date", dir: "desc" });
  };
  /* 先換掉搜尋字，不然只會列出一部分（官網、蝦皮同一套） */
  const showLossOrders = (q0 = "") => {
    setQ(q0);
    openFold("ord");
    setLoss(true);
    scrollToSec("sec-orders");
  };
  const clearOrdFilter = () => {
    setQ("");
    if (lossOnly) setLoss(false);
  };
  /* 從總覽跳過來：看虧損單，或看通路拆解（現場零售那列亮框 2 秒） */
  useEffect(() => {
    if (!focusReq) return;
    if (focusReq.view === "loss") {
      showLossOrders(focusReq.q || "");
    } else {
      scrollToSec("sec-channels");
      setTimeout(() => {
        const row = document.getElementById("pos-ch-retail");
        if (!row) return;
        row.style.outline = "2px solid var(--pos-accent)";
        row.style.outlineOffset = "-2px";
        setTimeout(() => {
          row.style.outline = "";
        }, 2000);
      }, 700);
    }
    onFocusDone?.();
    // eslint-disable-next-line
  }, [focusReq]);
  /* 訂單表的捲動框：換頁、換排序、搜尋後回到第一筆；點開的明細捲進看得到的地方 */
  const ordBox = useRef(null);
  useEffect(() => {
    if (ordBox.current) ordBox.current.scrollTop = 0;
  }, [page, pageSize, dq, lossOnly, sort, sY, sM]);
  useEffect(() => {
    if (openId) revealOpenRow(ordBox.current);
  }, [openId]);
  const allKeys = data.channels.map((c) => c.key);
  const excludedKeys = allKeys.filter((k) => !included.includes(k));
  /* 「六通路」與「全部計入」要看全部六個通路，不是只看本期有單的通路：
     以前月初只有零售＋經銷時按「全部計入」，只把這兩個存進去，
     其他通路之後整個月都被靜默排除，標籤卻寫六通路（2026-09-23 盤查 F24） */
  const allSix = POS_CHANNELS.every((c) => included.includes(c.key));
  const onlyRetail = included.length === 1 && included[0] === "retail";
  /* 六個通路全勾時不再把六個名字串成一長串（老闆 2026-09-17 嫌字太多），只勾部分才列名 */
  const scopeLabel = allSix
    ? "六通路"
    : POS_CHANNELS.filter((c) => included.includes(c.key))
        .map((c) => c.label)
        .join("＋");
  const netColor = posNetColor(s.netMargin, posTarget);
  const covColor = posCovColor(s.costCoverage);
  const cth = {
    padding: "9px 10px",
    fontSize: 10,
    fontWeight: 700,
    color: "var(--t3)",
    textAlign: "right",
    borderBottom: "1px solid var(--s3)",
    whiteSpace: "nowrap",
  };
  const ctd = {
    padding: "9px 10px",
    fontSize: 12,
    fontFamily: mono,
    textAlign: "right",
    borderBottom: "1px solid var(--s3)",
    color: "var(--t2)",
    whiteSpace: "nowrap",
  };
  const ctdL = { ...ctd, textAlign: "left", fontFamily: "inherit" };
  /* 通路合計（只算勾選中的通路，與 KPI 同口徑） */
  const chTotal = sumPosChannels(data.channels.filter((c) => !c.excluded));
  /* 手機：通路拆解只留營收與淨利率，點那一列看其餘欄位 */
  /* 通路拆解表：這個寬度以下會收欄，點列才有得看（斷點跟 CSS 的 .tb-ch 收欄一致） */
  const tapCh = useIsNarrow("(max-width:1100.98px)");
  const [openCh, setOpenCh] = useState(null);
  /* 經銷·老客價底下拆兩行看來源（老闆 2026-10-26 零售付款的公版單改歸這裡）：只看不勾選、不進合計。
     本期有搬過來的公版單才拆（全是搬過來的時另一行 0 筆）；沒有就不多兩行 */
  const dealerSplitRows =
    data.dealerSplit && data.dealerSplit.moved.orders > 0
      ? [data.dealerSplit.direct, data.dealerSplit.moved]
      : [];
  /* 訂單表：跟著上方「通路分組」的勾選走（老闆 2026-09-03：勾哪個通路就只看那個
     通路的訂單）。以前是全通路都列、未計入的灰掉，但那樣表頭的虧損／缺成本筆數
     會跟 Hero 對不起來，逐筆看某個通路也要自己用眼睛挑 */
  const visibleOrders = data.orderList.filter((o) =>
    included.includes(o.channel)
  );
  /* 搜尋／只看虧損／排序／分頁（與官網蝦皮同一套操作） */
  const filtered = visibleOrders
    .filter((o) => !lossOnly || (!o.missCost && o.net < 0))
    /* 三頁同一套比對：打幾個詞就每個詞都要有，單號前後帶空白也找得到 */
    .filter((o) =>
      matchWords(
        dq,
        o.orderId,
        o.remark,
        o.channelLabel,
        o.payMethod,
        ...(o.items || []).map((i) => `${i.name} ${i.option || ""}`)
      )
    )
    .sort((a, b) => {
      const m = sort.dir === "desc" ? -1 : 1;
      const k = sort.key;
      if (k === "date")
        return (
          m *
          (String(a.date).localeCompare(String(b.date)) ||
            String(a.orderId).localeCompare(String(b.orderId)))
        );
      /* 缺成本的單沒有毛利／淨利，排序時一律沉底——升冪降冪都要（以前乘上方向係數，
         升冪時 -Infinity 反而浮到最上面）（F37） */
      if (k !== "revenue" && !!a.missCost !== !!b.missCost) return a.missCost ? 1 : -1;
      const va = k === "revenue" ? a.revenue : a.missCost ? -Infinity : a[k === "cost" ? "oCost" : k];
      const vb = k === "revenue" ? b.revenue : b.missCost ? -Infinity : b[k === "cost" ? "oCost" : k];
      return m * ((va || 0) - (vb || 0));
    });
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const curPage = Math.min(page, totalPages - 1);
  const paged = filtered.slice(curPage * pageSize, (curPage + 1) * pageSize);
  /* 表頭筆數與表身同口徑（都只算勾選中的通路），才不會兩個數字對不起來 */
  const lossAll = visibleOrders.filter((o) => !o.missCost && o.net < 0).length;
  const noCostAll = visibleOrders.filter((o) => o.missCost).length;
  const onSort = (k) =>
    setSort((p) => ({
      key: k,
      dir: p.key === k ? (p.dir === "desc" ? "asc" : "desc") : "desc",
    }));
  /* 匯出 CSV：彙總（全期間）＋明細（套用目前篩選），與官網同格式與公式注入防護 */
  const exportCsv = () => {
    const r0 = Math.round;
    const rows = [
      ["平台", "門市"],
      ["期間", periodLabel],
      ["計入通路", scopeLabel || "未勾選通路"],
      ["訂單數", s.valid],
      ["營收", r0(s.rev)],
      ["成本齊全訂單營收", r0(s.coveredRev)],
      ["商品成本（成本齊全單）", r0(s.coveredRev - s.coveredGp)],
      ["毛利（成本齊全單）", r0(s.coveredGp)],
      ["刷卡手續費（成本齊全單）", r0(s.coveredPayFee)],
      ["營業費（成本齊全單）", r0(s.coveredOp)],
      ["稅賦（成本齊全單・只課開票）", r0(s.coveredTax)],
      ["最終淨利（成本齊全單）", r0(s.coveredNet)],
      ["毛利率", (s.grossMargin * 100).toFixed(2) + "%"],
      ["淨利率", (s.netMargin * 100).toFixed(2) + "%"],
      ["成本覆蓋率", (s.costCoverage * 100).toFixed(2) + "%"],
      ["開票比例", (s.invoiceRate * 100).toFixed(2) + "%"],
      ["客單價", r0(s.aov)],
      [],
    ];
    const bits = [];
    if (lossOnly) bits.push("僅虧損單");
    if (dq) bits.push(`搜尋「${dq}」`);
    rows.push([
      "明細範圍",
      bits.length
        ? `${bits.join("、")}，共 ${filtered.length} 筆（上方彙總仍為全期間）`
        : `全期間共 ${filtered.length} 筆`,
    ]);
    rows.push([
      "日期",
      "單號",
      "通路",
      "付款方式",
      "備註",
      "狀態",
      "營收",
      "商品成本",
      "毛利",
      "刷卡手續費",
      "營業費",
      "稅賦",
      "最終淨利",
      "發票",
      "商品",
      "折扣額",
      "贈品成本",
    ]);
    filtered.forEach((o) => {
      const x = orderExtras("pos", o, costsEff, ratios);
      rows.push([
        o.date,
        o.orderId,
        o.channelLabel,
        o.payMethod,
        o.remark,
        o.status,
        r0(o.revenue),
        o.missCost ? "缺" : r0(o.oCost),
        o.missCost ? "" : r0(o.gp),
        r0(o.payFee || 0),
        r0(o.opx),
        r0(o.taxAmt),
        o.missCost ? "" : r0(o.net),
        o.hasInvoice ? "已開" : "",
        orderItemsText(o.items),
        r0(x.disc),
        r0(x.gift),
      ]);
    });
    downloadCsv(rows, `門市損益報表_${periodLabel}.csv`);
    onExported?.();
  };
  return (
    <>
      {/* 本期零筆：分辨「沒匯報表」與「真的沒生意」，避免一排 0 被誤讀 */}
      {s.valid === 0 && (
        <div
          className="f0"
          style={{
            background: "var(--wn-dim)",
            border: "1px solid var(--wn-bdr)",
            borderRadius: 12,
            padding: "10px 14px",
            fontSize: 12,
            color: "var(--t2)",
            lineHeight: 1.6,
          }}
        >
          <b style={{ color: "var(--wn)" }}>本期沒有門市訂單。</b>{" "}
          {data.channels.length && !data.channels.some((c) => !c.excluded)
            ? data.channels.some((c) => c.key === "retail")
              ? "本期有單的通路（含現場零售）都未勾選計入——到下方通路拆解勾選。"
              : "本期沒有現場零售單、其他通路又未勾選計入——到下方通路拆解勾選。"
            : s.rawTotal > 0
            ? "本期只有取消／測試單。"
            : "可能還沒匯入這個月份的兩份報表，或期間選錯了。"}
        </div>
      )}

      {/* ══ HERO：與官網／蝦皮同版型（狀態列 → 大字淨利＋淨利率 → Waterfall） ══ */}
      <div className="f1 hx" style={{ ...posCard, padding: "32px 36px" }}>
        <div
          className="hx-tags"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            alignItems: "center",
            marginBottom: 16,
          }}
        >
          <StTag
            m={s.netMargin}
            target={posTarget}
            none={!(s.coveredRev > 0)}
          />
          {/* 不 disable：三平台一致由 toggleSnap 用 toast 說明為什麼不能鎖，
              disabled 按鈕無法聚焦，鍵盤／手機使用者會看不到任何原因 */}
          {!isLocked && (
            <Btn onClick={onToggleSnap} title={canLock ? "" : "請先切到單一月份（各月營業費 % 不同）"}>
              <Lock size={11} /> 鎖定快照
            </Btn>
          )}
          {isLocked ? (
            <Tag v="default">
              <Lock size={10} /> {snapParams?.mixed ? "已鎖定（參數不只一組，見側欄）" : "已鎖定"}
            </Tag>
          ) : snapParams ? (
            <Tag v="default">
              部分訂單帶快照（見側欄）・現值 營業費 {opExpense}%・稅 {taxRate}%
            </Tag>
          ) : (
            <Tag v="default">
              即時 營業費 {opExpense}%・稅 {taxRate}%（只課開票單）
            </Tag>
          )}
          <Tag v="default">{scopeLabel ? `計入 ${scopeLabel}` : "未勾選通路"}</Tag>
          {/* 已鎖定的期間成本已凍結，不再提醒補成本（老闆 2026-09-03：
              鎖定後還叫人回頭處理以前的沒必要） */}
          {missN > 0 && !isLocked && (
            <Tag v="warn" style={{ cursor: "pointer" }} onClick={onJumpMiss}>
              <AlertCircle size={10} /> 未填成本 {missN} 項
            </Tag>
          )}
          {s.noCostCount > 0 && (
            <Tag v="warn">
              {s.noCostCount} 筆算不出成本 · {fmt$(s.noCostRev)} 未計毛利
            </Tag>
          )}
          {/* 點了直接到訂單表看虧損的那幾筆（以前要自己往下捲、再勾一次） */}
          {s.lossCount > 0 && (
            <Tag v="bad" style={{ cursor: "pointer" }} onClick={() => showLossOrders()}>
              虧損 {s.lossCount} 筆 →
            </Tag>
          )}
          {s.estCount > 0 && (
            <Tag v="warn">
              含估算成本 {s.estCount} 筆 · 估 {fmt$(s.estCost)} ·{" "}
              {fmtP(s.estShare)} 營收用成本率估
            </Tag>
          )}
        </div>
        <div
          className="hx-main"
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 24,
          }}
        >
          <div className="hx-l">
            <div
              className="hx-k"
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: "var(--t3)",
                marginBottom: 4,
                letterSpacing: "0.06em",
              }}
            >
              最終結算淨利
            </div>
            <div
              className="hero-num"
              style={{
                lineHeight: 1,
                fontWeight: 700,
                letterSpacing: "-0.04em",
                fontFamily: mono,
                color: s.coveredNet >= 0 ? "var(--t1)" : "var(--dn)",
              }}
            >
              {fmt$(s.coveredNet)}
            </div>
            <div className="m-rev">
              <span>本期營收</span>
              <b>{fmt$(s.rev)}</b>
            </div>
            <PeriodCompare monthly={monthly} sY={sY} sM={sM} />
          </div>
          {/* hero-side：桌機靠右（在 Hero 列右端），手機換行後改靠左才與上面的大字對齊 */}
          <div className="hero-side" style={{ textAlign: "right" }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--t3)" }}>
              淨利率
            </div>
            <div
              className="hero-pct"
              style={{
                fontWeight: 700,
                fontFamily: mono,
                lineHeight: 1,
                color: s.coveredRev > 0 ? netColor : "var(--t4)",
              }}
            >
              {s.coveredRev > 0 ? fmtP(s.netMargin) : "—"}
            </div>
            <div style={{ fontSize: 11, color: "var(--t3)", marginTop: 4 }}>
              門市目標 {fmtP(posTarget)}
              {s.coveredRev > 0 ? <PtGap d={gapVal * 100} /> : "差距 —"}
            </div>
          </div>
        </div>
        {/* Waterfall：毛利（成本齊全單）− 營業費 − 稅賦（只課開票單）= 淨利，逐項可驗算 */}
        <div
          className="hx-wf wf7"
          style={{
            marginTop: 28,
            borderTop: "1px solid var(--s3)",
            paddingTop: 20,
          }}
        >
          <div
            style={{
              fontSize: 11,
              fontWeight: 700,
              color: "var(--t3)",
              marginBottom: 14,
              letterSpacing: "0.06em",
            }}
          >
            損益分解
            <span style={{ fontWeight: 500, letterSpacing: 0, marginLeft: 8 }}>
              各項四捨五入，相加可能差 1 元
            </span>
            {s.noCostCount > 0 && (
              <span style={{ fontWeight: 500, color: "var(--t3)", marginLeft: 8 }}>
                （只含成本齊全的 {s.valid - s.noCostCount} 筆）
              </span>
            )}
          </div>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "flex-end",
              gap: 0,
            }}
          >
            {[
              { l: "營收", v: s.coveredRev, c: "var(--t1)" },
              { l: "商品成本", v: s.coveredGp - s.coveredRev, c: "var(--t2)" },
              { l: "毛利", v: s.coveredGp, c: "var(--t1)" },
              s.coveredPayFee > 0 && {
                l: "刷卡手續費",
                v: -s.coveredPayFee,
                c: "var(--t2)",
              },
              { l: "營業費", v: -s.coveredOp, c: "var(--t2)" },
              { l: "稅賦（開票單）", v: -s.coveredTax, c: "var(--t2)" },
              /* 虧損時用紅字 */
              {
                l: "淨利",
                v: s.coveredNet,
                c: s.coveredNet >= 0 ? "var(--up)" : "var(--dn)",
                bold: true,
              },
            ]
              .filter(Boolean)
              .map((item, i, arr) => (
              <React.Fragment key={i}>
                <div
                  className="wf-cell"
                  style={{
                    flex: "1 1 0",
                    minWidth: 90,
                    textAlign: "center",
                    padding: "0 8px",
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      color: "var(--t3)",
                      fontWeight: 600,
                      marginBottom: 4,
                    }}
                  >
                    {item.l}
                  </div>
                  <div
                    className="wf-num"
                    style={{
                      fontSize: 20,
                      fontWeight: item.bold ? 800 : 600,
                      fontFamily: mono,
                      color: item.c,
                      letterSpacing: "-0.02em",
                    }}
                  >
                    {fmt$(item.v)}
                  </div>
                </div>
                {i < arr.length - 1 && (
                  <div
                    className="wf-arr"
                    style={{
                      color: "var(--s4)",
                      fontSize: 18,
                      padding: "0 2px",
                      alignSelf: "center",
                    }}
                  >
                    ›
                  </div>
                )}
              </React.Fragment>
            ))}
          </div>
        </div>
      </div>

      {/* KPI 三卡：％為主、金額為輔（老闆 2026-08-18：主要看毛利率／淨利率）
          成本覆蓋率降為毛利率卡的副標（<100% 才顯示、變色提醒），開票比例併進淨利率卡副標 */}
      <div className="g3 f2">
        <PosKpi
          className="m-hide"
          label={`營收（${scopeLabel || "未勾選通路"}）`}
          value={fmt$(s.rev)}
          sub={segs(
            `${s.valid} 筆`,
            s.cancelledTotal > 0 && `取消 ${fmt$(s.cancelledTotal)}`
          )}
        />
        <PosKpi
          label="毛利率（無平台抽成）"
          value={s.coveredRev > 0 ? fmtP(s.grossMargin) : "—"}
          sub={
            <>
              毛利 {fmt$(s.coveredGp)}
              {/* 有算不出成本的單就不打勾（以前覆蓋率 ≥99.9% 就寫「✓ 成本全覆蓋」，
                  跟 Hero 的「1 筆算不出成本」同時出現）（F36） */}
              {s.rev > 0 && (s.noCostCount > 0 || s.costCoverage < 0.999) ? (
                <>
                  {" ｜ 成本覆蓋 "}
                  <b style={{ color: covColor }}>{fmtP(s.costCoverage)}</b>
                  {`（${s.noCostCount} 筆算不出成本）`}
                </>
              ) : s.rev > 0 ? (
                " ｜ ✓ 成本全覆蓋"
              ) : null}
            </>
          }
          color={s.coveredRev <= 0 ? "var(--t4)" : posGmColor(s.grossMargin)}
        />
        <PosKpi
          label="客單價"
          value={s.valid > 0 ? fmt$(s.aov) : "—"}
          sub={segs(
            `${s.valid} 筆`,
            s.coveredRev > 0 &&
              `單筆平均淨利 ${fmt$(s.coveredNet / Math.max(1, s.valid - s.noCostCount))}`,
            `開票 ${s.rev > 0 ? fmtP(s.invoiceRate) : "—"}`
          )}
        />
      </div>
      {/* 通路分組（id 是總覽「詳細分析」跳過來的落點） */}
      <div id="sec-channels" className="f0" style={posCard}>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 12,
            marginBottom: 14,
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 700, color: "var(--t1)" }}>
            通路拆解
          </div>
          <div
            style={{
              marginLeft: "auto",
              display: "flex",
              gap: 6,
              alignItems: "center",
            }}
          >
            <span style={{ fontSize: 10, color: "var(--t3)" }}>
              打勾的才算進上面的數字<span className="m-inl">，點通路看更多</span>
            </span>
            {!allSix && (
              <Btn
                onClick={() => onSetIncluded(POS_CHANNELS.map((c) => c.key))}
                style={{ fontSize: 10 }}
              >
                全部計入
              </Btn>
            )}
            {!onlyRetail && allKeys.includes("retail") && (
              <Btn
                onClick={() => onSetIncluded(["retail"])}
                style={{ fontSize: 10 }}
              >
                只看現場零售
              </Btn>
            )}
          </div>
        </div>
        <div style={{ overflowX: "auto" }}>
          {/* tb-ch：手機隱藏客單／成本覆蓋／開票三欄（見 CSS 行動版區塊） */}
          <table
            className="tb-ch"
            style={{ width: "100%", borderCollapse: "collapse", minWidth: 680 }}
          >
            <thead>
              <tr>
                <th style={{ ...cth, textAlign: "left", width: 30 }}></th>
                <th style={{ ...cth, textAlign: "left" }}>通路</th>
                <th style={cth}>營收</th>
                <th style={cth}>佔門市</th>
                <th style={cth}>訂單數</th>
                <th style={cth}>客單價</th>
                <th style={cth}>毛利率</th>
                <th style={cth}>淨利率</th>
                <th style={cth}>成本覆蓋</th>
                <th style={cth}>開票</th>
              </tr>
            </thead>
            <tbody>
              {data.channels.map((c) => {
                const gm = c.coveredRev > 0 ? c.coveredGp / c.coveredRev : 0;
                const nm = c.coveredRev > 0 ? c.coveredNet / c.coveredRev : 0;
                const cov = c.rev > 0 ? (c.rev - c.noCostRev) / c.rev : 0;
                const isDealer = c.key === "dealer";
                const split = isDealer ? dealerSplitRows : [];
                /* 沒勾選（不計入 KPI）的通路：以前整列 opacity 0.4，文字對比只剩 1.7–1.9:1，
                   老闆只勾現場零售時 6 列有 5 列幾乎看不到。改成不透明、灰字（t3）、不加粗——
                   看得清楚、跟勾選中的列仍分得出來；毛利率／淨利率的顏色照留（2026-11-12 掃描） */
                const dim = c.excluded;
                const cell = dim ? { ...ctd, color: "var(--t3)" } : ctd;
                const bold = dim ? 500 : 700;
                return (
                  <React.Fragment key={c.key}>
                  <tr
                    id={`pos-ch-${c.key}`}
                    {...tapRow(tapCh, openCh === c.key, () =>
                      setOpenCh((p) => (p === c.key ? null : c.key))
                    )}
                    style={{
                      background: isDealer ? accentDim : "transparent",
                    }}
                  >
                    <td
                      onClick={(e) => e.stopPropagation()}
                      style={{ ...ctd, textAlign: "left", padding: "9px 4px" }}
                    >
                      <label className="ck">
                      <input
                        type="checkbox"
                        checked={!c.excluded}
                        aria-label={`把${c.label}計入 KPI`}
                        onChange={(e) =>
                          onSetIncluded(
                            e.target.checked
                              ? [...included, c.key]
                              : included.filter((k) => k !== c.key)
                          )
                        }
                        style={{ accentColor, cursor: "pointer" }}
                      />
                      </label>
                    </td>
                    <td
                      style={{
                        ...ctdL,
                        fontWeight: bold,
                        color: dim ? "var(--t3)" : "var(--t1)",
                      }}
                    >
                      {c.label}
                      <ChevronDown
                        className={openCh === c.key ? "m-chev on" : "m-chev"}
                        size={18}
                      />
                      {isDealer && (
                        <span
                          style={{
                            marginLeft: 6,
                            fontSize: 10,
                            padding: "1px 5px",
                            borderRadius: 4,
                            border: `1px solid ${accentBdr}`,
                            color: accentColor,
                            whiteSpace: "nowrap",
                          }}
                        >
                          老闆關係單
                        </span>
                      )}
                    </td>
                    <td style={cell}>{fmt$(c.rev)}</td>
                    <td style={cell}>
                      {chTotal.rev > 0 && !c.excluded
                        ? fmtP(c.rev / chTotal.rev)
                        : "—"}
                    </td>
                    <td style={cell}>{c.orders}</td>
                    <td style={cell}>
                      {c.orders > 0 ? fmt$(c.rev / c.orders) : "—"}
                    </td>
                    {/* 成本都缺（coveredRev 0）時顯示「—」不上紅色（跟下面拆兩行的寫法一致） */}
                    <td
                      style={{
                        ...cell,
                        color: c.coveredRev > 0 ? posGmColor(gm) : cell.color,
                        fontWeight: bold,
                      }}
                    >
                      {c.coveredRev > 0 ? fmtP(gm) : "—"}
                    </td>
                    <td
                      style={{
                        ...cell,
                        color: c.coveredRev > 0 ? posNetColor(nm, posTarget) : cell.color,
                        fontWeight: bold,
                      }}
                    >
                      {c.coveredRev > 0 ? fmtP(nm) : "—"}
                    </td>
                    <td
                      style={{
                        ...cell,
                        color: c.rev > 0 ? posCovColor(cov) : cell.color,
                      }}
                    >
                      {c.rev > 0 ? fmtP(cov) : "—"}
                    </td>
                    <td style={cell}>
                      {c.rev > 0 ? fmtP(c.invoiceRev / c.rev) : "—"}
                    </td>
                  </tr>
                  {tapCh && openCh === c.key && (
                    <RowMore
                      span={10}
                      items={[
                        ["淨利", c.coveredRev > 0 ? fmt$(c.coveredNet) : "—"],
                        ["毛利率", c.coveredRev > 0 ? fmtP(gm) : "—"],
                        ["訂單數", `${c.orders} 筆`],
                        ["客單價", c.orders > 0 ? fmt$(c.rev / c.orders) : "—"],
                        [
                          "佔門市",
                          chTotal.rev > 0 && !c.excluded ? fmtP(c.rev / chTotal.rev) : "—",
                        ],
                        ["開票", c.rev > 0 ? fmtP(c.invoiceRev / c.rev) : "—"],
                        ["成本覆蓋", c.rev > 0 ? fmtP(cov) : "—"],
                      ]}
                    />
                  )}
                  {split.map((b) => {
                    const bgm = b.coveredRev > 0 ? b.coveredGp / b.coveredRev : 0;
                    const bnm = b.coveredRev > 0 ? b.coveredNet / b.coveredRev : 0;
                    const bcov = b.rev > 0 ? (b.rev - b.noCostRev) / b.rev : 0;
                    const sub = { ...ctd, fontSize: 11, color: "var(--t3)" };
                    return (
                      <tr key={b.key}>
                        <td style={sub}></td>
                        <td
                          style={{ ...ctdL, fontSize: 11, color: "var(--t3)" }}
                          title={
                            b.key === "dealer_gongban"
                              ? "付款方式是現金／刷卡／轉帳等（原本算現場零售），但單裡有任何一項公版品項＝老客單，計算時歸到經銷·老客價（老闆 2026-10-26）；POS 原始資料不動"
                              : "POS 付款方式選「經銷／老客價」的單（含預訂列選經銷、結清付現金）"
                          }
                        >
                          {/* 縮排放在內容裡：手機版 .tb-ch td 的 padding-left 帶 !important，行內 padding 會被蓋掉 */}
                          <span style={{ display: "inline-block", paddingLeft: 12 }}>
                            └ {b.label}
                          </span>
                        </td>
                        <td style={sub}>{fmt$(b.rev)}</td>
                        <td style={sub}>
                          {chTotal.rev > 0 && !c.excluded ? fmtP(b.rev / chTotal.rev) : "—"}
                        </td>
                        <td style={sub}>{b.orders}</td>
                        <td style={sub}>{b.orders > 0 ? fmt$(b.rev / b.orders) : "—"}</td>
                        {/* 0 筆（例：本期沒有付款＝經銷的單時，那一列）顯示「—」不上紅色 */}
                        <td style={{ ...sub, color: b.coveredRev > 0 ? posGmColor(bgm) : sub.color }}>
                          {b.coveredRev > 0 ? fmtP(bgm) : "—"}
                        </td>
                        <td style={{ ...sub, color: b.coveredRev > 0 ? posNetColor(bnm, posTarget) : sub.color }}>
                          {b.coveredRev > 0 ? fmtP(bnm) : "—"}
                        </td>
                        <td style={{ ...sub, color: b.rev > 0 ? posCovColor(bcov) : sub.color }}>
                          {b.rev > 0 ? fmtP(bcov) : "—"}
                        </td>
                        <td style={sub}>
                          {b.rev > 0 ? fmtP(b.invoiceRev / b.rev) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                  </React.Fragment>
                );
              })}
              {data.channels.length > 1 && (
                <tr>
                  <td style={ctd}></td>
                  <td style={{ ...ctdL, fontWeight: 700, color: "var(--t3)" }}>
                    合計（勾選中）
                  </td>
                  <td style={{ ...ctd, fontWeight: 700 }}>
                    {fmt$(chTotal.rev)}
                  </td>
                  <td style={ctd}>{fmtP(1)}</td>
                  <td style={ctd}>{chTotal.orders}</td>
                  <td style={ctd}>
                    {chTotal.orders > 0
                      ? fmt$(chTotal.rev / chTotal.orders)
                      : "—"}
                  </td>
                  <td style={{ ...ctd, fontWeight: 700 }}>
                    {chTotal.coveredRev > 0
                      ? fmtP(chTotal.coveredGp / chTotal.coveredRev)
                      : "—"}
                  </td>
                  <td style={{ ...ctd, fontWeight: 700 }}>
                    {chTotal.coveredRev > 0
                      ? fmtP(chTotal.coveredNet / chTotal.coveredRev)
                      : "—"}
                  </td>
                  <td style={ctd}>
                    {chTotal.rev > 0
                      ? fmtP(chTotal.coveredRev / chTotal.rev)
                      : "—"}
                  </td>
                  <td style={ctd}>
                    {chTotal.rev > 0
                      ? fmtP(chTotal.invoiceRev / chTotal.rev)
                      : "—"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {/* 公版改歸、算不出成本兩段註腳拿掉：前者「└ 公版（零售付款）」那列的 title 有、後者 Hero 標籤有
            （同一件事講兩三次，2026-11-03 稽核） */}
        {(s.testCount > 0 || s.cancelledTotal > 0) && (
          <div
            style={{
              marginTop: 12,
              fontSize: 10,
              color: "var(--t3)",
              lineHeight: 1.7,
            }}
          >
            {s.testCount > 0 && (
              <div>
                ※ 已排除 {s.testCount} 筆測試單（≤{POS_TEST_MAX} 元，共{" "}
                {fmt$(s.testTotal)}）
              </div>
            )}
            {s.cancelledTotal > 0 && (
              <div>※ 已排除取消／退款 {fmt$(s.cancelledTotal)}</div>
            )}
          </div>
        )}
      </div>

      {/* ── 單筆訂單決策明細（版型同官網／蝦皮：標題＋虧損數、匯出、搜尋、只看虧損、可排序、展開、分頁） ── */}
      <div id="sec-orders" className="f5" style={posCard}>
        <Fold
          id="ord"
          title="單筆訂單明細"
          sub={
            <span style={{ color: lossAll > 0 ? "var(--dn)" : "var(--t3)" }}>
              虧損 {lossAll} 筆
            </span>
          }
        >
        <div
          className="tool-row"
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "space-between",
            gap: 12,
            alignItems: "center",
            marginBottom: 14,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <BarChart3 className="mf-dup" size={16} color="var(--t3)" />
            <span className="mf-dup" style={{ fontSize: 14, fontWeight: 700 }}>單筆訂單決策明細</span>
            {/* 表身已跟著勾選過濾，筆數與 Hero 同口徑，不用再標「本表」 */}
            {/* 0 筆不用紅字（沒有虧損卻亮紅色） */}
            <span className="mf-dup" style={{ fontSize: 11, color: lossAll > 0 ? "var(--dn)" : "var(--t3)" }}>
              虧損 {lossAll} 筆
            </span>
            {noCostAll > 0 && (
              <span style={{ fontSize: 11, color: "var(--wn)" }}>
                缺成本 {noCostAll} 筆
              </span>
            )}
            {excludedKeys.length > 0 && (
              <span style={{ fontSize: 10, color: "var(--t3)" }}>
                {/* 用「本期有單且已勾選」的通路數，與上方「計入 …」標籤同一個口徑；
                    勾了但本期沒單的通路不算，否則數字對不上使用者看到的東西 */}
                {scopeLabel
                  ? `（只顯示 ${scopeLabel}，要看其他通路請在上方勾起來）`
                  : "（沒有勾選任何通路，要看請在上方勾起來）"}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <Btn onClick={exportCsv}>
              <Download size={12} /> 匯出報表
            </Btn>
            <div className="m-full" style={{ width: 300 }}>
              <SearchBox
                value={q}
                onChange={setQ}
                placeholder="搜尋單號／備註／商品／規格..."
                label="搜尋門市訂單"
              />
            </div>
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 11,
                fontWeight: 600,
                color: "var(--t3)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={lossOnly}
                onChange={(e) => setLoss(e.target.checked)}
                style={{ accentColor: "var(--dn)" }}
              />{" "}
              只看虧損（本期）
            </label>
          </div>
        </div>
        <div
          ref={ordBox}
          style={{
            overflowX: "auto",
            overflowY: "auto",
            maxHeight: 500,
            border: "1px solid var(--s3)",
            borderRadius: 12,
          }}
        >
          {/* tb-ord：手機隱藏備註／成本／毛利三欄，留單號·通路·商品·營收·淨利·發票 */}
          <table
            className="tb-ord"
            style={{ width: "100%", borderCollapse: "collapse", minWidth: 900 }}
          >
            <thead>
              <tr>
                <SortTh sortKey="date" currentSort={sort} onSort={onSort}>
                  {/* 手機這一欄只放日期與通路，單號點開看。按這裡是照日期排，欄名兩個都寫 */}
                  <span className="m-hide">日期／單號</span>
                  <span className="m-inl">日期</span>
                </SortTh>
                <th scope="col" style={{ ...th, textAlign: "left" }}>
                  通路
                </th>
                <th scope="col" style={{ ...th, textAlign: "left" }}>
                  商品
                </th>
                <th scope="col" style={{ ...th, textAlign: "left" }}>
                  備註
                </th>
                <SortTh sortKey="revenue" currentSort={sort} onSort={onSort} align="right">
                  營收
                </SortTh>
                <SortTh sortKey="cost" currentSort={sort} onSort={onSort} align="right">
                  成本
                </SortTh>
                <SortTh sortKey="gp" currentSort={sort} onSort={onSort} align="right">
                  毛利
                </SortTh>
                <SortTh sortKey="net" currentSort={sort} onSort={onSort} align="right">
                  最終淨利
                </SortTh>
                <th scope="col" style={{ ...th, textAlign: "right" }}>
                  發票
                </th>
              </tr>
            </thead>
            <tbody>
              {paged.length > 0 ? (
                paged.map((o) => {
                  const isLoss = !o.missCost && o.net < 0;
                  const isOpen = openId === o.orderId;
                  const gm = o.revenue > 0 ? o.gp / o.revenue : 0;
                  /* 兩種開單異常：毛利率 >85%＝沒選克數規格（總價打在數量 1 上）；
                     單價≤1 且數量>100＝單價／數量顛倒（成本被放大上千倍、毛利極負） */
                  const suspect = (!o.missCost && gm > 0.85) || o.swapSuspect;
                  const suspectMsg = o.swapSuspect
                    ? "疑似單價／數量顛倒：有商品單價≤1 元、數量>100（總價打進數量欄），成本被放大，請到 POS 修單"
                    : "毛利率異常高：可能是開單沒選克數規格（總價打在數量 1 上）";
                  const items = o.items || [];
                  /* 只看虧損時，淨利下面多一行小字寫虧在哪 */
                  const facts =
                    lossOnly && isLoss
                      ? lossFacts({
                          rev: o.revenue,
                          cost: o.oCost,
                          fee: o.payFee || 0,
                          opx: o.opx,
                          tax: o.taxAmt,
                          ...orderExtras("pos", o, costsEff, ratios),
                        })
                      : null;
                  return (
                    <React.Fragment key={o.orderId}>
                      <tr
                        className={isLoss ? "rl" : ""}
                        tabIndex={0}
                        aria-expanded={isOpen}
                        onClick={() => setOpenId(isOpen ? null : o.orderId)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setOpenId(isOpen ? null : o.orderId);
                          }
                        }}
                        /* 表身已跟著勾選過濾，不會再出現未計入通路的列，
                           灰掉的樣式留著當保險（例如重匯後通路 key 對不上時） */
                        style={{ cursor: "pointer", opacity: o.excludedCh ? 0.5 : 1 }}
                      >
                        <td style={{ ...td2 }}>
                          <div
                            className="ord-d"
                            style={{
                              fontWeight: 600,
                              fontSize: 12,
                              display: "flex",
                              alignItems: "center",
                              gap: 4,
                            }}
                          >
                            {isOpen ? (
                              <ChevronUp size={11} color="var(--t3)" />
                            ) : (
                              <ChevronDown size={11} color="var(--t3)" />
                            )}
                            {o.date}
                          </div>
                          {/* 手機：通路寫在日期下面（通路欄收起來），單號點開看 */}
                          <div
                            className="m-only ord-ch"
                            style={{
                              fontWeight: o.channel === "dealer" ? 700 : 600,
                              color: o.channel === "dealer" ? accentColor : "var(--t2)",
                            }}
                          >
                            {o.channelLabel}
                          </div>
                          <div
                            /* ord-id：359 以下的手機單號可以折行（15 碼單號是這張表最寬的東西） */
                            className="ord-id"
                            style={{
                              fontSize: 10,
                              color: "var(--t3)",
                              marginTop: 2,
                              fontFamily: mono,
                            }}
                          >
                            {o.orderId}
                          </div>
                        </td>
                        <td style={{ ...td2 }}>
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: o.channel === "dealer" ? 700 : 600,
                              color: o.channel === "dealer" ? accentColor : "var(--t2)",
                            }}
                          >
                            {o.channelLabel}
                          </div>
                          <div style={{ fontSize: 10, color: "var(--t3)", marginTop: 2 }}>
                            {o.payMethod || "—"}
                          </div>
                        </td>
                        <td style={{ ...td2, maxWidth: 200 }} title={orderItemsText(items)}>
                          <OrderItemsCell items={items} />
                        </td>
                        <td
                          style={{
                            ...td2,
                            fontSize: 11,
                            color: "var(--t3)",
                            maxWidth: 120,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {o.remark || "—"}
                        </td>
                        <td
                          style={{ ...td2, textAlign: "right", fontFamily: mono, fontWeight: 600 }}
                        >
                          {fmt$(o.revenue)}
                        </td>
                        <td style={{ ...td2, textAlign: "right", fontFamily: mono, color: "var(--t2)" }}>
                          {o.missCost ? (
                            <span style={{ color: "var(--wn)", fontSize: 10, fontWeight: 700 }}>
                              {items.length ? "未填" : "無明細"}
                            </span>
                          ) : (
                            `-${fmt$(o.oCost)}`
                          )}
                        </td>
                        <td
                          style={{ ...td2, textAlign: "right", fontFamily: mono, fontWeight: 600 }}
                          title={suspect ? suspectMsg : undefined}
                        >
                          {o.missCost ? (
                            <span style={{ color: "var(--t4)" }}>
                              —{o.swapSuspect ? " ⚠" : ""}
                            </span>
                          ) : (
                            <>
                              {fmt$(o.gp)}
                              <span
                                style={{
                                  display: "block",
                                  fontSize: 10,
                                  fontWeight: 500,
                                  color: suspect ? "var(--wn)" : "var(--t3)",
                                  marginTop: 2,
                                }}
                              >
                                {fmtP(gm)}
                                {suspect ? "⚠" : ""}
                              </span>
                            </>
                          )}
                        </td>
                        <td
                          style={{
                            ...td2,
                            textAlign: "right",
                            fontFamily: mono,
                            fontWeight: 800,
                            /* 賺的用綠字，跟點開的明細、跟另外兩頁一樣（紫色留給分頁與勾選） */
                            color: o.missCost
                              ? "var(--t4)"
                              : isLoss
                              ? "var(--dn)"
                              : "var(--up)",
                          }}
                        >
                          {o.missCost ? "—" : fmt$(o.net)}
                          {suspect && !o.missCost ? (
                            <span
                              className="ord-warn-m"
                              title={suspectMsg}
                              style={{ color: "var(--wn)", fontSize: 10, marginLeft: 2 }}
                            >
                              ⚠
                            </span>
                          ) : null}
                          {facts && <LossFacts facts={facts} />}
                        </td>
                        <td
                          style={{ ...td2, textAlign: "right", fontSize: 10 }}
                          title={
                            o.hasInvoice
                              ? `發票判定來源：${
                                  typeof o.invoiceOverride === "boolean"
                                    ? "手動設定"
                                    : o.invoiceSrc || "—"
                                }`
                              : "未開發票（不課稅）"
                          }
                        >
                          {o.hasInvoice ? (
                            <span style={{ color: "var(--up)" }}>
                              已開
                              {typeof o.invoiceOverride === "boolean"
                                ? "·手"
                                : o.invoiceSrc?.startsWith("備註")
                                ? "·註"
                                : o.invoiceSrc?.startsWith("統編")
                                ? "·統"
                                : o.invoiceSrc?.startsWith("企業")
                                ? "·企"
                                : o.invoiceSrc?.startsWith("合作")
                                ? "·合"
                                : ""}
                            </span>
                          ) : (
                            <span style={{ color: "var(--t4)" }}>
                              {typeof o.invoiceOverride === "boolean" ? "未開·手" : "—"}
                            </span>
                          )}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr onClick={(e) => e.stopPropagation()}>
                          <td
                            colSpan={9}
                            style={{ ...td2, background: "var(--s2)", padding: "16px 20px" }}
                          >
                            <POSOrderDetail
                              order={o}
                              costsEff={costsEff}
                              recipes={recipes}
                              components={components}
                              ratios={ratios}
                              onToggleInvoice={onToggleInvoice}
                            />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              ) : (
                <tr>
                  <td
                    colSpan={9}
                    style={{ ...td2, textAlign: "center", color: "var(--t3)", padding: 40 }}
                  >
                    {/* 有單、但通路都沒勾：說清楚是勾選的關係，不是沒匯入 */}
                    {data.orderList.length > 0 && visibleOrders.length === 0 ? (
                      "目前勾選的通路沒有訂單，要看其他通路請在上面的通路拆解勾起來"
                    ) : (
                      <NoOrders
                        hasOrders={visibleOrders.length > 0}
                        single={sY !== "All" && sY !== "Custom" && sM !== "All"}
                        query={dq}
                        lossOnly={lossOnly}
                        onClear={clearOrdFilter}
                      />
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {/* Pagination（同官網）。超過最小的每頁筆數（20）就顯示：以前用「> 目前每頁筆數」，
            選了每頁 50／100 之後換到筆數較少的月份，整列（連每頁筆數選單）會消失、改不回來（2026-11-12 掃描） */}
        {filtered.length > 20 && (
          <div
            style={{
              padding: "12px 4px 0",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 11, color: "var(--t3)", fontFamily: mono }}>
                {curPage * pageSize + 1}–
                {Math.min((curPage + 1) * pageSize, filtered.length)} / {filtered.length} 筆
              </span>
              <span style={{ fontSize: 10, color: "var(--t3)" }}>每頁</span>
              <select
                value={pageSize}
                aria-label="每頁筆數"
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(0);
                }}
                style={{ ...sel, padding: "3px 8px", fontSize: 11, fontFamily: mono }}
              >
                {[20, 30, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              {[
                { label: "«", aria: "第一頁", action: () => setPage(0) },
                { label: "‹", aria: "上一頁", action: () => setPage(Math.max(0, curPage - 1)) },
                null,
                {
                  label: "›",
                  aria: "下一頁",
                  action: () => setPage(Math.min(totalPages - 1, curPage + 1)),
                },
                { label: "»", aria: "最後一頁", action: () => setPage(totalPages - 1) },
              ].map((btn, i) =>
                btn === null ? (
                  <span
                    key={i}
                    style={{
                      fontSize: 12,
                      fontWeight: 800,
                      color: "var(--t1)",
                      fontFamily: mono,
                      padding: "0 10px",
                    }}
                  >
                    {curPage + 1} / {totalPages}
                  </span>
                ) : (
                  /* 樣式跟官網／蝦皮的分頁鈕同一款（ghost、最小寬 32） */
                  <Btn
                    key={i}
                    v="ghost"
                    aria-label={btn.aria}
                    onClick={btn.action}
                    style={{ padding: "4px 8px", fontSize: 12, minWidth: 32, justifyContent: "center" }}
                  >
                    {btn.label}
                  </Btn>
                )
              )}
            </div>
          </div>
        )}
        </Fold>
      </div>
    </>
  );
}

/* ─── 總覽用的小工具（2026-12-23 全掃）──────────────────────────── */
const OV_PLATS = [
  { k: "sl", name: "官網", id: "shopline" },
  { k: "sp", name: "蝦皮", id: "shopee" },
  { k: "pos", name: "門市", id: "pos" },
];
/* 往前推 n 個月："2026-01" 往前 1 個月＝"2025-12" */
const ymBack = (ym, n) => {
  const d = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 - n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
/* 這個月還沒匯入的平台：以前有資料、這個月一筆有效單都沒有。
   從來沒有資料的平台（門市 2026-08 才開始）不算「還沒匯」 */
const missingPlats = (byPlat, ym) =>
  OV_PLATS.filter(({ k }) => {
    const m = byPlat?.[k] || {};
    return (
      !(maxDayOf(m[ym]) > 0) &&
      Object.keys(m).some((x) => x < ym && maxDayOf(m[x]) > 0)
    );
  });
/* 這批單有沒有全部鎖好（跟平台頁的鎖定鈕同一個判斷；門市沒對到明細的單只要參數有凍結就算） */
const ordersLocked = (list, isPos) =>
  (list || []).every(
    (o) =>
      !!o.snapshotFeeParams &&
      (o.items?.length
        ? o.items.every((i) => Object.prototype.hasOwnProperty.call(i, "snapshotCost"))
        : isPos)
  );
/* 虧損單：幾張、合計虧多少、最大一張虧多少 */
const lossStat = (nets) => {
  const l = nets.filter((v) => v < 0);
  return { n: l.length, sum: -l.reduce((s, v) => s + v, 0), max: l.length ? -Math.min(...l) : 0 };
};
const lossText = ({ n, sum, max }) => [
  n > 1 ? `${n} 筆虧損訂單（最大一筆 ${fmt$(max)}）` : `${n} 筆虧損訂單`,
  `共虧 ${fmt$(sum)}`,
];
/* 五個通路低於目標的缺口超過這個金額才提醒，小額的不列 */
const CH_GAP_MIN = 5000;
/* 趨勢圖的兩條軸：左邊營收、右邊淨利，格線共用、0 對齊。0 以上固定四格；淨利有負的，兩邊往下加一樣多格 */
const niceStep = (v) => {
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8].find((x) => x * p >= v) || 10) * p;
};
/* 軸上的金額用「萬」：150萬、1.5萬 */
const fmtWan = (v) =>
  Math.abs(v) >= 10000 ? `${Math.round(v / 1000) / 10}萬` : `${Math.round(v)}`;
const trendAxes = (data) => {
  const nets = data.map((d) => d.net).filter((v) => Number.isFinite(v));
  const low = -Math.min(0, ...nets);
  const revStep = niceStep(Math.max(4, ...data.map((d) => d.total)) / 4);
  let netStep = niceStep(Math.max(4, ...nets) / 4);
  if (low > netStep * 2) netStep = niceStep(low / 2);
  const down = Math.ceil(low / netStep);
  const idx = Array.from({ length: down + 5 }, (_, i) => i - down);
  return { rev: idx.map((i) => i * revStep), net: idx.map((i) => i * netStep) };
};

/* ─── Overview Dashboard ────────────────────────────────────── */
function OverviewDashboard({
  syncing,
  offline,
  slData,
  spData,
  posData,
  posTarget,
  slCancel,
  imp,
  slOrders,
  spOrders,
  posOrders,
  slCosts,
  spCosts,
  allMonthly,
  monthlyByPlatform,
  theme,
  onNavigate,
  onPickMonth,
  sY,
  sM,
  range,
}) {
  const slD = slData?.summary;
  const spS = spData?.s;
  const isDark = theme === "dark";
  /* 直立螢幕：排法同主螢幕、尺寸收小。要放在「沒資料就先返回」之前 */
  const mid = useIsNarrow("(min-width:1101px) and (max-width:1499.98px)");
  const narrow = useIsNarrow();
  /* 手機：六通路表只留營收與淨利率，點那一列看其餘欄位 */
  /* 總覽六通路表：這個寬度以下會收欄，點列才有得看（斷點跟 CSS 的 .tb-ov 收欄一致） */
  const tapCh = useIsNarrow("(max-width:960.98px)");
  const [openCh, setOpenCh] = useState(null);
  /* 熱銷排行照什麼排：qty＝件數、gp＝毛利 */
  const [rankBy, setRankBy] = useState("qty");
  /* 圖表色塊（進度條、圓餅、圖例方塊、卡片左緣、長條、趨勢線）。深色這一組 2026-11-14 改版：
     彩度壓到 OKLCH C≈0.10、明度 0.58–0.66（比當文字用的 --accent 那組沉），在卡片底 #262624 上
     對比 3.3–5.1:1。只當色塊用，不當字色（字用 t1／t2／t3 或狀態色） */
  const greenC = isDark ? "#63A471" : "#1A6B3C";
  const spC = isDark ? "#A9683F" : "#EE4D2D";
  const posC = isDark ? "#856BAC" : "#7B5EA7";
  /* 少數地方把這幾個顏色當「字」用（六通路表的「老闆關係單」標籤）：
     深色的色塊色當字只有 3.4–4.3:1，字另外用提亮的那一階（≥6:1）；淺色兩者同一個值 */
  const posTextC = isDark ? "#B8A1DB" : posC;
  const gridC = isDark ? "rgba(240,238,230,0.06)" : "rgba(0,0,0,0.05)";

  /* 門市在總覽一律「六通路全算」（不受門市頁的計入勾選影響）；
     淨利只算成本齊全的單（算不出成本的單計營收、不計淨利，下方會標示） */
  const posCh = useMemo(() => posData?.channelsAll || [], [posData]);
  const posS = useMemo(() => {
    if (!posData) return null;
    const sum = sumPosChannels(posCh);
    /* 總覽的 net 語意＝成本齊全單的淨利（門市頁叫 coveredNet），沿用舊欄位名 */
    const t = { ...sum, net: sum.coveredNet };
    return {
      ...t,
      netMargin: t.coveredRev > 0 ? t.net / t.coveredRev : 0,
      grossMargin: t.coveredRev > 0 ? t.coveredGp / t.coveredRev : 0,
      aov: t.orders > 0 ? t.rev / t.orders : 0,
      coverage: t.rev > 0 ? (t.rev - t.noCostRev) / t.rev : 0,
    };
  }, [posData, posCh]);
  /* 六通路表的小條：改用「佔全公司」後數字會很小（十幾 %），
     條長改成相對最大通路，視覺才看得出差距；精確比例看旁邊那欄 */
  const posChMax = useMemo(
    () => Math.max(0, ...posCh.map((c) => Number(c.rev) || 0)),
    [posCh]
  );

  const hasAny = slD || spS || posS;
  /* 合計＝全公司（官網＋蝦皮＋門市六通路）；但呈現上門市不包成一包：
     「門市」＝現場零售，其他五個通路各自一項（老闆 2026-08-19 定） */
  const totalRev = (slD?.rev || 0) + (spS?.tG || 0) + (posS?.rev || 0);
  const totalNet = (slD?.net || 0) + (spS?.afterComm || 0) + (posS?.net || 0);
  const totalNetMargin = totalRev > 0 ? totalNet / totalRev : 0;
  /* 總覽固定目標 12%、成長油門帶 10–12、紅線 10（2026-08-25 老闆拍板；加權線提案已否決） */
  const OVERALL_TARGET = 0.12;
  const OVERALL_RED = 0.1;
  /* 範圍內平均營業費率：營收加權（各訂單已依所屬月份快照 % 計算），
     選整年即為 1-12 月的加權平均 */
  const totalOpex = (slD?.opExpTotal || 0) + (spS?.tOp || 0) + (posS?.op || 0);
  const totalOpexRate = totalRev > 0 ? totalOpex / totalRev : 0;
  /* 全通路開票率：分子是三平台各自「真的有課到稅」的營收（蝦皮平台一律開立＝全額）。
     這與 totalNet 裡扣掉的稅同一口徑，不是另外估的數字 */
  const totalInvoiceRev =
    (slD?.invoiceRev || 0) + (spS?.tG || 0) + (posS?.invoiceRev || 0);
  const invoiceRate = totalRev > 0 ? totalInvoiceRev / totalRev : 0;
  const slInvRate = slD?.rev > 0 ? (slD.invoiceRev || 0) / slD.rev : 0;
  const posInvRate = posS?.rev > 0 ? (posS.invoiceRev || 0) / posS.rev : 0;
  const posRetail = posCh.find((c) => c.key === "retail") || null;
  const posOthers = posCh.filter((c) => c.key !== "retail");
  const chNet = (c) => (c && c.coveredRev > 0 ? c.coveredNet / c.coveredRev : 0);
  /* 用畫面上的整數相減：四格加起來剛好等於合計淨利 */
  const othNet = Math.round(posS?.net || 0) - Math.round(posRetail?.coveredNet || 0);
  const othCov = posOthers.reduce((t, c) => t + (c.coveredRev || 0), 0);
  /* 通路色：門市零售＝紫；其他五通路各自一色（老闆 2026-09-05 要「分開列出來分色」）。
     五色用 dataviz 驗色工具做 OKLCH 搜尋挑出：照圓餅相鄰序（紫→經銷→電話→Omnichat→合作
     →企業→官網綠）在淺／深兩模式相鄰色弱 ΔE≥8、正常視力 ≥15 全過；避開狀態紅／琥珀與
     三平台色相；金＋橄欖綠在色弱模擬下同色（ΔE 2.6）故只留金。最接近的一對是 Omnichat 藍
     vs 企業天藍（非相鄰），靠圖例名字補。顏色跟著實體走：進度條、圓餅、圖例、下方五通路卡片同一張表。
     深色這一組 2026-11-14 重挑（老闆嫌深色花）：八色（官網→蝦皮→門市→經銷→電話→Omnichat→合作→企業
     →接回官網）用同一支驗色工具在 #262624 上搜「彩度總和最小、相鄰全過」的解——明度帶、彩度下限、
     相鄰色弱 ΔE≥8（最差 8.4）、正常視力 ≥15、對底 ≥3:1 全過，連舊版不及格的官網綠也過了 */
  const posChColor = isDark
    ? { dealer: "#A28137", phone: "#3EA692", omnichat: "#597AB6", partner: "#AB5E7A", corp: "#2285AC" }
    : { dealer: "#967600", phone: "#289785", omnichat: "#1467C2", partner: "#AD3665", corp: "#089AC3" };
  const chColor = (c) => posChColor[c.key] || posC;

  const periodLabel =
    sY === "Custom"
      ? `${range?.from || "起"} ～ ${range?.to || "迄"}`
      : sY === "All"
      ? "歷年"
      : sM === "All"
      ? `${sY}年`
      : `${sY}/${sM}`;

  /* 選的是單一月份才有值（歷年、全月份、自訂區間都是 null） */
  const ym = sY !== "Custom" && sY !== "All" && sM !== "All" ? `${sY}-${sM}` : null;
  const thisYm = `${nowYM().y}-${nowYM().m}`;
  /* 雲端還在下載時不判斷，免得把還沒載到說成還沒匯 */
  const missing = useMemo(() => {
    if (!ym || syncing) return [];
    /* 匯過了、只是單子全部取消或退款的，不算還沒匯 */
    const raw = { sl: slOrders, sp: spOrders, pos: posOrders };
    return missingPlats(monthlyByPlatform, ym).filter(
      (p) => !Object.values(raw[p.k] || {}).some((o) => String(o.date || "").startsWith(ym))
    );
  }, [ym, syncing, monthlyByPlatform, slOrders, spOrders, posOrders]);
  const isMissing = (k) => missing.some((p) => p.k === k);
  /* 三張平台卡的「淨利率比上月」：當月還沒過完，上月也只算到同一天（跟上面比上月同一個算法） */
  const prevRate = (k) => {
    if (!ym) return null;
    const src = monthlyByPlatform?.[k] || {};
    const prevYm = ymBack(ym, 1);
    const last = ym === thisYm ? maxDayOf(src[ym]) : 0;
    const m0 =
      last > 0 && last < daysInYm(ym)
        ? sumDaysNet(src[prevYm], Math.min(last, daysInYm(prevYm)))
        : monthAll(src[prevYm]);
    if (!m0) return null;
    const m = sameComm(src[ym], m0);
    /* 門市這張卡只看現場零售 */
    const [net, rev] = k === "pos" ? [m.rNet, m.rRev] : [m.net, m.rev];
    return rev > 0
      ? { r: roundRate(net / rev), cut: last > 0 && last < daysInYm(ym), noComm: !!m.noComm }
      : null;
  };
  const showPrev = OV_PLATS.some((p) => prevRate(p.k) !== null);
  /* 上個月的平均營業費率（整月對整月才寫；當月還沒過完不寫） */
  const prevOpex = (() => {
    if (!ym || ym >= thisYm) return null;
    let opx = 0;
    let rev = 0;
    OV_PLATS.forEach(({ k }) => {
      const m = monthAll(monthlyByPlatform?.[k]?.[ymBack(ym, 1)]);
      if (!m) return;
      opx += m.opx || 0;
      rev += m.rev || 0;
    });
    return rev > 0 && opx > 0 ? opx / rev : null;
  })();
  /* 上個月的綜合淨利率：跟「比上月」同一個算法 */
  const prevNet = (() => {
    if (prevOpex === null) return null;
    const p = sameComm(allMonthly?.[ym], monthAll(allMonthly?.[ymBack(ym, 1)]));
    return p && p.rev > 0 ? p.net / p.rev : null;
  })();
  /* 三個平台這個月是不是都鎖定了 */
  const lockedPlats = OV_PLATS.filter((p) => {
    const l = { sl: slData, sp: spData, pos: posData }[p.k]?.orderList;
    return l?.length && ordersLocked(l, p.k === "pos");
  }).length;

  /* 最後一張單的日期；去年的才帶年份 */
  const impDay = (d) =>
    d.slice(0, 4) === thisYm.slice(0, 4) ? md(d) : `${d.slice(0, 4)}/${md(d)}`;
  const impSame = !!imp.last.sl && OV_PLATS.every(({ k }) => imp.last[k] === imp.last.sl);
  const alerts = useMemo(() => {
    const list = [];
    /* amt＝金額，同一個顏色裡大的排前面；go＝點下去到哪裡，沒有對應清單的不給 go、也就不能點 */
    /* msg 給兩段時，後面那段是影響金額：電腦靠右對齊、手機放第一行 */
    const add = (level, platform, m, amt, go, lossN) => {
      const [msg, big] = Array.isArray(m) ? m : [m];
      list.push({ level, platform, msg, big, amt: amt || 0, go: go || null, lossN: lossN || 0 });
    };
    const under = (m, target, gap) => [
      `淨利率 ${fmtP(m)}，目標 ${+(target * 100).toFixed(2)}%，差 ${((target - roundRate(m)) * 100).toFixed(
        2
      )} 百分點`,
      `少賺約 ${fmt$(gap)}`,
    ];
    if (slD && slD.valid > 0 && roundRate(slD.trueNetMargin) < slD.targetNetRate) {
      const gap = slD.targetNetRate * slD.rev - slD.net;
      add("warn", "官網", under(slD.trueNetMargin, slD.targetNetRate, gap), gap, {
        id: "shopline",
      });
    }
    if (spS && spS.validN > 0 && roundRate(spS.netMargin) < spS.targetNet) {
      const gap = spS.targetNet * spS.tG - spS.afterComm;
      add("warn", "蝦皮", under(spS.netMargin, spS.targetNet, gap), gap, { id: "shopee" });
    }

    /* 虧損單：紅色跟平台頁的「虧損 N 筆」一致；寫出金額，才看得出哪一條可以不理 */
    /* 缺成本的單算不出盈虧，不算進來，點進去的清單才會一樣多 */
    const slLoss = lossStat((slData?.orderList || []).filter((o) => !o.missCost).map((o) => o.net));
    if (slLoss.n > 0)
      add("error", "官網", lossText(slLoss), slLoss.sum, { id: "shopline", to: "loss" }, slLoss.n);
    const spLoss = lossStat(
      (spData?.orderList || []).filter((o) => !o.missCost).map((o) => o.finalNetProfit)
    );
    if (spLoss.n > 0)
      add("error", "蝦皮", lossText(spLoss), spLoss.sum, { id: "shopee", to: "loss" }, spLoss.n);
    if (slCancelUp(slCancel?.now, slCancel?.prev))
      add(
        "warn",
        "官網",
        [
          `取消變多：${slCancel.now.n} 筆佔 ${fmtP(slCancel.now.r)}，${
            slCancel.prev.m
          } 月 ${fmtP(slCancel.prev.r)}`,
          `沒成交 ${fmt$(slCancel.now.amt)}`,
        ],
        slCancel.now.amt,
        { id: "shopline" }
      );
    if (slD && slD.returnRate > 0.05)
      add(
        "warn",
        "官網",
        `退貨率 ${fmtP(slD.returnRate)}（${slD.returnCount} 筆），高於 5% 警戒線`,
        slD.returnRev
      );
    if (spS && spS.refundN > 0)
      add(
        "info",
        "蝦皮",
        `本期排除 ${spS.refundN} 筆退貨／退款訂單（${fmt$(spS.refundG)} 未計入營收）`,
        spS.refundG
      );
    /* 只算「本期有列沒凍結快照成本」的品項：已鎖月份的淨利用的是快照，
       改名後的舊鍵現值是 0 也不影響，以前照樣亮紅字、還跟平台頁矛盾（F21）。
       沒填成本會讓所有數字失真，排在最前面 */
    [
      ["官網", "shopline", slData?.matrixList, slCosts, slData?.orderList],
      ["蝦皮", "shopee", spData?.uniqueProducts, spCosts, spData?.orderList],
    ].forEach(([name, id, items, costs, orders]) => {
      /* 整期都鎖定了就不再提醒補成本（老闆 2026-09-03） */
      if (ordersLocked(orders, false)) return;
      const n = (items || []).filter(
        (p) =>
          p.soldQty > 0 &&
          p.unsnapped !== false &&
          (!costs[p.key] || Number(costs[p.key]) === 0)
      ).length;
      if (n > 0)
        add("error", name, `${n} 項商品沒填成本，淨利會算得偏高`, Number.MAX_SAFE_INTEGER, {
          id,
          to: "miss",
        });
    });
    /* 門市（現場零售）對門市統一目標；算不出成本的單、虧損單（六通路）、其他五通路的淨利 */
    {
      const r = posCh.find((c) => c.key === "retail");
      const rm = r && r.coveredRev > 0 ? r.coveredNet / r.coveredRev : null;
      if (rm !== null && roundRate(rm) < posTarget) {
        const gap = posTarget * r.coveredRev - r.coveredNet;
        add("warn", "現場零售", under(rm, posTarget, gap), gap, {
          id: "pos",
          to: "channels",
        });
      }
    }
    const posList = posData?.orderList || [];
    if (posS && posS.noCostCount > 0 && !ordersLocked(posList, true)) {
      /* 講清楚要補什麼：幾項商品沒填成本，還是整張單沒有商品明細 */
      const nItem = (posData?.matrixList || []).filter(
        (p) => p.soldQty > 0 && p.missRev !== undefined
      ).length;
      const nBare = posList.filter((o) => o.missCost && !o.items?.length).length;
      const why = [
        nItem ? `${nItem} 項商品沒填成本` : "",
        nBare ? `${nBare} 筆沒有商品明細` : "",
      ]
        .filter(Boolean)
        .join("、");
      add(
        roundRate(posS.coverage) < 0.6 ? "error" : "warn",
        /* posS 是六通路合計，不是「門市（現場零售）」那張卡（2026-11-03 稽核） */
        "門市六通路",
        `${why || "有商品算不出成本"}：${posS.noCostCount} 筆訂單（${fmt$(
          posS.noCostRev
        )}）只算營收、不算淨利，成本覆蓋率 ${fmtP(posS.coverage)}`,
        posS.noCostRev,
        /* 全部都是「沒有明細」的單，就沒有品項可以補成本 */
        posList.some((o) => o.missCost && o.items?.length)
          ? { id: "pos", to: "miss" }
          : null
      );
    }
    const posLossList = posList.filter((o) => !o.missCost && o.net < 0);
    if (posLossList.length > 0) {
      /* 門市頁的訂單表只列「勾選計入」的通路：有沒勾的就先講會少幾筆，不替他勾（勾選會改門市頁的數字） */
      const hid = posLossList.filter((o) => o.excludedCh).length;
      const st = lossStat(posLossList.map((o) => o.net));
      add(
        "error",
        "門市六通路",
        [
          lossText(st)[0] +
            (hid
              ? `；其中 ${hid} 筆的通路在門市頁沒勾選計入，${
                  hid === st.n ? "要先勾選才列得出來" : `點進去只列 ${st.n - hid} 筆`
                }`
              : ""),
          lossText(st)[1],
        ],
        st.sum,
        { id: "pos", to: hid === st.n ? "channels" : "loss" },
        st.n
      );
    }
    /* 其他五通路跟六通路表同一個目標：缺口夠大才列。經銷另外兩句照舊：
       虧損就說虧損（8 月經銷 −3.82% 以前被寫成「接近打平」）（F34）、低於 5% 說接近打平 */
    posCh.forEach((c) => {
      if (c.key === "retail" || !(c.coveredRev > 0)) return;
      const m = c.coveredNet / c.coveredRev;
      const gap = posTarget * c.coveredRev - c.coveredNet;
      const dealer = c.key === "dealer";
      const sales = `${c.orders} 筆 ${fmt$(c.rev)}`;
      /* 有虧損單就直接列那個通路的虧損單；沒有、或沒勾選計入的，到通路表去看 */
      const go =
        !c.excluded && c.lossCount > 0
          ? { id: "pos", to: "loss", q: c.label }
          : { id: "pos", to: "channels" };
      if (m < 0 && (dealer || gap >= CH_GAP_MIN))
        add(
          "error",
          c.label,
          [`整個通路虧損（淨利率 ${fmtP(m)}，${sales}）`, `虧 ${fmt$(-c.coveredNet)}`],
          -c.coveredNet,
          go
        );
      else if (dealer && m < 0.05)
        add(
          "warn",
          c.label,
          [`淨利率只有 ${fmtP(m)}（${sales}），接近打平`, `少賺約 ${fmt$(gap)}`],
          gap,
          go
        );
      else if (roundRate(m) < posTarget && gap >= CH_GAP_MIN)
        add("warn", c.label, under(m, posTarget, gap), gap, go);
    });
    /* 過完的月份還沒匯、還沒鎖：沒鎖的月份改成本或營業費時，淨利會跟著變。
       當月不提醒（本來就還沒鎖）；全部鎖好就沒有這幾條 */
    if (ym && ym < thisYm && !syncing) {
      const lists = { sl: slData?.orderList, sp: spData?.orderList, pos: posList };
      const mon = `${Number(sM)} 月`;
      const noFile = OV_PLATS.filter((p) => missing.some((x) => x.k === p.k));
      const open = OV_PLATS.filter(
        (p) =>
          !noFile.includes(p) &&
          lists[p.k]?.length &&
          !ordersLocked(lists[p.k], p.k === "pos")
      );
      /* 幾個平台同一件事併成一條，點了先到第一個 */
      const names = (l) => l.map((p) => p.name).join("、");
      if (noFile.length)
        add("info", names(noFile), `${mon}的報表還沒匯入`, 0, { id: noFile[0].id });
      if (open.length)
        add(
          "info",
          names(open),
          `${mon}還沒鎖定，之後改成本或營業費，${mon}的淨利也會跟著變`,
          0,
          { id: open[0].id }
        );
    }
    /* 月中 run-rate 預警：檢視「本月」且已過 7 日，用上月同期進度對比，
       落後 10% 以上提前示警，不必等月底才發現 */
    if (ym && ym === thisYm) {
      const now = new Date();
      /* 進度基準用「已匯入資料的最後一天」而非今天：
         報表是手動匯入的，晚幾天看不該被誤判為落後。
         三通路各自取匯入進度、只拿「本月已有資料的通路」來比，且分子分母同一組通路
         （門市通常月底才匯，若本月還沒匯就不納入比較，不會把 pace 壓到 0） */
      const lastOf = (src) => {
        let d0 = 0;
        Object.values(src || {}).forEach((o) => {
          const d = String(o.date || "");
          if (d.startsWith(ym)) {
            const dd = Number(d.substring(8, 10)) || 0;
            if (dd > d0) d0 = dd;
          }
        });
        return d0;
      };
      const prevYm = ymBack(ym, 1);
      /* 分子分母同一組平台、截在同一天（2026-09-23 盤查 F18）：以前分母截在最慢那個平台
         的匯入日，分子卻是各平台匯到哪天算到哪天，門市晚匯時 pace 被灌成 181%。
         上月沒資料的平台也不進比較（門市首月那種） */
      const plats = [
        { k: "sl", last: lastOf(slOrders) },
        { k: "sp", last: lastOf(spOrders) },
        { k: "pos", last: lastOf(posOrders) },
      ].filter(
        (p) => p.last > 0 && (monthlyByPlatform?.[p.k]?.[prevYm]?.rev || 0) > 0
      );
      const lastDay = plats.length ? Math.min(...plats.map((p) => p.last)) : 0;
      const effDay = Math.min(now.getDate(), lastDay);
      const prevDays = daysInYm(prevYm);
      const sumPlat = (mo, upto) =>
        plats.reduce(
          (s, p) => s + (sumDays(monthlyByPlatform?.[p.k]?.[mo], upto)?.rev || 0),
          0
        );
      const curRev = sumPlat(ym, effDay);
      /* 基期＝上月 1～同一天（上月較短就到月底），實際逐日加總而不是整月按天數折算 */
      const prevRev = sumPlat(prevYm, Math.min(effDay, prevDays));
      if (effDay >= 7 && prevRev > 0 && curRev > 0) {
        const pace = curRev / prevRev;
        if (pace < 0.9)
          add(
            "warn",
            "全公司",
            `本月營收進度僅為上月同期的 ${(pace * 100).toFixed(
              0
            )}%（依已匯入資料，截至 ${effDay} 日），留意月底達成`,
            prevRev - curRev
          );
        else if (pace >= 1.1)
          add(
            "info",
            "全公司",
            `本月營收進度為上月同期的 ${(pace * 100).toFixed(
              0
            )}%（截至 ${effDay} 日），超前上月步調`,
            curRev - prevRev
          );
      }
    }
    /* 影響金額大的在前（紅黃混排）：以前紅的一律在前，虧一千元會排在差七萬元前面；純通知的藍色放最後 */
    const rank = { error: 0, warn: 0, info: 1 };
    return list.sort((a, b) => rank[a.level] - rank[b.level] || b.amt - a.amt);
  }, [
    slCancel,
    posTarget,
    slD,
    spS,
    posS,
    posCh,
    posData,
    slData,
    spData,
    slCosts,
    spCosts,
    ym,
    thisYm,
    sM,
    syncing,
    missing,
    monthlyByPlatform,
    slOrders,
    spOrders,
    posOrders,
  ]);

  const lossAll = alerts.reduce(
    (t, a) => (a.lossN ? { n: t.n + a.lossN, sum: t.sum + a.amt } : t),
    { n: 0, sum: 0 }
  );
  const [alMore, setAlMore] = useState(false);

  /* 跟上月、去年比的時候，兩邊的平台不一樣就標出來：只匯了一部分平台會看成衰退、
     門市 2026-08 才上線會看成成長。只在那個比較真的有顯示時才標（老闆 2026-09-17 嫌字多） */
  const posCompareNote = useMemo(() => {
    if (!monthlyByPlatform || sY === "All" || sY === "Custom") return null;
    const has = (k, mo) => maxDayOf(monthlyByPlatform[k]?.[mo]) > 0;
    if (sM === "All") {
      /* 年視圖：兩年門市的月份數不同＝範圍不同（2026 門市只有 8 月起）（F20） */
      const prevY = String(Number(sY) - 1);
      const inY = (y) =>
        Object.keys(monthlyByPlatform.pos || {}).filter((k) => k.startsWith(y + "-")).length;
      const prevHas = Object.keys({ ...monthlyByPlatform.sl, ...monthlyByPlatform.sp }).some(
        (k) => k.startsWith(prevY + "-")
      );
      return prevHas && inY(sY) !== inY(prevY)
        ? `※ 門市今年有 ${inY(sY)} 個月、去年有 ${inY(prevY)} 個月的資料，比去年的範圍不一樣`
        : null;
    }
    const cur = `${sY}-${sM}`;
    /* 本期三個平台都還沒資料＝比較根本不顯示，不要單獨標一行（複審 B4） */
    if (!OV_PLATS.some(({ k }) => has(k, cur))) return null;
    const notes = [];
    [
      [ymBack(cur, 1), "比上月"],
      [ymBack(cur, 12), "比去年"],
    ].forEach(([base, word]) => {
      if (!OV_PLATS.some(({ k }) => has(k, base))) return;
      const names = (l) => l.map((p) => p.name).join("、");
      /* 兩個方向都要標：本期還沒匯、基期有；或本期有、基期沒有（F20） */
      const lack = OV_PLATS.filter(({ k }) => !has(k, cur) && has(k, base));
      const extra = OV_PLATS.filter(({ k }) => has(k, cur) && !has(k, base));
      if (lack.length) notes.push(`本期還沒有${names(lack)}的資料，${word}少算這一塊`);
      if (extra.length)
        notes.push(`${base.replace("-", "/")} 沒有${names(extra)}的資料，${word}多算這一塊`);
    });
    return notes.length ? `※ ${notes.join("；")}` : null;
  }, [monthlyByPlatform, sY, sM]);
  /* 當月已匯入到第幾天（三平台各自最後一天取最小）：跟上月、去年比同一天數（F17） */
  const curLastDay = useMemo(() => {
    const n = nowYM();
    const ym = `${n.y}-${n.m}`;
    const days = ["sl", "sp", "pos"]
      .map((k) => maxDayOf(monthlyByPlatform?.[k]?.[ym]))
      .filter((d) => d > 0);
    return days.length ? Math.min(...days) : 0;
  }, [monthlyByPlatform]);

  /* 月度趨勢：從選的那年最後一個有資料的月份往前 12 個月（以前只取當年，
     1 月只剩一根柱子），不受單月篩選影響；淨利線取自 allMonthly（已扣分潤）；
     自訂區間照選的範圍，不是整月就不畫淨利線 */
  const trendData = useMemo(() => {
    const byMonth = {};
    const passPeriod = (d) => {
      if (sY === "Custom") {
        if (range?.from && d < range.from) return false;
        if (range?.to && d > range.to) return false;
        return true;
      }
      if (sY && sY !== "All" && d.slice(0, 4) > sY) return false;
      return true;
    };
    Object.values(slOrders || {}).forEach((o) => {
      const cx =
        (o.status || "").includes("取消") || (o.status || "").includes("刪除");
      if (cx) return;
      /* 已退款金額：全額退視同取消、部分退以淨額入帳（與 slData／slMonthly 同口徑，F22） */
      const refunded = Number(o.refunded) || 0;
      if (refunded > 0 && (o.revenue || 0) - refunded <= 0) return;
      const d = String(o.date || "");
      if (!passPeriod(d)) return;
      const ym = d.substring(0, 7);
      if (!ym || ym.length < 7) return;
      if (!byMonth[ym])
        byMonth[ym] = { month: ym, slRev: 0, spRev: 0, posRev: 0, posOtherRev: 0 };
      byMonth[ym].slRev += (o.revenue || 0) - refunded;
    });
    Object.values(spOrders || {}).forEach((o) => {
      /* 與 spOrderFin 同一套退款判斷（部分退以留下的部分入帳），不再自己寫一份 */
      const rv = spRevenueOf(o);
      if (rv.isCanc || rv.isRef) return;
      const d = String(o.date || "");
      if (!passPeriod(d)) return;
      const ym = d.substring(0, 7);
      if (!ym || ym.length < 7) return;
      if (!byMonth[ym])
        byMonth[ym] = { month: ym, slRev: 0, spRev: 0, posRev: 0, posOtherRev: 0 };
      byMonth[ym].spRev += rv.gross;
    });
    /* 門市：取消／退款／測試單排除，六通路全算（與總覽口徑一致） */
    Object.values(posOrders || {}).forEach((o) => {
      const st = String(o.status || "");
      if (st.includes("取消") || st.includes("退款") || st.includes("已退")) return;
      const g = Number(o.revenue) || 0;
      if (g > 0 && g <= POS_TEST_MAX) return;
      const d = String(o.date || "");
      if (!passPeriod(d)) return;
      const ym = d.substring(0, 7);
      if (!ym || ym.length < 7) return;
      if (!byMonth[ym])
        byMonth[ym] = { month: ym, slRev: 0, spRev: 0, posRev: 0, posOtherRev: 0 };
      if (o.channel === "retail") byMonth[ym].posRev += g;
      /* 經銷自己一段：量最大、淨利率又低，混在「其他通路」裡看不出它佔多少 */
      else if (o.channel === "dealer")
        byMonth[ym].posDealerRev = (byMonth[ym].posDealerRev || 0) + g;
      else byMonth[ym].posOtherRev += g;
    });
    const all = Object.values(byMonth).sort((a, b) => a.month.localeCompare(b.month));
    const from = sY !== "Custom" && all.length ? ymBack(all[all.length - 1].month, 11) : "";
    return all
      .filter((d) => d.month >= from)
      .slice(-12)
      .map((d) => ({
        ...d,
        posRev: d.posRev || 0,
        posDealerRev: d.posDealerRev || 0,
        posOtherRev: d.posOtherRev || 0,
        label: d.month.substring(2).replace("-", "/"),
        total:
          d.slRev +
          d.spRev +
          (d.posRev || 0) +
          (d.posDealerRev || 0) +
          (d.posOtherRev || 0),
        /* 自訂區間不是整月才藏淨利線（FY＝整月照畫，2026-11-03 稽核） */
        net:
          sY === "Custom" && !isWholeMonthRange(range)
            ? undefined
            : allMonthly?.[d.month]?.net,
      }));
  }, [slOrders, spOrders, posOrders, sY, range, allMonthly]);
  const showNetLine = trendData.some((d) => d.net !== undefined);
  const axes = trendAxes(trendData);
  /* 標題旁的範圍：看舊年份或自訂區間時寫出起訖，免得以為是最近幾個月 */
  const trendRange = !trendData.length
    ? ""
    : sY === "All" || sY === nowYM().y
    ? `最近 ${trendData.length} 個月`
    : `${trendData[0].month.replace("-", "/")}–${trendData[
        trendData.length - 1
      ].month.replace("-", "/")}`;
  /* 目前看的月份在圖上標淡灰底（那個月沒資料就不標） */
  const trendCur = trendData.find((d) => d.month === ym);
  /* 門市資料從哪個月開始有：前面的月份沒有匯，不寫會看成那個月突然長大 */
  const posFrom = (() => {
    const i = trendData.findIndex((d) => d.posRev + d.posDealerRev + d.posOtherRev > 0);
    return i > 0 ? trendData[i] : null;
  })();

  /* 兩平台品名格式完全不同（官網商品名 vs 蝦皮 SEO 標題），9 個月一次都沒對上，
     以前用品名合併畫成「a + b = total」的雙色條，每列都有一邊是 0；
     滿額贈（售價 0）還被算成銷量排上第 1 名。改成：只算有售價的件數、各平台各自一列
     （之後有 itemId↔官網品名對照表再恢復合併）（2026-09-23 盤查 C01） */
  const crossProductRank = useMemo(() => {
    const rows = [];
    /* 平均賣不到 10 元的是補單用的 1 元賣場，不是商品（跟門市測試單同一條線）；
       毛利只在有填成本時給，沒填的排毛利時沉到最後 */
    const push = (p, sl, name) => {
      const q = p.paidQty || 0;
      if (!(q > 0) || p.totalRevenue / q <= POS_TEST_MAX) return;
      rows.push({
        key: (sl ? "sl|" : "sp|") + p.key,
        name,
        option: p.option,
        qty: q,
        gp:
          p.missRev === undefined && p.totalCost > 0 ? p.totalRevenue - p.totalCost : null,
        sl,
      });
    };
    (slData?.matrixList || []).forEach((p) => push(p, true, p.name));
    (spData?.uniqueProducts || []).forEach((p) =>
      push(p, false, String(p.name || "").replace(/^【天下第一好茶】\s*/, ""))
    );
    return rows
      .sort((a, b) =>
        rankBy === "gp" ? (b.gp ?? -Infinity) - (a.gp ?? -Infinity) || b.qty - a.qty : b.qty - a.qty
      )
      .slice(0, 8);
  }, [slData, spData, rankBy]);

  if (!hasAny) {
    return (
      <div
        className="f0"
        style={{
          minHeight: 400,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "column",
          gap: 14,
          background: "var(--s1)",
          border: "1px solid var(--s3)",
          borderRadius: 16,
        }}
      >
        <BarChart3 size={40} color="var(--s4)" />
        <div style={{ fontSize: 15, fontWeight: 700, color: "var(--t3)" }}>
          {/* 雲端還在下載時不是「沒資料」，不要叫人上傳（2026-11-03 稽核） */}
          {syncing ? offline || "雲端資料載入中…" : "尚無任何資料"}
        </div>
        {!syncing && (
          <div style={{ fontSize: 12, color: "var(--t3)" }}>
            請到官網、蝦皮或門市頁匯入報表
          </div>
        )}
      </div>
    );
  }

  /* 綠＝達目標 12；黃＝成長油門帶 10–12；紅＝跌破 10。
     10–12 這段不是警戒是刻意留的空間：2 個百分點 ≈ 84 萬/年，用來加碼投放
     （老闆 2026-09-03 拍板，9 月起執行；淨利 10% 是地板不是目標） */
  /* bg／bd 用現成的 -dim／-bdr token：以前寫 `${c}15`（var(--up)15）是無效 CSS，
     膠囊一直沒有底色與外框（F48）。沒有任何營收＝尚無資料，不是虧損（F35） */
  const overallStatus =
    totalRev === 0
      ? { label: "尚無資料", c: "var(--t3)", bg: "var(--s2)", bd: "var(--s3)" }
      : missing.length
      ? /* 有平台還沒匯，淨利率是半套的，不拿去判斷達不達標 */
        { label: "資料未齊", c: "var(--t3)", bg: "var(--s2)", bd: "var(--s3)" }
      : roundRate(totalNetMargin) >= OVERALL_TARGET
      ? { label: "整體達標", c: "var(--up)", bg: "var(--up-dim)", bd: "var(--up-bdr)" }
      : roundRate(totalNetMargin) >= OVERALL_RED
      ? { label: "有賺，但未達目標 12%", c: "var(--wn)", bg: "var(--wn-dim)", bd: "var(--wn-bdr)" }
      : totalNetMargin > 0
      ? { label: "跌破紅線 10%", c: "var(--dn)", bg: "var(--dn-dim)", bd: "var(--dn-bdr)" }
      : { label: "整體虧損", c: "var(--dn)", bg: "var(--dn-dim)", bd: "var(--dn-bdr)" };

  /* 全通路營收圓餅（老闆 2026-09-05 要的）：八片＝官網／蝦皮／門市現場零售＋門市其他五通路
     各自一片一色（09-05 第二版，原本合成一片灰的「門市其他」拆開）。片序＝進度條與圖例序，
     色由 posChColor 統一。名稱、佔比、金額都在旁邊的圖例，圓環外不再重複；片與片之間留 2px 底色縫 */
  const pieData = [
    { l: "官網", c: greenC, op: 1, v: slD?.rev || 0 },
    { l: "蝦皮", c: spC, op: 0.85, v: spS?.tG || 0 },
    { l: "現場零售", c: posC, op: 0.9, v: posRetail?.rev || 0 },
    ...posOthers.map((c) => ({ l: c.label, c: chColor(c), op: 1, v: c.rev || 0 })),
  ].filter((d) => d.v > 0);
  const pieW = narrow ? 220 : mid ? 160 : 200;
  const pieH = narrow ? 196 : pieW;
  const pieIR = narrow ? 66 : mid ? 52 : 68;
  const pieOR = narrow ? 94 : mid ? 75 : 97;
  const pieCW = narrow ? 124 : mid ? 100 : 126;

  /* 「需要注意」的清單：電腦在主卡下面自己一張卡；手機放進主卡、排在圓環前面，先列三條 */
  const alertRows = (list) => (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {list.map((a, i) => {
              const col =
                a.level === "error"
                  ? "var(--dn)"
                  : a.level === "warn"
                  ? "var(--wn)"
                  : "var(--t3)";
              /* 有對應清單的整條可以點（以前看到「有虧損單」還要自己翻頁去找） */
              const Row = a.go ? "button" : "div";
              return (
                <Row
                  key={i}
                  className={a.big ? "al-r big" : "al-r"}
                  {...(a.go
                    ? {
                        type: "button",
                        onClick: () => onNavigate(a.go.id, a.go.to, { q: a.go.q || "" }),
                      }
                    : {})}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 10,
                    padding: "10px 14px",
                    background: "var(--s2)",
                    border: `1px solid var(--s3)`,
                    borderRadius: 10,
                    borderLeft: `3px solid ${col}`,
                    ...(a.go ? { width: "100%", textAlign: "left", cursor: "pointer" } : {}),
                  }}
                >
                  <div
                    className="al-p"
                    style={{
                      fontSize: 10,
                      fontWeight: 800,
                      color: col,
                      /* 白底＋細框：以前灰底（s3）上的橘字只有 4.1:1 */
                      background: "var(--s1)",
                      border: "1px solid var(--s3)",
                      padding: "1px 7px",
                      borderRadius: 4,
                      flexShrink: 0,
                      marginTop: 1,
                    }}
                  >
                    {a.platform}
                  </div>
                  <div
                    className="al-m"
                    style={{
                      fontSize: 12,
                      color: "var(--t2)",
                      fontWeight: 500,
                      lineHeight: 1.5,
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {/* 短括號（金額）整段一起換行，不從中間拆開 */}
                    {a.msg.split(/(（[^（）]{1,16}）)/).map((s, j) =>
                      j % 2 ? (
                        <span key={j} style={{ whiteSpace: "nowrap" }}>
                          {s}
                        </span>
                      ) : (
                        (s.match(/[^，；]+[，；]?|[，；]/g) || []).map((x, n) =>
                          x.length > 16 ? (
                            x
                          ) : (
                            <span key={j + "-" + n} style={{ whiteSpace: "nowrap" }}>
                              {x}
                            </span>
                          )
                        )
                      )
                    )}
                  </div>
                  {a.big && (
                    <b className="al-b" style={{ fontSize: 12, color: col, lineHeight: 1.5 }}>
                      {a.big}
                    </b>
                  )}
                  {a.go && (
                    <span
                      className="al-g"
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        color: "var(--t3)",
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                        lineHeight: 1.5,
                      }}
                    >
                      <span className="al-gt">看明細 </span>→
                    </span>
                  )}
                </Row>
              );
            })}
          </div>
  );

  /* 三平台報表各匯到哪一天，也能在這裡匯入；手機沒有報表檔，不顯示 */
  const impRow = (
    <div
      className="imp-ov"
      style={{ fontSize: 12 }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        imp.drop(e.dataTransfer.files);
      }}
    >
      <span>
        {impSame
          ? `三平台報表都匯到 ${impDay(imp.last.sl)}`
          : `報表匯到 ${OV_PLATS.map(
              ({ k, name }) =>
                `${name} ${imp.last[k] ? impDay(imp.last[k]) : "還沒匯"}`
            ).join("・")}`}
      </span>
      <Btn
        onClick={imp.pick}
        disabled={imp.busy}
        title="三平台報表可以一起選，也可以拖到這裡"
        style={{ fontSize: 11, padding: "5px 12px" }}
      >
        <FileSpreadsheet size={12} /> {imp.busy ? "讀取中…" : "匯入報表"}
      </Btn>
    </div>
  );

  /* 這個期間沒有營收：說清楚是還沒匯、還是單子都取消了，並給按鈕去最近有資料的月份
     （只給按鈕、不自動跳月份，老闆 2026-09-03 裁示） */
  const lastYm = Object.keys(allMonthly || {})
    .filter((k) => allMonthly[k].rev > 0)
    .sort()
    .pop();
  const emptyMsg = () => {
    if (syncing) return offline || "雲端資料載入中…";
    const name =
      ym && sY === nowYM().y
        ? `${Number(sM)} 月`
        : periodLabel + (periodLabel.endsWith("年") ? "" : " ");
    const only =
      ym &&
      [slOrders, spOrders, posOrders].some((src) =>
        Object.values(src || {}).some((o) => String(o.date || "").startsWith(ym))
      );
    return only
      ? `${name}只有取消或退款的訂單，沒有營收可以算`
      : missing.length
      ? `${name}還沒匯入報表`
      : `${name}沒有資料`;
  };

  return (
    <div className="ov-root" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {totalRev === 0 && (
        <div
          className="f0"
          style={{
            background: "var(--wn-dim)",
            border: "1px solid var(--wn-bdr)",
            borderRadius: 14,
            padding: "14px 20px",
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 10,
          }}
        >
          <AlertTriangle size={16} color="var(--wn)" />
          <div
            style={{
              fontSize: 12,
              color: "var(--t1)",
              fontWeight: 600,
              lineHeight: 1.6,
            }}
          >
            {emptyMsg()}
          </div>
          {!syncing && lastYm && lastYm !== ym && (
            <Btn onClick={() => onPickMonth(lastYm)}>看 {lastYm.replace("-", "/")} →</Btn>
          )}
          {!syncing && (
            <div className="m-hide" style={{ marginLeft: "auto" }}>
              {impRow}
            </div>
          )}
        </div>
      )}
      {/* ── 老闆月報 Hero ── 沒有營收時整塊不畫，免得滿版的 $0 和 — */}
      {totalRev > 0 && (
      <div
        className="f1"
        style={{
          background: "var(--s1)",
          border: "1px solid var(--s3)",
          borderRadius: 16,
          overflow: "hidden",
          position: "relative",
        }}
      >
        <div
          style={{
            height: 3,
            background: `linear-gradient(90deg, ${greenC}, ${spC}, ${posC})`,
          }}
        />
        <div style={{ padding: "28px 36px" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              marginBottom: 20,
              flexWrap: "wrap",
            }}
          >
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "5px 14px",
                borderRadius: 99,
                background: overallStatus.bg,
                border: `1px solid ${overallStatus.bd}`,
                fontSize: 12,
                fontWeight: 700,
                color: overallStatus.c,
              }}
            >
              <div
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 99,
                  background: overallStatus.c,
                }}
              />
              {overallStatus.label}
            </div>
            <span style={{ fontSize: 12, color: "var(--t3)", fontWeight: 600 }}>
              {periodLabel} 跨平台合計
              {missing.length > 0 && `（還沒匯：${missing.map((p) => p.name).join("、")}）`}
              {ym && lockedPlats === OV_PLATS.length ? "・已鎖定" : ""}
            </span>
            {impRow}
            {alerts.length > 0 && (
              <Tag
                v={lossAll.n > 0 ? "bad" : "warn"}
                className="ov-jump"
                style={{ cursor: "pointer", marginLeft: "auto" }}
                onClick={() => scrollToSec("sec-alert", 0)}
              >
                <AlertTriangle size={12} />
                <span>
                  {alerts.length} 件要注意
                  {lossAll.n > 0 ? `，虧損訂單 ${lossAll.n} 筆共 ${fmt$(lossAll.sum)}` : ""} ↓
                </span>
              </Tag>
            )}
          </div>

          <div
            className="hero-row"
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 40,
              alignItems: "flex-end",
              marginBottom: 28,
            }}
          >
            <div className="hx-l">
              <div
                className="hx-k"
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--t3)",
                  marginBottom: 6,
                  letterSpacing: "0.08em",
                  textTransform: "uppercase",
                }}
              >
                合計淨利
              </div>
              <div
                className="hero-num-md"
                style={{
                  lineHeight: 1,
                  fontWeight: 700,
                  letterSpacing: "-0.04em",
                  fontFamily: mono,
                  color: totalNet >= 0 ? "var(--t1)" : "var(--dn)",
                }}
              >
                {fmt$(totalNet)}
              </div>
              <div className="m-rev">
                <span>本期營收</span>
                <b>{fmt$(totalRev)}</b>
              </div>
              <div className="hx-t" style={{ fontSize: 12, color: "var(--t3)", marginTop: 8 }}>
                {/* 營收是第二重要的數字，字放大、用深色（字級在 CSS 的 .ov-rev） */}
                <span className="m-hide">
                  合計營收{" "}
                  <b
                    className="ov-rev"
                    style={{ fontSize: 16, fontFamily: mono, color: "var(--t1)" }}
                  >
                    {fmt$(totalRev)}
                  </b>
                </span>
                {posS && posS.noCostCount > 0
                  ? `（門市 ${posS.noCostCount} 筆算不出成本，計營收不計淨利）`
                  : ""}
              </div>
              {/* 全通路開票率（老闆 2026-09-15 要的）：分子＝真的有課到稅的營收。
                  三個平台的判斷不同，所以括號裡把各自的數字攤開，免得只看一個總數會誤會：
                  官網＝免稅／零稅率／待開立的單不算；蝦皮＝平台一律開立所以 100%；門市＝只算有發票的單。
                  這個分子與淨利裡扣的稅同一個口徑，看得到的開票率就是實際被課稅的比例。 */}
              {totalRev > 0 && (
                <Fold id="inv" title="全通路開票率" sub={fmtP(invoiceRate)}>
                <div
                  className="ov-inv"
                  style={{ fontSize: 12, color: "var(--t3)", marginTop: 4 }}
                  title="開票率＝有課到稅的營收 ÷ 合計營收。官網：發票稅別「免稅／零稅率」或發票狀態「待開立」不計；蝦皮：平台一律開立；門市：只算有發票號碼／統編／備註註明的單。"
                >
                  全通路開票率{" "}
                  <b style={{ fontFamily: mono, color: "var(--t2)" }}>
                    {fmtP(invoiceRate)}
                  </b>
                  {"（開票營收 "}
                  {fmt$(totalInvoiceRev)}
                  {"）"}
                  <span style={{ marginLeft: 8 }}>
                    官網 {slD?.rev > 0 ? fmtP(slInvRate) : "—"}・蝦皮{" "}
                    {/* 這個比率是六個通路合起來的，不是「門市（現場零售）」那張卡 */}
                    {spS?.tG > 0 ? "100.00%" : "—"}・門市六通路{" "}
                    {posS?.rev > 0 ? fmtP(posInvRate) : "—"}
                  </span>
                </div>
                </Fold>
              )}
              <PeriodCompare
                monthly={allMonthly}
                sY={sY}
                sM={sM}
                partialDay={curLastDay}
                /* 蝦皮這個月還沒匯時，下面那行已經會說 */
                noNote={isMissing("sp")}
              />
              {posCompareNote && (
                <div className="ov-cmpn" style={{ fontSize: 10, color: "var(--wn)", marginTop: 4 }}>
                  {posCompareNote}
                </div>
              )}
              {narrow && alerts.length > 0 && (
                <div id="sec-alert" className="ov-al-m">
                  <div className="ov-al-t">
                    <AlertTriangle size={18} color="var(--wn)" /> 需要注意 {alerts.length} 件
                    {lossAll.n > 0 && (
                      <span>
                        虧損 {lossAll.n} 筆共 {fmt$(lossAll.sum)}
                      </span>
                    )}
                  </div>
                  {alertRows(alMore ? alerts : alerts.slice(0, 3))}
                  {alerts.length > 3 && (
                    <button type="button" className="ov-al-b" onClick={() => setAlMore((v) => !v)}>
                      {alMore
                        ? "收起"
                        : `再看 ${alerts.length - 3} 件${
                            alerts[3].big ? `（${alerts[3].platform}${alerts[3].big}…）` : ""
                          }`}
                      {alMore ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="ov-k ov-k1">
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--t3)",
                  marginBottom: 6,
                }}
              >
                綜合淨利率
              </div>
              <div
                className="hero-pct-md"
                style={{
                  fontWeight: 700,
                  fontFamily: mono,
                  lineHeight: 1,
                  color: missing.length
                    ? "var(--t1)"
                    : roundRate(totalNetMargin) >= OVERALL_TARGET
                      ? "var(--up)"
                      : roundRate(totalNetMargin) >= OVERALL_RED
                      ? "var(--wn)"
                      : "var(--dn)",
                }}
              >
                {fmtP(totalNetMargin)}
              </div>
              {/* 目標寫在數字下面，跟右邊的營業費率一樣是三行，兩個大數字才會對齊 */}
              <div
                style={{
                  fontSize: 10,
                  fontWeight: 600,
                  marginTop: 6,
                  color: missing.length ? "var(--t3)" : overallStatus.c,
                }}
              >
                {missing.length
                  ? "資料到齊再跟目標 12% 比"
                  : roundRate(totalNetMargin) >= OVERALL_TARGET
                  ? `比目標 12% 高 ${(
                      (roundRate(totalNetMargin) - OVERALL_TARGET) *
                      100
                    ).toFixed(2)} 百分點`
                  : `比目標 12% 差 ${(
                      (OVERALL_TARGET - roundRate(totalNetMargin)) *
                      100
                    ).toFixed(2)} 百分點`}
                {prevNet !== null && (
                  <div className="m-hide" style={{ color: "var(--t3)", fontWeight: 600 }}>
                    {Number(ymBack(ym, 1).slice(5))} 月 {fmtP(prevNet)}
                  </div>
                )}
              </div>
            </div>
            <div className="ov-k ov-k2">
              <div
                title="依各月快照％營收加權（含廣告）"
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--t3)",
                  marginBottom: 6,
                }}
              >
                平均營業費率
              </div>
              <div
                className="hero-pct-md"
                style={{
                  fontWeight: 700,
                  fontFamily: mono,
                  lineHeight: 1,
                  /* OPEX 治理線（老闆自己的 SOP）：年度預算目標 30%、FY2026 可接受帶 33%
                     （員旅 80 萬＋年終 1 個月＝營收 2.9%，硬 30% 今年數學上不可達）、
                     活動月安全上限 35%（中秋、年節這種要加碼投放的月份）、>35% 才需檢討。
                     注意：費用低不等於好——營收沒成長時的低費用是警訊不是成績 */
                  color:
                    totalRev === 0
                      ? "var(--t2)"
                      : opexBandOf(totalOpexRate) === 0
                      ? "var(--up)"
                      : "var(--wn)",
                }}
              >
                {fmtP(totalOpexRate)}
              </div>
              {totalRev > 0 && (
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    marginTop: 6,
                    color:
                      opexBandOf(totalOpexRate) === 0
                        ? "var(--up)"
                        : "var(--wn)",
                  }}
                >
                  {
                    [
                      "✓ 在目標 30% 內",
                      "在可接受範圍 30–33%",
                      "⚠ 33–35% 活動月可接受",
                      "⚠ 超過 35%，需檢討",
                    ][opexBandOf(totalOpexRate)]
                  }
                  {prevOpex !== null && (
                    <div style={{ color: "var(--t3)", fontWeight: 600 }}>
                      {Number(ymBack(ym, 1).slice(5))} 月 {fmtP(prevOpex)}
                    </div>
                  )}
                </div>
              )}
            </div>
            {/* 全通路營收圓餅：放 Hero 列右側空位（老闆 2026-09-05 指定），圖例放在圓環旁邊；手機圖例在圓環下面 */}
            {pieData.length > 0 && (
              <div className="pie-w">
              <div
                className="pie-box"
                style={{
                  position: "relative",
                  width: pieW,
                  height: pieH,
                  flex: "0 0 auto",
                }}
                role="img"
                aria-label={`全通路營收佔比：${pieData
                  .map((d) => `${d.l} ${((d.v / totalRev) * 100).toFixed(1)}%`)
                  .join("、")}`}
              >
                <RPieChart width={pieW} height={pieH}>
                  <Pie
                    data={pieData}
                    dataKey="v"
                    nameKey="l"
                    cx="50%"
                    cy="50%"
                    innerRadius={pieIR}
                    outerRadius={pieOR}
                    paddingAngle={1.5}
                    stroke="var(--s1)"
                    strokeWidth={2}
                    isAnimationActive={false}
                  >
                    {pieData.map((d) => (
                      <Cell key={d.l} fill={d.c} fillOpacity={d.op} />
                    ))}
                  </Pie>
                  <RTooltip
                    content={({ active, payload }) => {
                      if (!active || !payload?.length) return null;
                      const d = payload[0].payload;
                      return (
                        <div
                          style={{
                            background: "var(--s1)",
                            border: "1px solid var(--s3)",
                            borderRadius: 10,
                            padding: "10px 14px",
                            boxShadow: "0 4px 20px rgba(0,0,0,0.12)",
                            minWidth: 170,
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 14,
                              fontSize: 12,
                              fontWeight: 700,
                              color: "var(--t1)",
                            }}
                          >
                            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <span
                                style={{
                                  width: 8,
                                  height: 8,
                                  borderRadius: 2,
                                  background: d.c,
                                  opacity: d.op,
                                  flex: "0 0 auto",
                                }}
                              />
                              {d.l}
                            </span>
                            <span style={{ fontFamily: mono }}>
                              {fmt$(d.v)} ·{" "}
                              {totalRev > 0 ? `${((d.v / totalRev) * 100).toFixed(1)}%` : "—"}
                            </span>
                          </div>
                        </div>
                      );
                    }}
                  />
                </RPieChart>
                {/* 環中心：合計營收（位置由圓餅尺寸算，手機縮圖也對得準） */}
                <div
                  style={{
                    position: "absolute",
                    left: pieW / 2 - pieCW / 2,
                    top: pieH / 2 - (mid ? 20 : 23),
                    width: pieCW,
                    textAlign: "center",
                    pointerEvents: "none",
                  }}
                >
                  <div style={{ fontSize: 10, color: "var(--t3)", fontWeight: 700 }}>營收合計</div>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      fontFamily: mono,
                      color: "var(--t1)",
                      letterSpacing: "-0.02em",
                    }}
                  >
                    {fmt$(totalRev)}
                  </div>
                </div>
              </div>
            {/* 圖例：官網／蝦皮／門市（現場零售）／經銷／電話／Omnichat／合作／企業 ＝ 8 項全列，
                沒營收也列；色＝圓餅、進度條同一張表 */}
            <div
              className="ch-legend"
            >
              {[
                { l: "官網", c: greenC, op: 1, v: slD?.rev || 0 },
                { l: "蝦皮", c: spC, op: 0.85, v: spS?.tG || 0 },
                { l: "現場零售", c: posC, op: 0.9, v: posRetail?.rev || 0 },
                ...posOthers.map((c) => ({
                  l: c.label,
                  c: chColor(c),
                  op: 1,
                  v: c.rev,
                })),
              ].map((p) => {
                const share = totalRev > 0 ? p.v / totalRev : 0;
                const empty = p.v <= 0;
                return (
                  <div
                    key={p.l}
                    style={{ fontSize: 11, fontWeight: 600 }}
                  >
                    {/* 沒營收的通路：只淡掉色塊，字改灰（t3）但看得清楚。以前整項 opacity 0.55，
                        通路名只剩 2.5:1、「0.0%」1.7:1（門市還沒資料的 1–7 月整排都是，
                        2026-11-12 正式站逐月回放才量到） */}
                    <div
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        background: p.c,
                        opacity: empty ? p.op * 0.45 : p.op,
                      }}
                    />
                    <span style={{ color: empty ? "var(--t3)" : "var(--t2)" }}>
                      {p.l}
                    </span>
                    {/* 佔比用中性字：平台色只留在前面的色塊（蝦皮橘紅當字像虧損、
                        企業天藍／電話青綠當小字只有 3.3–3.7:1，老闆 2026-11-12 裁示） */}
                    <span style={{ fontFamily: mono, color: empty ? "var(--t3)" : "var(--t1)" }}>
                      {(share * 100).toFixed(1)}%
                    </span>
                    {/* 金額在手機隱藏（.lg-amt）：下面各平台卡片與通路卡片都看得到 */}
                    <span className="lg-amt" style={{ fontFamily: mono, color: empty ? "var(--t4)" : "var(--t3)" }}>
                      {empty ? "—" : fmt$(p.v)}
                    </span>
                  </div>
                );
              })}
            </div>
              </div>
            )}
          </div>

          <div className={posOthers.length ? "gcmp n4" : "gcmp"}>
            {[
              {
                label: "官網",
                color: greenC,
                rev: slD?.rev || 0,
                net: slD?.net || 0,
                margin: slD?.trueNetMargin || 0,
                target: slD ? slD.targetNetRate : 0.15,
                orders: slD?.valid || 0,
                opexRate:
                  slD && slD.rev > 0 ? slD.opExpTotal / slD.rev : 0,
                aov: slD && slD.valid > 0 ? slD.rev / slD.valid : 0,
                /* 本期 0 筆＝沒資料，淨利率顯示「—」不上紅字（F35，跟下方六通路表同一個判準） */
                empty: !slD || slD.valid === 0,
                id: "shopline",
                k: "sl",
              },
              {
                label: "蝦皮",
                color: spC,
                rev: spS?.tG || 0,
                net: spS?.afterComm || 0,
                margin: spS?.netMargin || 0,
                target: spS ? spS.targetNet : 0.1,
                orders: spS?.validN || 0,
                opexRate: spS && spS.tG > 0 ? spS.tOp / spS.tG : 0,
                aov: spS?.avgAOV || 0,
                empty: !spS || spS.validN === 0,
                id: "shopee",
                k: "sp",
              },
              {
                label: "現場零售",
                color: posC,
                rev: posRetail?.rev || 0,
                net: posRetail?.coveredNet || 0,
                margin: chNet(posRetail),
                target: posTarget,
                orders: posRetail?.orders || 0,
                opexRate:
                  posRetail && posRetail.rev > 0 ? posRetail.op / posRetail.rev : 0,
                aov:
                  posRetail && posRetail.orders > 0
                    ? posRetail.rev / posRetail.orders
                    : 0,
                note:
                  posRetail && posRetail.noCostCount > 0
                    ? `${posRetail.noCostCount} 筆算不出成本未計淨利`
                    : null,
                empty: !posRetail || !(posRetail.coveredRev > 0),
                id: "pos",
                k: "pos",
                /* 這張只算現場零售，直接到門市頁的通路表，不是整個門市的頁首 */
                to: "channels",
              },
            ].map((p, i) => {
              /* 這個平台本期一筆單都沒有：數字寫「—」，不要寫成 $0、0.00% */
              const none = p.orders === 0;
              const prev = prevRate(p.k);
              const diff = prev === null || p.empty ? null : roundRate(p.margin) - prev.r;
              return (
              <React.Fragment key={p.id}>
                {i > 0 && <div className="gcmp-div" />}
                <div className={p.k === "pos" && posOthers.length ? "gcmp-c m-hide" : "gcmp-c"}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginBottom: 12,
                    }}
                  >
                    <div
                      style={{ display: "flex", alignItems: "center", gap: 6 }}
                    >
                      <div
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: 2,
                          background: p.color,
                        }}
                      />
                      <span
                        style={{
                          fontSize: 13,
                          fontWeight: 700,
                          color: "var(--t1)",
                        }}
                      >
                        {p.label}
                      </span>
                    </div>
                    <button
                      className="go-btn"
                      onClick={() => onNavigate(p.id, p.to)}
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        color: "var(--t2)",
                        background: "transparent",
                        border: `1px solid ${p.color}44`,
                        borderRadius: 6,
                        padding: "4px 10px",
                        cursor: "pointer",
                      }}
                    >
                      詳細分析 →
                    </button>
                  </div>
                  <div
                    className="gk"
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr",
                      gap: 8,
                    }}
                  >
                    {[
                      {
                        l: "淨利",
                        v: none && p.net === 0 ? "—" : fmt$(p.net),
                        /* 金額：賺＝一般字、虧＝紅（跟上方「合計淨利」同一套）；
                           達不達標看旁邊的淨利率 */
                        c: p.net >= 0 ? undefined : "var(--dn)",
                      },
                      {
                        l: "淨利率",
                        v: p.empty ? "—" : fmtP(p.margin),
                        /* 三段狀態色：達標＝綠、未達標但仍賺＝黃、虧損＝紅（跟上方綜合淨利率、
                           下方六通路表同一套）。以前達標用平台色，蝦皮的橘紅看起來像虧損
                           （老闆 2026-11-12 裁示改狀態色，平台色只留在色塊） */
                        c: p.empty
                          ? "var(--t4)"
                          : roundRate(p.margin) >= p.target
                          ? "var(--up)"
                          : p.margin > 0
                          ? "var(--wn)"
                          : "var(--dn)",
                        sub: none
                          ? isMissing(p.k)
                            ? "還沒匯入"
                            : "沒有資料"
                          : p.empty
                          ? undefined
                          : roundRate(p.margin) >= p.target
                            ? `比目標 ${+(p.target * 100).toFixed(2)}% 高 ${(
                                (roundRate(p.margin) - p.target) *
                                100
                              ).toFixed(2)} 百分點`
                            : `比目標 ${+(p.target * 100).toFixed(2)}% 差 ${(
                                (p.target - roundRate(p.margin)) *
                                100
                              ).toFixed(2)} 百分點`,
                      },
                      { l: "營收", v: none ? "—" : fmt$(p.rev), sub: p.note || undefined },
                      { l: "訂單數", v: none ? "—" : `${p.orders} 筆` },
                      /* 單一月份：三個平台的營業費率都一樣（上面主卡已經有），
                         這格改放跟上月比；整年、歷年、自訂區間照舊放營業費率 */
                      showPrev
                        ? {
                            l: "淨利率比上月",
                            v:
                              diff === null
                                ? "—"
                                : `${diff > 0 ? "+" : ""}${(diff * 100).toFixed(2)}`,
                            unit: diff === null ? "" : "百分點",
                            c:
                              diff === null || diff === 0
                                ? "var(--t2)"
                                : diff > 0
                                ? "var(--up)"
                                : "var(--wn)",
                            sub:
                              prev === null
                                ? "上月沒有資料"
                                : `${Number(ymBack(ym, 1).slice(5))} 月${
                                    prev.cut ? "同期" : ""
                                  } ${fmtP(prev.r)}${prev.noComm ? "（未扣分潤）" : ""}`,
                            subC: "var(--t3)",
                          }
                        : {
                        l: "營業費率",
                        v: none ? "—" : fmtP(p.opexRate),
                        /* 門檻與總覽同一組：30 目標／33 可接受帶／35 活動月上限 */
                        c:
                          p.rev === 0
                            ? "var(--t2)"
                            : opexBandOf(p.opexRate) === 0
                            ? "var(--up)"
                            : "var(--wn)",
                      },
                      { l: "客單價", v: none ? "—" : fmt$(p.aov) },
                    ].map((k, j) => (
                      <div
                        key={j}
                        style={{
                          background: "var(--s2)",
                          borderRadius: 8,
                          padding: "10px 12px",
                        }}
                      >
                        <div
                          style={{
                            fontSize: 10,
                            color: "var(--t3)",
                            fontWeight: 600,
                            marginBottom: 3,
                          }}
                        >
                          {k.l}
                        </div>
                        <div
                          style={{
                            fontFamily: mono,
                            fontSize: 13,
                            fontWeight: 700,
                            color: k.c || "var(--t1)",
                          }}
                        >
                          {k.v}
                          {k.unit ? (
                            <span style={{ fontSize: 11, fontWeight: 600, marginLeft: 4 }}>
                              {k.unit}
                            </span>
                          ) : null}
                        </div>
                        {k.sub && (
                          <div
                            style={{
                              fontSize: 10,
                              color: k.subC || k.c || "var(--t3)",
                              marginTop: 2,
                              fontWeight: 600,
                            }}
                          >
                            {k.sub}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </React.Fragment>
              );
            })}
            {posOthers.length > 0 && (
              <>
                <div className="gcmp-div" />
                <div className="gcmp-c m-hide">
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginBottom: 12,
                    }}
                  >
                    <span style={{ fontSize: 13, fontWeight: 700, color: "var(--t1)" }}>
                      門市其他五通路
                    </span>
                    <button
                      className="go-btn"
                      onClick={() => onNavigate("pos", "channels")}
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        color: "var(--t2)",
                        background: "transparent",
                        border: `1px solid ${posC}44`,
                        borderRadius: 6,
                        padding: "4px 10px",
                        cursor: "pointer",
                      }}
                    >
                      詳細分析 →
                    </button>
                  </div>
                  <div className="gk" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    {[
                      ["淨利", othNet, othCov > 0 ? fmt$(othNet) : "—", othNet < 0 ? "var(--dn)" : "var(--t1)"],
                      [
                        "淨利率",
                        othNet,
                        othCov > 0 ? fmtP(othNet / othCov) : "—",
                        othCov > 0 ? posNetColor(othNet / othCov, posTarget) : "var(--t4)",
                      ],
                    ].map(([l, , v, c]) => (
                      <div key={l} style={{ background: "var(--s2)", borderRadius: 8, padding: "10px 12px" }}>
                        <div style={{ fontSize: 10, color: "var(--t3)", fontWeight: 600, marginBottom: 3 }}>{l}</div>
                        <div style={{ fontFamily: mono, fontSize: 13, fontWeight: 700, color: c }}>{v}</div>
                      </div>
                    ))}
                  </div>
                  <div className="oth">
                    {posOthers.map((c) => {
                      const has = c.coveredRev > 0;
                      return (
                        <div key={c.key} style={{ fontSize: 12 }}>
                          <i style={{ background: chColor(c), opacity: c.orders ? 1 : 0.45 }} />
                          <span style={{ color: c.orders ? "var(--t2)" : "var(--t3)" }}>{c.label}</span>
                          <b style={{ color: has ? (c.coveredNet < 0 ? "var(--dn)" : "var(--t1)") : "var(--t3)" }}>
                            {has ? fmt$(c.coveredNet) : c.orders ? "缺成本" : "無單"}
                          </b>
                          <b style={{ color: has ? posNetColor(chNet(c), posTarget) : "var(--t4)" }}>
                            {has ? fmtP(chNet(c)) : "—"}
                          </b>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
      )}

      {/* ── 異常警示 ── */}
      {totalRev > 0 && alerts.length > 0 && !narrow && (
        <div
          id="sec-alert"
          className="f2 ov-alert"
          style={{
            background: "var(--s1)",
            border: "1px solid var(--s3)",
            borderRadius: 16,
            padding: 24,
          }}
        >
          <div
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: "var(--t2)",
              marginBottom: 12,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <AlertTriangle size={14} color="var(--wn)" /> 需要注意
            <span style={{ fontSize: 11, fontWeight: 500, color: "var(--t3)" }}>
              淨利率沒到目標、虧損的單，影響金額大的在前
            </span>
          </div>
          {alertRows(alerts)}
        </div>
      )}

      {/* ── 月度趨勢 ── */}
      {trendData.length >= 1 && (
        <div
          className="f3 ov-trend"
          style={{
            background: "var(--s1)",
            border: "1px solid var(--s3)",
            borderRadius: 16,
            padding: 24,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: "var(--t2)",
              marginBottom: 4,
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
            }}
          >
            <TrendingUp size={14} color="var(--t3)" /> 月度營收與淨利趨勢
            {/* 手機點柱子是看提示框，不換月份 */}
            <span style={{ fontSize: 11, fontWeight: 500, color: "var(--t3)" }}>
              {trendRange}
              {posFrom ? `・${Number(posFrom.month.slice(5))} 月起含門市` : ""}
              {narrow ? "" : "・點柱子換月份"}
            </span>
          </div>
          <div
            className="trend-legend"
            style={{
              fontSize: 11,
              color: "var(--t3)",
              marginBottom: 16,
              display: "flex",
              flexWrap: "wrap",
              gap: "4px 16px",
            }}
          >
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <span
                style={{
                  display: "inline-block",
                  width: 8,
                  height: 3,
                  borderRadius: 2,
                  background: greenC,
                }}
              />
              官網
            </span>
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <span
                style={{
                  display: "inline-block",
                  width: 8,
                  height: 3,
                  borderRadius: 2,
                  background: spC,
                }}
              />
              蝦皮
            </span>
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <span
                style={{
                  display: "inline-block",
                  width: 8,
                  height: 3,
                  borderRadius: 2,
                  background: posC,
                }}
              />
              現場零售
            </span>
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <span
                style={{
                  display: "inline-block",
                  width: 8,
                  height: 3,
                  borderRadius: 2,
                  background: posChColor.dealer,
                }}
              />
              經銷·老客價
            </span>
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              <span
                style={{
                  display: "inline-block",
                  width: 8,
                  height: 3,
                  borderRadius: 2,
                  background: posC,
                  opacity: 0.45,
                }}
              />
              門市其他通路
            </span>
            {showNetLine && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <span
                  style={{
                    display: "inline-block",
                    width: 8,
                    height: 3,
                    borderRadius: 2,
                    background: "var(--t1)",
                  }}
                />
                淨利（看右邊刻度）
              </span>
            )}
          </div>
          {/* 跟「需要注意」並排時，圖跟著那張卡一起長高，下面不留空 */}
          <div style={{ flex: "1 1 auto", height: narrow ? 230 : mid ? 236 : 300 }}>
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={trendData}
                margin={{ top: 10, right: showNetLine ? 0 : 16, left: -8, bottom: 4 }}
                /* 電腦上點柱子就換到那個月（手機點一下是看提示框） */
                onClick={
                  narrow
                    ? undefined
                    : (st) => {
                        const d = trendData[st?.activeTooltipIndex];
                        if (d && d.month !== ym) onPickMonth(d.month);
                      }
                }
                style={narrow ? undefined : { cursor: "pointer" }}
              >
                <CartesianGrid
                  strokeDasharray="3 3"
                  stroke={gridC}
                  vertical={false}
                />
                <XAxis
                  dataKey="label"
                  /* 直立螢幕 12 個月以內逐月都印；不寫的話，視窗從主螢幕拖到直立螢幕會漏印幾個月 */
                  interval={mid && trendData.length <= 12 ? 0 : "preserveEnd"}
                  /* 手機的圖窄（左右都有刻度），「26/01」會黏在一起，只寫月份 */
                  tickFormatter={(v) => (narrow ? `${Number(String(v).slice(-2))}月` : v)}
                  tick={{
                    fontSize: mid ? 13 : 14,
                    fill: "var(--t3)",
                    fontFamily: mono,
                    fontWeight: 600,
                  }}
                  axisLine={{ stroke: gridC }}
                  tickLine={false}
                  dy={4}
                />
                <YAxis
                  tick={{ fontSize: mid ? 13 : 14, fill: "var(--t3)", fontFamily: mono }}
                  axisLine={false}
                  tickLine={false}
                  domain={[axes.rev[0], axes.rev[axes.rev.length - 1]]}
                  ticks={axes.rev}
                  interval={0}
                  /* 單位用「萬」：以前是 3200k，要自己換算才知道是 320 萬（2026-11-12 掃描）；
                     0 以下是留給虧損月的淨利線，營收這邊不印字 */
                  tickFormatter={(v) => (v < 0 ? "" : fmtWan(v))}
                />
                {/* 淨利另用右邊的刻度：跟營收同一條軸時貼在最底下，高低看不出來 */}
                {showNetLine && (
                  <YAxis
                    yAxisId="net"
                    orientation="right"
                    width={mid || narrow ? 46 : 52}
                    tick={{ fontSize: mid ? 13 : 14, fill: "var(--t3)", fontFamily: mono }}
                    axisLine={false}
                    tickLine={false}
                    domain={[axes.net[0], axes.net[axes.net.length - 1]]}
                    ticks={axes.net}
                    interval={0}
                    tickFormatter={fmtWan}
                  />
                )}
                {posFrom && (
                  <ReferenceLine
                    x={posFrom.label}
                    stroke="var(--t4)"
                    strokeDasharray="4 4"
                    position="start"
                  />
                )}
                {trendCur && (
                  <ReferenceArea
                    x1={trendCur.label}
                    x2={trendCur.label}
                    fill="var(--t3)"
                    fillOpacity={0.12}
                    strokeOpacity={0}
                  />
                )}
                <RTooltip
                  /* 柱子最寬 32，提示框離中線 24 才不會壓到正在看的那根 */
                  offset={24}
                  content={({ active, payload, label }) => {
                    if (!active || !payload?.length) return null;
                    /* 那個月沒有的通路（門市 7 月以前）不列「0.0% $0」 */
                    const bars = payload.filter((e) => e.dataKey !== "net" && e.value);
                    const netE = payload.find((e) => e.dataKey === "net");
                    const total = bars.reduce((s, e) => s + (e.value || 0), 0);
                    return (
                      <div
                        className="tt-box"
                        style={{
                          background: "var(--s1)",
                          border: "1px solid var(--s3)",
                          borderRadius: 10,
                          padding: "10px 14px",
                          boxShadow: "0 4px 20px rgba(0,0,0,0.12)",
                          minWidth: 180,
                        }}
                      >
                        <div
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            color: "var(--t3)",
                            marginBottom: 8,
                            fontFamily: mono,
                          }}
                        >
                          {label}
                        </div>
                        {bars.map((e, i) => {
                          /* 手機提示框窄，百分比那格收起來（m-hide），只留名稱與金額 */
                          const pct =
                            total > 0
                              ? (((e.value || 0) / total) * 100).toFixed(1)
                              : "0.0";
                          return (
                            <div
                              key={i}
                              className="tt-row"
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 8,
                                padding: "3px 0",
                              }}
                            >
                              <div
                                style={{
                                  width: 8,
                                  height: 8,
                                  borderRadius: 2,
                                  /* 跟柱子同一個濃淡，紫色兩段才分得出來 */
                                  background: e.color,
                                  opacity: e.opacity ?? 1,
                                  flexShrink: 0,
                                }}
                              />
                              <span
                                style={{
                                  fontSize: 11,
                                  color: "var(--t2)",
                                  fontWeight: 600,
                                  minWidth: 52,
                                }}
                              >
                                {/* 提示框窄：寫短一點才不會壓到柱子 */}
                                {e.name}
                              </span>
                              <span
                                className="m-hide tt-pct"
                                style={{
                                  fontSize: 10,
                                  fontWeight: 700,
                                  color: "var(--t2)",
                                  fontFamily: mono,
                                  background: "var(--s3)",
                                  padding: "1px 6px",
                                  borderRadius: 4,
                                  width: 46, /* 電腦版字大，寬度由 .tt-pct 接手 */
                                  textAlign: "center",
                                }}
                              >
                                {pct}%
                              </span>
                              <span
                                style={{
                                  fontSize: 12,
                                  fontWeight: 800,
                                  color: "var(--t1)",
                                  fontFamily: mono,
                                  textAlign: "right",
                                  flex: 1,
                                }}
                              >
                                {fmt$(e.value)}
                              </span>
                            </div>
                          );
                        })}
                        <div
                          style={{
                            borderTop: "1px solid var(--s3)",
                            marginTop: 8,
                            paddingTop: 6,
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                          }}
                        >
                          <span
                            style={{
                              fontSize: 10,
                              color: "var(--t3)",
                              fontWeight: 600,
                            }}
                          >
                            合計營收
                          </span>
                          <span
                            style={{
                              fontSize: 13,
                              fontWeight: 800,
                              fontFamily: mono,
                              color: "var(--t1)",
                            }}
                          >
                            {fmt$(total)}
                          </span>
                        </div>
                        {netE && netE.value !== undefined && (
                          <div
                            style={{
                              marginTop: 4,
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                            }}
                          >
                            <span
                              style={{
                                fontSize: 10,
                                color: "var(--t3)",
                                fontWeight: 600,
                              }}
                            >
                              淨利
                            </span>
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 800,
                                fontFamily: mono,
                                color: netE.value >= 0 ? "var(--t1)" : "var(--dn)",
                              }}
                            >
                              {fmt$(netE.value)}
                            </span>
                          </div>
                        )}
                        {netE && netE.value !== undefined && total > 0 && (
                          <div
                            style={{
                              marginTop: 4,
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                            }}
                          >
                            <span style={{ fontSize: 10, color: "var(--t3)", fontWeight: 600 }}>
                              淨利率
                            </span>
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 800,
                                fontFamily: mono,
                                color: netE.value >= 0 ? "var(--t1)" : "var(--dn)",
                              }}
                            >
                              {fmtP(netE.value / total)}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  }}
                />
                <Bar
                  isAnimationActive={false}
                  dataKey="slRev"
                  name="官網"
                  fill={greenC}
                  opacity={0.85}
                  radius={[0, 0, 0, 0]}
                  maxBarSize={32}
                  stackId="a"
                />
                <Bar
                  isAnimationActive={false}
                  dataKey="spRev"
                  name="蝦皮"
                  fill={spC}
                  opacity={0.85}
                  radius={[0, 0, 0, 0]}
                  maxBarSize={32}
                  stackId="a"
                />
                <Bar
                  isAnimationActive={false}
                  dataKey="posRev"
                  name="現場零售"
                  fill={posC}
                  opacity={0.9}
                  radius={[0, 0, 0, 0]}
                  maxBarSize={32}
                  stackId="a"
                />
                <Bar
                  isAnimationActive={false}
                  dataKey="posDealerRev"
                  name="經銷·老客價"
                  fill={posChColor.dealer}
                  opacity={0.9}
                  radius={[0, 0, 0, 0]}
                  maxBarSize={32}
                  stackId="a"
                />
                <Bar
                  isAnimationActive={false}
                  dataKey="posOtherRev"
                  name="門市其他通路"
                  fill={posC}
                  opacity={0.45}
                  radius={[3, 3, 0, 0]}
                  maxBarSize={32}
                  stackId="a"
                />
                {/* 淨利線改深灰（金色讓給經銷），底下墊一條卡片底色的粗線，壓在柱子上也看得清楚 */}
                {showNetLine && (
                  <Line
                    yAxisId="net"
                    type="linear"
                    dataKey="net"
                    stroke="var(--s1)"
                    strokeWidth={4}
                    dot={false}
                    activeDot={false}
                    tooltipType="none"
                    isAnimationActive={false}
                    connectNulls
                  />
                )}
                {showNetLine && (
                  <Line
                    yAxisId="net"
                    type="linear"
                    dataKey="net"
                    name="淨利"
                    stroke="var(--t1)"
                    strokeWidth={2}
                    dot={{ r: 3, fill: "var(--t1)", strokeWidth: 0 }}
                    activeDot={{ r: 5 }}
                    isAnimationActive={false}
                    connectNulls
                  />
                )}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* ── 門市六通路一覽（老闆 2026-08-18：總覽要一眼看到六個通路；沒單的也列 0） ── */}
      {totalRev > 0 && posS && (
        <div
          className="f2 ov-six"
          style={{
            background: "var(--s1)",
            border: "1px solid var(--s3)",
            borderRadius: 16,
            padding: 24,
          }}
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 10,
              marginBottom: 12,
            }}
          >
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: "var(--t2)",
                display: "flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <div
                style={{ width: 8, height: 8, borderRadius: 2, background: posC }}
              />
              <span
                title={`門市無平台抽成；毛利率／淨利率只算成本齊全的單；稅只課有開發票的單。淨利率綠＝達門市目標 ${fmtP(
                  posTarget
                )}（六通路同一把尺）。灰色通路＝本期還沒有訂單。`}
              >
                門市六通路 · {periodLabel}
              </span>
            </div>
            <span className="ov6-sum" style={{ fontSize: 11, color: "var(--t3)" }}>
              {isMissing("pos") ? (
                "還沒匯入報表"
              ) : (
                <>
                  <span>合計淨利 {posS.coveredRev > 0 ? fmt$(posS.net) : "—"}</span>
                  <span>
                    淨利率 {posS.coveredRev > 0 ? fmtP(posS.netMargin) : "—"}
                    {posS.coveredRev > 0 && roundRate(posS.netMargin) < posTarget && (
                      <b style={{ color: posNetColor(posS.netMargin, posTarget), fontWeight: 600 }}>
                        （比目標 {+(posTarget * 100).toFixed(2)}% 差{" "}
                        {((posTarget - roundRate(posS.netMargin)) * 100).toFixed(2)} 百分點）
                      </b>
                    )}
                  </span>
                  <span>營收 {fmt$(posS.rev)}</span>
                  <span>{posS.orders} 筆</span>
                  {posS.noCostCount > 0 && <span>{posS.noCostCount} 筆算不出成本未計淨利</span>}
                </>
              )}
            </span>
            <button
              className="go-btn"
              onClick={() => onNavigate("pos")}
              style={{
                marginLeft: "auto",
                fontSize: 10,
                fontWeight: 700,
                color: "var(--t2)",
                background: "transparent",
                border: `1px solid ${posC}44`,
                borderRadius: 6,
                padding: "4px 10px",
                cursor: "pointer",
              }}
            >
              詳細分析 →
            </button>
          </div>
          <div style={{ overflowX: "auto" }}>
            {/* tb-ov：窄的時候收幾欄（CSS 用第幾欄認，加欄或換順序要一起改） */}
            <table
              className="tb-ov"
              style={{ width: "100%", borderCollapse: "collapse", minWidth: 640 }}
            >
              <thead>
                <tr>
                  {[
                    ["通路", "left"],
                    ["營收", "right"],
                    ["淨利", "right"],
                    /* 佔比改用全公司當分母（老闆 2026-09-03：「佔門市」怪怪的）——
                       六通路只是都走 POS 記帳，不是一個事業體；Omnichat 佔門市 45%
                       這種數字會誤導。總覽本來就把它們當各自獨立的通路看 */
                    ["佔全公司", "right"],
                    ["訂單數", "right"],
                    ["客單價", "right"],
                    ["毛利率", "right"],
                    ["淨利率", "right"],
                    ["開票", "right"],
                  ].map(([h, al]) => (
                    <th
                      key={h}
                      style={{
                        padding: "8px 10px",
                        fontSize: 10,
                        fontWeight: 700,
                        color: "var(--t3)",
                        textAlign: al,
                        borderBottom: "1px solid var(--s3)",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {posCh.map((c) => {
                  const empty = c.orders === 0;
                  const gm = c.coveredRev > 0 ? c.coveredGp / c.coveredRev : null;
                  const nm = c.coveredRev > 0 ? c.coveredNet / c.coveredRev : null;
                  const share = totalRev > 0 ? c.rev / totalRev : 0;
                  const cellR = {
                    padding: "9px 10px",
                    fontSize: 12,
                    fontFamily: mono,
                    textAlign: "right",
                    borderBottom: "1px solid var(--s3)",
                    color: empty ? "var(--t4)" : "var(--t2)",
                    whiteSpace: "nowrap",
                  };
                  return (
                    /* 沒單的通路列：通路名與「0」用灰字（t3），「—」維持最淺的 t4；
                       不再整列 opacity 0.55（通路名只剩 1.7:1，幾乎看不到） */
                    <React.Fragment key={c.key}>
                    <tr
                      {...tapRow(tapCh, openCh === c.key, () =>
                        setOpenCh((p) => (p === c.key ? null : c.key))
                      )}
                    >
                      <td
                        style={{
                          ...cellR,
                          textAlign: "left",
                          fontFamily: "inherit",
                          fontWeight: empty ? 500 : 700,
                          color: empty ? "var(--t3)" : "var(--t1)",
                          minWidth: 150,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span>{c.label}</span>
                          <ChevronDown
                            className={openCh === c.key ? "m-chev on" : "m-chev"}
                            size={18}
                          />
                          {c.key === "dealer" && !empty && (
                            <span
                              style={{
                                fontSize: 10,
                                padding: "1px 5px",
                                borderRadius: 4,
                                border: `1px solid ${posTextC}55`,
                                color: posTextC,
                                fontWeight: 700,
                                whiteSpace: "nowrap",
                              }}
                            >
                              老闆關係單
                            </span>
                          )}
                        </div>
                        {/* 營收比較條：長度相對最大通路，不是絕對佔比 */}
                        <div
                          style={{
                            height: 4,
                            borderRadius: 99,
                            background: "var(--s3)",
                            marginTop: 5,
                            overflow: "hidden",
                            maxWidth: 160,
                          }}
                        >
                          <div
                            style={{
                              width: `${
                                posChMax > 0 ? (c.rev / posChMax) * 100 : 0
                              }%`,
                              height: "100%",
                              /* 跟圓餅、圖例、通路卡同一張色表 */
                              background: chColor(c),
                            }}
                          />
                        </div>
                      </td>
                      <td style={{ ...cellR, fontWeight: empty ? 400 : 700 }}>
                        {empty ? "—" : fmt$(c.rev)}
                      </td>
                      {/* 只看淨利率不知道實際賺多少：經銷率低但量大，金額反而最多 */}
                      <td
                        style={
                          c.coveredRev > 0
                            ? {
                                ...cellR,
                                fontWeight: 700,
                                color: c.coveredNet < 0 ? "var(--dn)" : "var(--t2)",
                              }
                            : { ...cellR, color: "var(--t4)" }
                        }
                      >
                        {c.coveredRev > 0 ? fmt$(c.coveredNet) : "—"}
                      </td>
                      <td style={cellR}>{empty ? "—" : fmtP(share)}</td>
                      <td style={empty ? { ...cellR, color: "var(--t3)" } : cellR}>
                        {empty ? "0" : c.orders}
                      </td>
                      <td style={cellR}>{empty ? "—" : fmt$(c.rev / c.orders)}</td>
                      <td
                        style={{
                          ...cellR,
                          fontWeight: 700,
                          color: gm === null ? "var(--t4)" : posGmColor(gm),
                        }}
                      >
                        {gm === null ? "—" : fmtP(gm)}
                      </td>
                      <td
                        style={{
                          ...cellR,
                          fontWeight: 700,
                          color: nm === null ? "var(--t4)" : posNetColor(nm, posTarget),
                        }}
                      >
                        {nm === null ? "—" : fmtP(nm)}
                        {!empty && c.noCostCount > 0 && (
                          <span
                            style={{ fontSize: 10, color: "var(--wn)", marginLeft: 4 }}
                            title={`${c.noCostCount} 筆算不出成本，未計入此通路淨利率`}
                          >
                            缺{c.noCostCount}
                          </span>
                        )}
                      </td>
                      <td style={cellR}>
                        {empty || c.rev === 0 ? "—" : fmtP(c.invoiceRev / c.rev)}
                      </td>
                    </tr>
                    {tapCh && openCh === c.key && (
                      <RowMore
                        span={9}
                        items={[
                          /* 手機表上列的是淨利，營收放這裡；平板反過來 */
                          narrow
                            ? ["營收", empty ? "—" : fmt$(c.rev)]
                            : ["淨利", c.coveredRev > 0 ? fmt$(c.coveredNet) : "—"],
                          ["毛利率", gm === null ? "—" : fmtP(gm)],
                          ["訂單數", `${c.orders} 筆`],
                          ["客單價", empty ? "—" : fmt$(c.rev / c.orders)],
                          ["佔全公司", empty ? "—" : fmtP(share)],
                          [
                            "開票",
                            empty || c.rev === 0 ? "—" : fmtP(c.invoiceRev / c.rev),
                          ],
                          ...(c.key === "retail" && nm !== null && prevRate("pos")
                            ? [["上月淨利率", fmtP(prevRate("pos").r)]]
                            : []),
                        ]}
                      />
                    )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── 跨平台商品排行 ── */}
      {crossProductRank.length > 0 && (
        <div
          className="f4"
          style={{
            background: "var(--s1)",
            border: "1px solid var(--s3)",
            borderRadius: 16,
            padding: 24,
          }}
        >
          <Fold id="rank" title="官網／蝦皮 熱銷排行" sub="前 8 名">
          <div
            className="mf-dup"
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: "var(--t2)",
              display: "flex",
              alignItems: "center",
              gap: 6,
              marginBottom: 4,
            }}
          >
            <Package size={14} color="var(--t3)" /> 官網／蝦皮 熱銷排行
          </div>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "6px 10px",
              marginBottom: 16,
            }}
          >
            <span style={{ fontSize: 11, color: "var(--t3)", flex: "1 1 220px" }}>
              官網與蝦皮一起排，同一款茶在兩邊各算一列；不含門市與贈品
            </span>
            {/* 賣最多件的常是提袋、茶罐這種小東西，換成毛利看哪幾支真的在賺錢 */}
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {[
                ["qty", "照件數"],
                ["gp", "照毛利"],
              ].map(([k, l]) => (
                <Btn
                  key={k}
                  v={rankBy === k ? "primary" : "default"}
                  aria-pressed={rankBy === k}
                  onClick={() => setRankBy(k)}
                >
                  {l}
                </Btn>
              ))}
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {crossProductRank.map((p, i) => {
              const maxTotal = Number(crossProductRank[0][rankBy]) || 1;
              const barC = p.sl ? greenC : spC;
              return (
                <div
                  key={p.key}
                  style={{ display: "flex", alignItems: "center", gap: 12 }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      fontWeight: 700,
                      color: "var(--t3)",
                      fontFamily: mono,
                      width: 16,
                      textAlign: "right",
                      flexShrink: 0,
                    }}
                  >
                    {i + 1}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      className="rank-n"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: "var(--t1)",
                        marginBottom: 5,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                      title={`${p.name}${p.option ? `（${p.option}）` : ""}`}
                    >
                      {/* 平台用色塊標，字用中性色（跟上面三平台卡的標題同一種做法） */}
                      <span
                        style={{
                          display: "inline-block",
                          width: 7,
                          height: 7,
                          borderRadius: 2,
                          background: barC,
                          opacity: p.sl ? 1 : 0.8,
                          marginRight: 5,
                        }}
                      />
                      <span style={{ color: "var(--t2)", fontWeight: 700, marginRight: 6 }}>
                        {p.sl ? "官網" : "蝦皮"}
                      </span>
                      {p.name}
                      {p.option && p.option !== "標準規格" ? (
                        <span style={{ color: "var(--t3)", fontWeight: 500 }}>
                          {" "}
                          · {p.option}
                        </span>
                      ) : null}
                    </div>
                    <div
                      style={{
                        height: 7,
                        borderRadius: 99,
                        background: barC,
                        opacity: p.sl ? 1 : 0.8,
                        width: `${Math.max(0, (p[rankBy] || 0) / maxTotal) * 100}%`,
                      }}
                    />
                  </div>
                  {/* 兩格各自固定寬，左邊的長條才能互相比；手機只留正在排的那一格 */}
                  {[
                    ["qty", `${p.qty} 件`, 58],
                    ["gp", p.gp === null ? "成本未填" : `毛利 ${fmt$(p.gp)}`, narrow ? 104 : 120],
                  ]
                    .filter(([k]) => !narrow || k === rankBy)
                    .map(([k, txt, w]) => (
                      <div
                        key={k}
                        style={{
                          fontSize: 11,
                          fontFamily: mono,
                          flexShrink: 0,
                          color:
                            k === "gp" && p.gp < 0
                              ? "var(--dn)"
                              : k === rankBy
                              ? "var(--t1)"
                              : "var(--t3)",
                          fontWeight: k === rankBy ? 700 : 600,
                          minWidth: narrow && k === "qty" ? 44 : w,
                          textAlign: "right",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {txt}
                      </div>
                    ))}
                </div>
              );
            })}
          </div>
          </Fold>
        </div>
      )}
    </div>
  );
}

/* ─── Monthly Expense Panel（分潤等按月費用）─────────────────── */
function MonthlyExpensePanel({
  title,
  icon,
  color = "var(--purple)",
  values,
  onUpdate,
  onBad,
  onCleared,
  selYear,
  selMonth,
  range,
  hint,
}) {
  const key = commKey(selYear, selMonth);
  const isAggregated =
    selMonth === "All" || selYear === "All" || selYear === "Custom";
  const aggregatedVal = useMemo(
    () =>
      isAggregated ? periodExpense(values, selYear, selMonth, range) : null,
    [values, selYear, selMonth, range, isAggregated]
  );

  const [local, setLocal] = useState(String(values[key] ?? ""));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    /* 輸入中不被遠端同步覆蓋草稿（與 CostInput/FpInput 同一套防呆） */
    if (!focused) setLocal(String(values[key] ?? ""));
  }, [key, values, focused]);
  const escRef = useRef(false);
  /* 點進來那一刻是哪個月、框裡是什麼：匯入完會自動換月份，數字要存回原本那個月 */
  const startRef = useRef(null);
  const handleBlur = (e) => {
    setFocused(false);
    const at = startRef.current?.key ?? key;
    const cur = values[at] ?? "";
    const back = () => setLocal(String(values[key] ?? ""));
    if (escRef.current) {
      escRef.current = false;
      return back();
    }
    if (startRef.current && local === startRef.current.text) return back();
    /* 負數會讓淨利變多而且看不出來，退回原值；沒改就不送；清空＝刪掉這個月的分潤 */
    const t = String(local).trim();
    const n = t === "" ? "" : Number(t);
    if (e?.target?.validity?.badInput) return back();
    if (t !== "" && !(n >= 0)) {
      onBad?.();
      return back();
    }
    if (String(n) === String(cur)) return back();
    if (onUpdate(at, n) === false) return back();
    if (n === "") onCleared?.(at, cur);
  };
  const hasVal =
    values[key] !== undefined && values[key] !== "" && Number(values[key]) > 0;
  const label =
    selYear === "Custom"
      ? "自訂區間"
      : selYear === "All"
      ? "歷年"
      : selMonth === "All"
      ? `${selYear} 年`
      : `${selYear}/${selMonth}`;

  return (
    <div
      style={{
        background: "var(--s1)",
        border: "1px solid var(--s3)",
        borderRadius: 14,
        padding: 16,
      }}
    >
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          color: "var(--t3)",
          display: "flex",
          alignItems: "center",
          gap: 6,
          marginBottom: 10,
        }}
      >
        {icon} {title}
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 8,
        }}
      >
        <span
          style={{
            fontFamily: mono,
            fontSize: 11,
            fontWeight: 700,
            color,
            background: "var(--s2)",
            border: "1px solid var(--s3)",
            padding: "3px 8px",
            borderRadius: 5,
          }}
        >
          {label}
        </span>
        {!isAggregated && hasVal && (
          <button
            onClick={() => {
              const old = values[key];
              if (onUpdate(key, "") === false) return;
              setLocal("");
              onCleared?.(key, old);
            }}
            aria-label={`清除此期間${title}`}
            style={{
              border: "none",
              background: "none",
              color: "var(--t3)",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              padding: 0,
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>
      {isAggregated ? (
        <div
          style={{
            background: "var(--s2)",
            borderRadius: 8,
            padding: "10px 12px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span style={{ fontSize: 10, color: "var(--t3)", fontWeight: 600 }}>
            各月合計
          </span>
          <span
            style={{
              fontFamily: mono,
              fontSize: 15,
              fontWeight: 700,
              color: aggregatedVal > 0 ? color : "var(--t3)",
            }}
          >
            {fmt$(aggregatedVal)}
          </span>
        </div>
      ) : (
        <div style={{ position: "relative" }}>
          <span
            style={{
              position: "absolute",
              left: 10,
              top: "50%",
              transform: "translateY(-50%)",
              fontSize: 10,
              fontWeight: 700,
              color: "var(--t3)",
              fontFamily: mono,
              pointerEvents: "none",
            }}
          >
            NT$
          </span>
          <input
            type="number"
            min="0"
            value={local}
            placeholder="0"
            aria-label={`此期間${title}`}
            onChange={(e) => setLocal(e.target.value)}
            /* 滾輪不改數字（同 CostInput） */
            onWheel={(e) => e.currentTarget.blur()}
            onFocus={() => {
              setFocused(true);
              startRef.current = { key, text: local };
            }}
            onBlur={handleBlur}
            /* Enter 就存、Esc 還原（以前按 Enter 沒反應，直接關分頁就不見） */
            onKeyDown={(e) => {
              if (e.key === "Escape") escRef.current = true;
              if (e.key === "Enter") e.preventDefault();
              if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
            }}
            style={{
              ...inp,
              width: "100%",
              textAlign: "right",
              paddingLeft: 36,
              borderColor: focused ? color : "var(--s3)",
            }}
          />
        </div>
      )}
      <p
        style={{
          fontSize: 10,
          color: "var(--t3)",
          marginTop: 6,
          lineHeight: 1.6,
        }}
      >
        {isAggregated
          ? selYear === "Custom"
            ? "自訂區間以整月合計；要編輯請於上方年份選單改選單一月份"
            : "各月合計；要編輯請於上方選單改選單一月份"
          : hint}
      </p>
    </div>
  );
}

/* 費率參數解析：快照有值用快照、否則用側欄現值。三個 OrderFin 共用同一條規則，
   免得日後改快照語意只改到其中一個。回傳百分比數值（要小數自己 /100） */
const fpPct = (ofp, fp, k) =>
  (ofp?.[k] != null ? Number(ofp[k]) : parseFloat(fp?.[k])) || 0;

/* ─── 單筆訂單損益計算（畫面與月度彙總共用，勿分岔） ─────────── */
const slOrderFin = (order, fp, costsMap) => {
  const ofp = order.snapshotFeeParams;
  /* 系統服務費（SHOPLINE 官網營收 1%）不逐單扣：帳上記在 6550 軟體使用費「系統流量維護費」
     （晚 2 個月扣），營業費 % 已經含這筆，逐單再扣＝重複（老闆 2026-11-02「照你建議」，
     跟「廣告費已含在營業費 % 內」同一個規矩）。舊快照裡的 platformFeeRate 一併不讀 */
  const oer = fpPct(ofp, fp, "opExpense") / 100;
  const dtr = fpPct(ofp, fp, "tax") / 100;
  /* 金流／物流：查表命中才用表值；比不到不再無聲套預設——回傳 payKnown/dlvKnown 讓明細標 ⚠ */
  const prHit = slPayRate(
    order.paymentMethod,
    order.date,
    slOverseas(order.deliveryMethod)
  );
  const payKnown = prHit !== null;
  const pr = prHit || { rate: 0.022, flat: 0 };
  const pf = order.revenue * pr.rate + pr.flat;
  let sc2;
  let dlvKnown = true;
  /* 順豐先算（見 SL_SF_FREE_COST）：付運費記客付、免運記帳單平均。
     其餘海外免運單（EMS／FedEx，運費收入 0）：運費成本照老闆 2026-09-23 裁示維持記 0，
     但回傳 intlFreeShip 讓明細與匯入標 ⚠（實際有付運費，淨利會偏高） */
  let intlFreeShip = false;
  let sfFreeEst = false;
  const sf = slSfCost(order.deliveryMethod, order.shippingIncome);
  if (sf) {
    sc2 = sf.cost;
    sfFreeEst = sf.free;
    dlvKnown = sf.known;
  } else if (slIntl(order.deliveryMethod)) {
    sc2 = numOrZero(order.shippingIncome);
    if (!(sc2 > 0)) intlFreeShip = true;
  } else {
    const hit = slShipRate(order.deliveryMethod);
    if (hit !== null) sc2 = hit;
    else {
      sc2 = SL_SHIP_FALLBACK;
      dlvKnown = false;
    }
  }
  let oc = 0;
  /* 有品項沒填成本：只給訂單表標「未填」用，金額照舊算（跟門市的 missCost 同一個判法） */
  let missCost = false;
  (order.items || []).forEach((item) => {
    const has =
      Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
      item.snapshotCost !== null;
    const cv = has
      ? Number(item.snapshotCost) || 0
      : Number(costsMap[item.key]) || 0;
    if (!has && !(cv > 0)) missCost = true;
    oc += cv * item.qty;
  });
  const cm = order.revenue - oc - pf - sc2;
  const tax = order.isTaxExempt ? 0 : order.revenue * dtr;
  const opx = order.revenue * oer;
  return { pf, sc2, oc, cm, tax, opx, net: cm - opx - tax, payKnown, dlvKnown, intlFreeShip, sfFreeEst, missCost };
};
/* 官網一張單的每一行實收：結帳價×數量 − 該行折扣，再按比例調到「訂單營收−運費」，
   商品表合計才等於訂單實收（跟門市、蝦皮同一種算法）。1–8 月的舊單沒有逐行折扣（share），
   以前折扣完全沒扣，商品毛利貢獻全年多算約 55 萬（2026-12-23 全掃 A-1）。
   傳進來的 order 營收要先扣掉部分退款 */
const slLineNets = (order) => {
  const nets = (order.items || []).map((it) =>
    Math.max(0, (Number(it.price) || 0) * it.qty - (Number(it.share) || 0))
  );
  const sum = nets.reduce((a, v) => a + v, 0);
  const goods = Math.max(0, order.revenue - (Number(order.shippingIncome) || 0));
  return sum > 0 ? nets.map((v) => (v * goods) / sum) : nets;
};

/* 蝦皮退款口徑（2026-09-23 盤查 F04）：以前「退貨/退款狀態」只要非空就整單剔除，
   買家只退一部分的單（260226PXS9D9AH：付 14,960 退 4,060，平台照 10,900 收手續費）
   營收、手續費、成本全部消失。改成跟官網／門市一樣：整單退才剔除，部分退以留下的部分入帳。
   - 有「退貨數量」（2026-09-23 起匯入會存 retQty）：全部品項都退光＝整單退；
     否則營收按留下品項的活動價比例、成本只算沒退的件數
   - 舊資料沒有 retQty：買家實付與手續費都是 0＝整單退；否則以買家實付（上限商品總價）入帳，
     成本仍以全部商品計（明細標出來，重匯該月報表即可補上退貨數量） */
const spRevenueOf = (order) => {
  const st = safeText(order.status),
    rf = safeText(order.refundStatus);
  const rawGross = numOrZero(order.grossPrice);
  const keepQty = (it) => Math.max(0, (it.qty || 1) - (Number(it.retQty) || 0));
  const plain = { isCanc: false, isRef: false, partRef: false, gross: rawGross, keepQty: (it) => it.qty || 1, costAllQty: false };
  if (st.includes("不成立") || st.includes("取消")) return { ...plain, isCanc: true };
  if (st.includes("退貨") && !st.includes("已完成")) return { ...plain, isRef: true };
  if (rf === "") return plain;
  const items = order.items || [];
  const hasRq = items.length > 0 && items.some((it) => it.retQty !== undefined);
  if (hasRq) {
    const anyRet = items.some((it) => (Number(it.retQty) || 0) > 0);
    if (anyRet) {
      if (items.every((it) => keepQty(it) === 0)) return { ...plain, isRef: true };
      const lineAll = items.reduce((s, it) => s + numOrZero(it.activityPrice) * (it.qty || 1), 0);
      const lineKeep = items.reduce((s, it) => s + numOrZero(it.activityPrice) * keepQty(it), 0);
      if (!(lineKeep > 0)) return { ...plain, isRef: true };
      return {
        ...plain,
        partRef: true,
        gross: lineAll > 0 ? rawGross * (lineKeep / lineAll) : rawGross,
        keepQty,
      };
    }
  }
  const bt = numOrZero(order.buyerTotal);
  if (bt === 0 && numOrZero(order.exactOrderFee) === 0) return { ...plain, isRef: true };
  /* 實付沒有少（例 260210BVEX2RA1：實付＝商品總價、退貨數量 1/1，只是手續費還掛著）
     在沒有退貨數量可看時照舊當整單退，寧可少算不要多算 */
  if (bt >= rawGross) return { ...plain, isRef: true };
  return { ...plain, partRef: true, gross: bt, costAllQty: !hasRq };
};

const spOrderFin = (order, fp, costsMap) => {
  const rv = spRevenueOf(order);
  const { isCanc, isRef } = rv;
  const gross = rv.gross;
  const ofp = order.snapshotFeeParams;
  const opEx = fpPct(ofp, fp, "opExpense");
  const tx = fpPct(ofp, fp, "tax");
  let oCost = 0;
  /* 有品項沒填成本：只給訂單表標「未填」用；整件退掉的不算（成本本來就不計） */
  let missCost = false;
  (order.items || []).forEach((item) => {
    const has =
      Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
      item.snapshotCost !== null;
    const ic = has
      ? Number(item.snapshotCost) || 0
      : Number(costsMap[item.key]) || 0;
    if (!has && !(ic > 0) && rv.keepQty(item) > 0) missCost = true;
    oCost += ic * rv.keepQty(item);
  });
  /* 賣場優惠券：報表的「商品總價」已經是扣掉賣場券後的金額（2,693 筆實測 499/509 分毫不差），
     這裡不能再扣一次；voucher 只回傳供券率統計。賣家蝦幣回饋券是賣家實付成本，併入通路費 */
  const voucher = numOrZero(order.sellerVoucher);
  const fee =
    numOrZero(order.exactOrderFee) + numOrZero(order.sellerCoinCashback);
  const net = gross - fee;
  const gp = net - oCost;
  const opAmt = gross * (opEx / 100);
  const taxBase = numOrZero(order.buyerTotal) || gross;
  const txAmt = taxBase * (tx / 100);
  return {
    isCanc,
    isRef,
    partRef: rv.partRef,
    partRefCostAll: rv.costAllQty,
    soldQtyOf: rv.keepQty,
    gross,
    voucher,
    fee,
    oCost,
    missCost,
    net,
    gp,
    opAmt,
    txAmt,
    finalNet: gp - opAmt - txAmt,
    opEx,
    tx,
  };
};

/* ─── 門市 POS 單筆損益 ────────────────────────────────────────
   門市無平台抽成：毛利＝營收−商品成本；營業費沿用內部 %；
   稅只對「有開發票」的單課徵（老闆 2026-08-18 定案）。         */
/* ── 泛稱品項成本率（門市專用）──────────────────────────────────
   2026-08-18 門市商品目錄上線前，員工只點得到「茶葉」「茶葉禮盒」這種泛稱，
   沒有規格可回推單位成本，而且多數列是「數量 1、單價＝整筆金額」（少數顛倒）。
   這類鍵改用成本率：單位成本＝該列單價 × 率，總成本＝單價 × 數量 × 率
   ＝營收 × 率，與件數無關，單價/數量顛倒的列也算得對。
   posRatios: { costKey: 百分比 }。
   優先序：配方／手填成本永遠優先，率只在兩者都沒有時才生效——之後補了真成本，
   率自動失效（不必刪），畫面與帳上永遠是同一個數字。 */
const posRatioUnit = (item, costsMap, ratios) => {
  /* 有真成本就不套率 */
  if (Number(costsMap?.[item?.key]) > 0) return null;
  const r = Number(ratios?.[item?.key]);
  if (!(r > 0)) return null;
  const price = Number(item?.price) || 0;
  /* 單價 0 的列（結帳價全 0、營收靠等分攤）估不出來，仍算缺成本 */
  return price > 0 ? price * (r / 100) : null;
};
const posItemUnit = (item, costsMap, ratios) => {
  const real = Number(costsMap?.[item.key]) || 0;
  if (real > 0) return real;
  const rv = posRatioUnit(item, costsMap, ratios);
  return rv !== null ? rv : 0;
};
const posOrderFin = (order, fp, costsMap, ratios) => {
  const st = safeText(order.status);
  const isCanc = st.includes("取消") || st.includes("退款") || st.includes("已退");
  const gross = numOrZero(order.revenue);
  const ofp = order.snapshotFeeParams;
  const opEx = fpPct(ofp, fp, "opExpense");
  const tx = fpPct(ofp, fp, "tax");
  let oCost = 0;
  /* 估算成本金額（走成本率的部分）：讓畫面能誠實標示「這個數字含多少估的」 */
  let est = 0;
  /* 沒有商品明細（交易有、明細沒對到）＝算不出成本，一律視為缺成本 */
  let missCost = !(order.items || []).length;
  (order.items || []).forEach((item) => {
    const has =
      Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
      item.snapshotCost !== null;
    const real = Number(costsMap[item.key]) || 0;
    const rUnit = has || real > 0 ? null : posRatioUnit(item, costsMap, ratios);
    const unit = has
      ? Number(item.snapshotCost) || 0
      : real > 0
      ? real
      : rUnit !== null
      ? rUnit
      : 0;
    if (!has && real <= 0 && rUnit === null) missCost = true;
    /* 估算身分：未鎖＝正在走率；已鎖＝快照標了 snapshotEst（鎖定當下就是估算值），
       兩種都要算進 est，Hero 的「含估算」標籤與建議率的排除才不會在鎖定後失效 */
    if ((has && item.snapshotEst === true) || (!has && real <= 0 && rUnit !== null))
      est += unit * (item.qty || 1);
    oCost += unit * (item.qty || 1);
  });
  const gp = gross - oCost;
  const payFee = gross * posPayFeeRate(order.payMethod, order.date);
  const opAmt = gross * (opEx / 100);
  const txAmt = order.hasInvoice ? gross * (tx / 100) : 0;
  return {
    isCanc,
    isTest: gross > 0 && gross <= POS_TEST_MAX,
    gross,
    oCost,
    estCost: est,
    hasEst: est > 0,
    gp,
    payFee,
    opAmt,
    txAmt,
    missCost,
    finalNet: gp - payFee - opAmt - txAmt,
    opEx,
    tx,
  };
};

/* ─── 建議配方：沒填成本的商品，從三平台現有的配方推一份 ───────
   以前每次都要截圖請人補，補的內容幾乎都是「照同名同規格抄」「同一支茶換倍數」「換一支茶」（2026-12-23 全掃 G-1）。
   level：copy 照抄／scale 換倍數／swap 換茶＝可靠；ask＝請確認。推不出來回 null，不硬猜。
   只給建議，按了「套用」才寫入，不蓋掉已有的配方或手填成本 */
const sgClean = (s) => String(s || "").normalize("NFKC");
const SG_PF = { sl: "官網", sp: "蝦皮", pos: "門市" };
const SG_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
/* 禮盒規格「兩支茶,款式」裡的款式（例：金萱+四季春,福悠然紅） */
const sgVariant = (opt) => {
  const o = sgClean(opt);
  const i = o.includes("+") ? o.indexOf(",") : -1;
  return i > -1 ? o.slice(i + 1).replace(/\s|\(.*?\)/g, "") : "";
};
const sgPack = (opt) =>
  ["真空袋", "罐裝", "盒裝", "禮盒"].find((p) => sgClean(opt).includes(p)) || "";
/* 品名主體：拿掉店名、角標、副標與克數，三個平台的寫法才對得起來 */
const sgCore = (name) => {
  let n = sgClean(name)
    .replace(/^門市-/, "")
    .replace(/^品牌\|/, "")
    .replace(/【天下第一好茶】/, "")
    .replace(/【(品牌提袋|精製茶|一斤|半斤|四兩)】/g, "|")
    .trim();
  const b = n.match(/^[【〔]\s*([^】〕]+?)\s*[】〕]/);
  if (b) n = /限定|會員|加購|贈/.test(b[1]) ? n.slice(b[0].length).trim() : b[1];
  /* 組合品：放了哪幾支茶也算進品名，不然「會員限定組 600g」的兩種組合會被當成同一個 */
  if (/×| x /.test(n)) {
    const seg = n.split("|");
    const mix = seg.find((s) => /×| x /.test(s));
    return (mix === seg[0] ? mix : seg[0] + mix).replace(/[\s-]+/g, "").replace(/x/g, "×");
  }
  return n
    .split(/[|・(/【]|NT\$/)[0]
    .replace(/[-\s]*\d+(\.\d+)?\s*(g|斤|兩)\b.*$/i, "")
    .replace(/\s+/g, "")
    .replace(/茶$/, "");
};
const sgGram = (name, opt) => {
  const o = sgClean(opt);
  if (/十斤送半/.test(o)) return 6300;
  let m = o.match(/\((\d+)\s*g\)/i) || o.match(/^(\d+)\s*g/i);
  if (m) return Number(m[1]);
  m = o.match(/(\d+)\s*g\s*\*\s*(\d+)/i);
  if (m) return m[1] * m[2];
  if (/二兩/.test(o)) return 75;
  if (/四兩/.test(o)) return 150;
  if (/半斤/.test(o)) return 300;
  m = o.match(/([一二三四五六七八九十])斤/);
  if (m && !/斤價/.test(o)) return SG_CN[m[1]] * 600;
  if (!o || /斤價/.test(o)) {
    m = sgClean(name).match(/(\d+)\s*g/i);
    if (m) return Number(m[1]);
  }
  return null;
};
const sgCount = (opt) => {
  const m = sgClean(opt).match(/(\d+)\s*(包|入)/);
  return m ? Number(m[1]) : null;
};
const sgOptKey = (o) =>
  sgClean(o).replace(/標準規格/, "").replace(/\s+/g, "").replace(/[+,、×]/g, "");
const sgMerge = (lines) => {
  const m = {};
  (lines || []).forEach((l) => {
    m[l.compId] = (m[l.compId] || 0) + (Number(l.qty) || 0);
  });
  return m;
};
const sgSig = (m) =>
  Object.entries(m)
    .filter((x) => x[1])
    .sort()
    .map((x) => x[0] + "*" + Math.round(x[1] * 1e4) / 1e4)
    .join("|");
const sgLines = (m) =>
  Object.entries(m)
    .filter((x) => x[1] > 0)
    .map(([compId, qty]) => ({ compId, qty: Math.round(qty * 1e4) / 1e4 }));
/* 規格裡的茶名（雙罐禮盒＝兩支） */
const sgTeas = (opt) => {
  const full = sgClean(opt);
  const o =
    /g\s*,.*g$/.test(full) || /茶,.*茶/.test(full) ? full.replace(",", " ") : full.split(",")[0];
  if (o.includes("+")) return o.split("+").map((s) => s.trim()).filter(Boolean);
  const out = [];
  o.trim().split(/\s+/).forEach((p) => {
    if (/^\d+\s*g$/i.test(p) && out.length) out[out.length - 1] += p;
    else out.push(p);
  });
  return out;
};
const sgTea = (t) => t.replace(/\s+/g, "").replace(/茶(?=\d|$)/, "");
/* 蝦皮的鍵是編號，規格名改掉、編號不變：同一個編號前後是不同的兩支茶，配方可能還是舊的，不拿來當範本
   （4201057329_280571762205 由「清境+金萱」改成「金萱+四季春」，配方還掛清境） */
const sgTeaChanged = (options) =>
  new Set(
    [...options]
      .filter((o) => !sgPack(o) && sgTeas(o).length === 2)
      .map((o) => sgTeas(o).map(sgTea).sort().join("+"))
  ).size > 1;
/* 一組雙罐禮盒的共用外盒＝每一款都有的組件 */
const sgShell = (list) => {
  const shell = {};
  new Set(list.flatMap((r) => Object.keys(r.m))).forEach((id) => {
    const min = Math.min(...list.map((r) => r.m[id] || 0));
    if (min > 0) shell[id] = min;
  });
  return shell;
};
/* 扣掉外盒後，每一支茶各自用到哪些組件 */
const sgLearnTeas = (list, shell) => {
  const seen = {};
  list.forEach((r) => {
    const rest = {};
    Object.entries(r.m).forEach(([id, q]) => {
      const v = q - (shell[id] || 0);
      if (v > 0) rest[id] = v;
    });
    const [a, b] = r.teas.map(sgTea);
    [[a, b], [b, a]].forEach(([x, y]) => {
      (seen[x] = seen[x] || []).push({ y, rest });
    });
  });
  const out = {};
  Object.entries(seen).forEach(([x, arr]) => {
    const self = arr.find((z) => z.y === x);
    if (self) {
      out[x] = Object.fromEntries(Object.entries(self.rest).map(([i, v]) => [i, v / 2]));
      return;
    }
    if (new Set(arr.map((z) => z.y)).size < 2) return;
    const o = {};
    Object.keys(arr[0].rest).forEach((id) => {
      const mn = Math.min(...arr.map((z) => z.rest[id] || 0));
      if (mn > 0) o[id] = mn;
    });
    if (Object.keys(o).length) out[x] = o;
  });
  /* 只搭過一種的：整包減掉已經知道的另一支 */
  Object.entries(seen).forEach(([x, arr]) => {
    if (out[x]) return;
    const z = arr.find((k) => out[k.y]);
    if (!z) return;
    const o = { ...z.rest };
    Object.entries(out[z.y]).forEach(([i, v]) => {
      o[i] = (o[i] || 0) - v;
    });
    const p = Object.fromEntries(Object.entries(o).filter((e) => e[1] > 0));
    if (Object.keys(p).length) out[x] = p;
  });
  return out;
};
/* rows：[{pf:"sl"|"sp"|"pos", key, name, option, lines}]；回傳 (item) => {lines, level, why, from} 或 null */
const buildSuggest = (rows, components) => {
  const idx = rows
    .filter((r) => (r.lines || []).length && r.lines.every((l) => components[l.compId]))
    .map((r) => ({
      ...r,
      core: sgCore(r.name),
      g: sgGram(r.name, r.option),
      n: sgCount(r.option),
      pack: sgPack(r.option),
      ok: sgOptKey(r.option),
      m: sgMerge(r.lines),
      teas: sgTeas(r.option),
      va: sgVariant(r.option),
      pid: r.pf === "sp" ? r.key.split("_")[0] : null,
    }));
  const compName = (id) => components[id]?.name || "";
  const byName = (nm) => Object.keys(components).find((id) => components[id].name === nm);
  const CAN = byName("茶罐(單罐)"),
    BOX = byName("盒裝茶外盒");
  /* 蝦皮品名很長，只留第一段 */
  const label = (r) =>
    `${SG_PF[r.pf]}「${r.pf === "sp" ? stripShop(r.name).split("｜")[0] : r.name}${
      r.option && r.option !== "標準規格" ? ` ${r.option}` : ""
    }」`;
  const mulText = (r, k) => (k === 1 ? `照抄${label(r)}` : `${label(r)}的 ${k} 倍`);
  const times = (m, k) => Object.fromEntries(Object.entries(m).map(([i, v]) => [i, v * k]));
  const make = (m, level, why, from) => ({ lines: sgLines(m), level, why, from });
  return (q) => {
    const core = sgCore(q.name),
      g = sgGram(q.name, q.option),
      n = sgCount(q.option),
      pack = sgPack(q.option),
      ok = sgOptKey(q.option),
      teas = sgTeas(q.option),
      va = sgVariant(q.option),
      opt = sgClean(q.option);
    const pid = q.pf === "sp" ? q.key.split("_")[0] : null;
    const uniq = (list) => {
      const s = new Map();
      list.forEach((r) => {
        const k = sgSig(r.m);
        if (!s.has(k)) s.set(k, r);
      });
      return [...s.values()];
    };
    /* 同平台有得抄就先抄同平台的 */
    const pref = (list) => {
      const same = list.filter((r) => r.pf === q.pf);
      return same.length ? same : list;
    };
    /* 1. 完全同名同規格（官網↔門市） */
    let c = idx.filter((r) => r.key === q.key && r.pf !== q.pf);
    if (c.length) return make(c[0].m, "copy", `照抄${label(c[0])}`, c[0]);
    const fam = pid ? idx.filter((r) => r.pid === pid) : [];
    const famN = core ? idx.filter((r) => r.core === core) : [];
    /* 2. 同商品同規格（舊品名，或另一個平台） */
    c = famN.filter((r) => ok !== "" && r.ok === ok && (!g || !r.g || r.g === g));
    if (c.length) {
      const u = uniq(pref(c));
      return u.length === 1
        ? make(u[0].m, "copy", `照抄${label(u[0])}`, u[0])
        : make(u[0].m, "ask", `照抄${label(u[0])}，但同規格有 ${u.length} 種配方`, u[0]);
    }
    /* 3. 單包克數一樣（沒寫規格的贈品、加購小包） */
    if (g && !pack) {
      c = famN
        .concat(fam)
        .filter(
          (r) => r.g === g && (!r.pack || r.pack === "真空袋") && !/包裝|入/.test(r.teas[1] || "")
        );
      const u = uniq(pref(c));
      if (u.length === 1) return make(u[0].m, "copy", `照抄${label(u[0])}`, u[0]);
    }
    /* 4. 同克數同包裝（蝦皮「四兩(75g*2),盒裝」＝官網「四兩(150g) 盒裝」） */
    if (g && pack) {
      const u = uniq(pref(famN.concat(fam).filter((r) => r.g === g && r.pack === pack)));
      if (u.length === 1) return make(u[0].m, "copy", `照抄${label(u[0])}`, u[0]);
    }
    /* 5. 雙罐禮盒：外盒照同款，再放兩支茶 */
    const pair =
      teas.length === 2 &&
      !pack &&
      !/[一二三四五六七八九十]組|^[一二三四五六七八九十半]+斤|斤價|\d+\s*包$/.test(opt);
    if (pair) {
      const isPair = (r) => r.teas.length === 2 && !r.pack;
      const F = (fam.length ? fam : famN).filter((r) => isPair(r) && r.va === va);
      const use =
        F.length >= 3 || famN.length < 3
          ? F
          : famN.filter((r) => isPair(r) && (!va || r.va === va));
      if (use.length >= 2) {
        const shell = sgShell(use);
        if (Object.keys(shell).length < 3) return null;
        const T = sgLearnTeas(use, shell);
        const [a, b] = teas.map(sgTea);
        let ta = T[a],
          tb = T[b],
          borrow = "";
        /* 這款禮盒沒賣過這支茶：到別的雙罐禮盒借 */
        if (!ta || !tb) {
          const cores = [
            ...new Set(
              idx
                .filter((r) => r.teas.length === 2 && /禮盒/.test(r.core) && r.core !== core)
                .map((r) => r.core)
            ),
          ];
          for (const cc of cores) {
            const L = idx.filter((r) => r.core === cc && r.teas.length === 2);
            if (L.length < 3) continue;
            const T2 = sgLearnTeas(L, sgShell(L));
            if (!ta && T2[a]) {
              ta = T2[a];
              borrow = cc;
            }
            if (!tb && T2[b]) {
              tb = T2[b];
              borrow = cc;
            }
            if (ta && tb) break;
          }
        }
        if (ta && tb) {
          const m = { ...shell };
          [ta, tb].forEach((t) =>
            Object.entries(t).forEach(([i, v]) => {
              m[i] = (m[i] || 0) + v;
            })
          );
          return borrow
            ? make(m, "ask", `同款禮盒的外盒，茶葉用量參考「${borrow}」`, use[0])
            : make(m, "swap", "同款禮盒的外盒，換成這兩支茶", use[0]);
        }
      }
    }
    /* 6. 同一支茶換倍數 */
    if (g) {
      const all = fam.concat(famN).filter((r) => r.g && g % r.g === 0);
      const big = (list) => pref(list).sort((x, y) => y.g - x.g)[0];
      const s = pack === "禮盒" ? null : big(all.filter((r) => r.g < g && r.pack === pack));
      /* 罐裝的樣本不到 150g 時，罐數不會跟著倍數走，跳過 */
      if (s && !(pack === "罐裝" && s.g < 150))
        return make(times(s.m, g / s.g), "scale", mulText(s, g / s.g), s);
      const v = big(all.filter((r) => r.pack === "真空袋" || r.pack === ""));
      if (v && (pack === "罐裝" || pack === "盒裝")) {
        const m = times(v.m, g / v.g);
        /* 50g 一包的茶：一盒裝一包、一罐裝兩包；其餘 150g 一罐（盒） */
        const s50 = Object.keys(v.m).some(
          (i) => /50g$/.test(compName(i)) && !/150g$/.test(compName(i))
        );
        const cnt = Math.ceil(g / (s50 ? (pack === "盒裝" ? 50 : 100) : 150));
        const box = pack === "罐裝" ? CAN : BOX;
        if (box) m[box] = (m[box] || 0) + cnt;
        return make(
          m,
          "ask",
          `${mulText(v, g / v.g)}，加${pack === "罐裝" ? "茶罐" : "外盒"} ${cnt} 個`,
          v
        );
      }
      if (v && !pack)
        return make(times(v.m, g / v.g), "scale", mulText(v, g / v.g), v);
    }
    /* 7. 大份量茶包：茶包換包數，束口袋每 200 包（絨布袋每 100 包）一個。
       只認「茶包＋袋子」這種組成；禮盒、外盒的件數不照這個算法，不猜 */
    if (n) {
      const headOf = (s) => s.replace(/\d+(包|入).*$/, "");
      const head = headOf(ok);
      const r = head
        ? pref(
            fam.concat(famN).filter(
              (x) =>
                x.n &&
                x.n !== n &&
                headOf(x.ok) === head &&
                Object.entries(x.m).every(
                  ([i, v]) => v === x.n || /束口袋|絨布袋/.test(compName(i))
                )
            )
          )[0]
        : null;
      if (r) {
        const m = {};
        Object.entries(r.m).forEach(([i, v]) => {
          m[i] = v === r.n ? n : Math.ceil(n / (/絨布袋/.test(compName(i)) ? 100 : 200));
        });
        return make(m, "scale", `${label(r)}改成 ${n} 包`, r);
      }
    }
    return null;
  };
};
/* 毛利閘門：套用後毛利率不在 25%～85% 的，再可靠也降成「請確認」
   （蝦皮把五斤拆成 20 包 150g 賣，照規格字抄會抄到整整五斤的成本）。沒有售價的贈品不擋 */
const sgGate = (s, price, components) => {
  if (!s) return null;
  const cost = recipeCost(s.lines, components);
  if (!(cost > 0)) return null;
  const gm = price > 0 ? 1 - cost / price : null;
  const odd = gm !== null && !(gm >= 0.25 && gm <= 0.85);
  return { ...s, cost, gm, odd, sure: s.level !== "ask" && !odd };
};
/* 三平台現有的配方 → 建議引擎吃的清單。蝦皮的鍵是編號，品名規格要回訂單找，找不到的不用 */
const suggestRows = (recipes, usage, spOrders) => {
  const opts = {};
  Object.values(spOrders || {}).forEach((o) =>
    (o.items || []).forEach((i) => {
      (opts[i.key] = opts[i.key] || new Set()).add(i.option || "");
    })
  );
  return ["sl", "sp", "pos"].flatMap((pf) =>
    Object.entries(recipes[pf] || {}).flatMap(([key, lines]) => {
      const nm = usage[pf].nameMap[key];
      if (pf === "sp" && (!nm || sgTeaChanged(opts[key] || []))) return [];
      const cut = key.lastIndexOf("_");
      return [
        {
          pf,
          key,
          name: nm?.name || (cut >= 0 ? key.slice(0, cut) : key),
          option: nm?.option ?? (cut >= 0 ? key.slice(cut + 1) : ""),
          lines,
        },
      ];
    })
  );
};
/* 成本還沒凍結的有效單：改成本、配方、單價只會動到這些。取消、整單退、門市測試單不算
   （它們本來就不帶快照，算進來會一直說「還沒鎖」） */
const openCostOrders = (pf, orders) =>
  Object.values(orders || {}).flatMap((o) => {
    const st = safeText(o.status);
    const rev = Number(o.revenue) || 0;
    const refunded = Number(o.refunded) || 0;
    let dead;
    if (pf === "sp") {
      const rv = spRevenueOf(o);
      dead = rv.isCanc || rv.isRef;
    } else if (pf === "sl")
      dead =
        st.includes("取消") ||
        st.includes("刪除") ||
        (refunded > 0 && rev - refunded <= 0);
    else
      dead =
        st.includes("取消") ||
        st.includes("退款") ||
        st.includes("已退") ||
        (rev > 0 && rev <= POS_TEST_MAX);
    if (dead) return [];
    const keys = (o.items || [])
      .filter((i) => i.snapshotCost === undefined || i.snapshotCost === null)
      .map((i) => i.key);
    return keys.length ? [{ ym: String(o.date || "").slice(0, 7), keys }] : [];
  });
/* 改一顆原料的單價會動到哪些平台的哪個月：[["蝦皮","2026-11"]]；空的＝全部已鎖 */
const openMonthsOf = (compId, recipes, orders) =>
  ["sl", "sp", "pos"].flatMap((pf) => {
    const keys = new Set(
      Object.entries(recipes[pf] || {})
        .filter(([, ls]) => (ls || []).some((l) => l.compId === compId))
        .map(([k]) => k)
    );
    const yms = new Set(
      openCostOrders(pf, orders[pf])
        .filter((o) => o.keys.some((k) => keys.has(k)))
        .map((o) => o.ym)
    );
    return [...yms].sort().map((ym) => [SG_PF[pf], ym]);
  });
/* 改完單價的提示：只講畫面上看不到的（哪些月份會跟著變），配方數已經寫在那顆原料旁邊 */
const priceNote = (months, curYm) => {
  const late = months.filter(([, ym]) => ym < curYm);
  if (late.length) {
    const t = late
      .slice(0, 3)
      .map(([pf, ym]) => `${pf} ${ym.replace("-", "/")}`)
      .join("、");
    return {
      late: true,
      text: `${t}${late.length > 3 ? ` 等 ${late.length} 個月` : " "}還沒鎖，會跟著改`,
    };
  }
  return {
    late: false,
    text: months.length
      ? `還沒鎖的 ${curYm.replace("-", "/")} 會用新價，已鎖的月份不變`
      : "已鎖的月份不變，之後匯入的單用新價",
  };
};

/* ─── 門市 POS：商品名＋選項 → 配方（自動對應規則引擎） ────────
   三條鐵則（見 利潤決策中心\門市POS成本對應-交接.md）：
   ① 名稱含「公版」→ 公版茶葉分類  ② 含「禮盒茶」→ 禮盒專用茶葉
   ③ 其餘散茶 → 官網茶葉分類。規格 二兩=75g／四兩=150g。      */
const POS_SHELL_RECIPES = {
  品牌茶葉禮盒: [
    ["禮盒體(品牌/福悠然)", 1], ["內襯(品牌/福悠然)", 1], ["提袋(品牌禮盒)", 1],
    ["吊牌(品牌)", 1], ["介紹卡(品牌)", 1], ["沖泡小卡", 1], ["茶罐(單罐)", 2],
  ],
  福悠然茶葉禮盒: [
    ["禮盒體(品牌/福悠然)", 1], ["內襯(品牌/福悠然)", 1], ["提袋(福悠然)", 1],
    ["吊牌(福悠然)", 1], ["介紹卡(福悠然)", 1], ["沖泡小卡", 1], ["茶罐(單罐)", 2],
  ],
  "拾光茶信禮盒-含原葉茶包": [
    ["禮盒體(茶信)", 1], ["提袋(茶信)", 1], ["介紹卡(茶信/朝霞)", 1],
    ["沖泡小卡", 1], ["茶罐(單罐)", 1],
    ["悠悠紅玉立體茶包(1包·含茶葉)", 2], ["奶香金萱立體茶包(1包·含茶葉)", 2],
    ["暮暮觀音立體茶包(1包·含茶葉)", 2], ["醇翠烏龍立體茶包(1包·含茶葉)", 2],
  ],
  暖心茶山禮盒: [
    ["禮盒體(暖心茶山小)", 1], ["提袋(暖心茶山小)", 1], ["介紹卡(暖心茶山)", 1],
    ["沖泡小卡", 1], ["茶罐(單罐)", 2],
  ],
  朝霞映春禮盒: [
    ["禮盒體(朝霞映春·含內襯)", 1], ["過年提袋(朝霞)", 1], ["紅茶外盒+標籤(朝霞)", 1],
    ["介紹卡(茶信/朝霞)", 1], ["沖泡小卡", 1], ["茶罐(單罐)", 1],
  ],
  "暖心茶山禮盒(大禹嶺茶包)": [
    ["禮盒體(暖心茶山小)", 1], ["提袋(暖心茶山小)", 1], ["介紹卡(暖心茶山)", 1],
    ["沖泡小卡", 1], ["茶罐(單罐)", 2], ["大禹嶺茶包(1包)", 10],
  ],
  "暖心茶山禮盒(福壽山、焙烏龍、紅茶包)": [
    ["禮盒體(暖心茶山小)", 1], ["提袋(暖心茶山小)", 1], ["介紹卡(暖心茶山)", 1],
    ["沖泡小卡", 1], ["茶罐(單罐)", 2],
    ["福壽山茶包(1包)", 4], ["焙烏龍茶包(1包)", 3], ["華崗紅茶茶包(1包·含茶葉)", 3],
  ],
};
const POS_GIFT_TEA = {
  福壽山: "福壽山150g(禮盒款)",
  大禹嶺: "大禹嶺150g(禮盒款)",
  /* 組件 cmp_tea0719_35 已改名「梨山茶150g(禮盒款)」，舊名永遠配不到（F29） */
  梨山: "梨山茶150g(禮盒款)",
  阿里山: "阿里山150g(禮盒款)",
};
const POS_COLD_TEA = {
  悠悠紅玉: "悠悠紅玉立體茶包(1包·含茶葉)",
  奶香金萱: "奶香金萱立體茶包(1包·含茶葉)",
  暮暮觀音: "暮暮觀音立體茶包(1包·含茶葉)",
  醇翠烏龍: "醇翠烏龍立體茶包(1包·含茶葉)",
};
/* 規格字串 → 克數（二兩=75、四兩=150；也吃「75g」「150g」直寫） */
const posGramOf = (option) => {
  const o = String(option || "");
  if (o.includes("二兩")) return 75;
  if (o.includes("四兩")) return 150;
  const m = o.match(/(\d+)\s*g/i);
  if (m) return parseInt(m[1], 10);
  return null;
};
const buildPosRecipe = (name, option, components) => {
  const compEntries = Object.entries(components || {});
  const byExact = (nm) => compEntries.find(([, c]) => c.name === nm)?.[0] || null;
  const lines = (pairs) => {
    const out = [];
    for (const [nm, q] of pairs) {
      const id = byExact(nm);
      if (!id) return null;
      out.push({ compId: id, qty: q });
    }
    return out;
  };
  const n = String(name || "").trim();
  const opt = String(option || "").trim();

  /* 禮盒包裝／茶葉禮盒加購（改名前後都吃） */
  if (n.includes("禮盒包裝") || n.includes("茶葉禮盒加購")) {
    const pairs = POS_SHELL_RECIPES[opt];
    return pairs ? lines(pairs) : null;
  }
  /* 禮盒茶（150g罐）：選項＝款式 */
  if (n.includes("禮盒茶")) {
    const nm = POS_GIFT_TEA[opt];
    const id = nm ? byExact(nm) : null;
    return id ? [{ compId: id, qty: 1 }] : null;
  }
  /* 冷泡茶：空罐＋立體茶包 */
  if (n.includes("冷泡茶")) {
    const can = byExact("冷泡茶罐(空罐)");
    const teaNm = POS_COLD_TEA[opt];
    const tea = teaNm ? byExact(teaNm) : null;
    return can && tea ? [{ compId: can, qty: 1 }, { compId: tea, qty: 1 }] : null;
  }
  /* 30 入盒裝茶包：「XX茶包｜經典好茶」＝平面單包×30＋對應外盒 */
  if (/茶包｜經典好茶/.test(n)) {
    const base = n.replace(/｜經典好茶.*$/, "").trim();
    const pack = compEntries.find(
      ([, c]) => c.cat === "茶包單包" && c.name.startsWith(base)
    );
    const box = compEntries.find(
      ([, c]) => c.cat === "外盒" && c.name.startsWith(base) && c.name.includes("外盒")
    );
    if (pack)
      return box
        ? [{ compId: pack[0], qty: 30 }, { compId: box[0], qty: 1 }]
        : [{ compId: pack[0], qty: 30 }];
    return null;
  }
  /* 公版散茶：完全同名優先；否則用「公版{品項}-」前綴＋規格克數比對
     （POS 可能只打「公版華崗」，庫裡是「公版華崗-邱高翠｜75g」） */
  if (n.includes("公版")) {
    const exact = byExact(n);
    if (exact) return [{ compId: exact, qty: 1 }];
    const base = n.replace(/｜.*$/, "").trim();
    const g = posGramOf(opt) || posGramOf(n);
    const pool = compEntries.filter(
      ([, c]) =>
        c.cat === "公版茶葉" &&
        (c.name === base ||
          c.name.startsWith(`${base}-`) ||
          c.name.startsWith(`${base}｜`))
    );
    if (!pool.length) return null;
    const hit = g ? pool.find(([, c]) => c.name.endsWith(`｜${g}g`)) : null;
    const pick = hit || (pool.length === 1 ? pool[0] : null);
    return pick ? [{ compId: pick[0], qty: 1 }] : null;
  }
  /* 品牌茶罐 */
  if (n.includes("茶罐")) {
    const id = byExact("茶罐(單罐)");
    return id ? [{ compId: id, qty: 1 }] : null;
  }
  /* 單包／大份量茶包：選項＝茶包款式 */
  if (n.includes("單包茶包") || n.includes("大份量茶包")) {
    const id =
      compEntries.find(
        ([, c]) => c.cat === "茶包單包" && opt && c.name.startsWith(opt)
      )?.[0] || null;
    return id ? [{ compId: id, qty: 1 }] : null;
  }
  /* 一般散茶：用規格克數找官網茶葉組件（排除禮盒款／公版） */
  const g = posGramOf(opt);
  if (g) {
    const base = n.replace(/^品牌｜/, "").replace(/｜.*$/, "").trim();
    const hit = compEntries.find(
      ([, c]) =>
        c.cat === "茶葉" &&
        c.name === `${base}${g}g`
    );
    if (hit) return [{ compId: hit[0], qty: 1 }];
    /* 寬鬆比對只在「候選唯一」時採用；同茶區有多支（阿里山／阿里山金萱／阿里山瑞里）
       就回 null 讓它進「無成本資料」清單，由老闆在成本資料庫手動指定——寧可漏配不可配錯 */
    const loose = compEntries.filter(
      ([, c]) =>
        c.cat === "茶葉" &&
        c.name.endsWith(`${g}g`) &&
        (c.name.startsWith(base) || base.includes(c.name.replace(`${g}g`, "")))
    );
    if (loose.length === 1) return [{ compId: loose[0][0], qty: 1 }];
  }
  return null;
};

/* 門市匯入時自動帶配方：先用上面的規則；認不得、而官網有同名同規格的配方就照抄一份
   （實測 67 條同鍵的配方兩邊完全相同，其中 57 條規則認不得、以前都要人補）（2026-12-23 全掃 G-5）。
   不抄的：公版（另有自己的原料）、老闆已手填過成本的（配方會蓋掉手填）、用到已刪組件的 */
const posAutoRecipe = (item, components, slRecipes, posCosts) => {
  const hit = buildPosRecipe(item.name, item.option, components);
  if (hit && hit.length) return hit;
  const src = slRecipes?.[item.key];
  if (!Array.isArray(src) || !src.length) return null;
  if (/公版/.test(item.key) || Number(posCosts?.[item.key]) > 0) return null;
  if (!src.every((l) => components?.[l.compId])) return null;
  return src.map((l) => ({ compId: l.compId, qty: l.qty }));
};

/* ─── 期間比較（環比／同比） ─────────────────────────────────── */
const CmpVal = ({ label, cur, prev }) => {
  let txt, c;
  if (prev > 0) {
    const d = (cur - prev) / prev;
    txt = `${d >= 0 ? "+" : ""}${(d * 100).toFixed(1)}%`;
    c = d > 0 ? "var(--up)" : d < 0 ? "var(--wn)" : "var(--t3)";
  } else {
    const d = cur - prev;
    txt = `${d >= 0 ? "+" : "-"}${fmt$(Math.abs(d))}`;
    c = d > 0 ? "var(--up)" : d < 0 ? "var(--wn)" : "var(--t3)";
  }
  return (
    /* nowrap：手機上「營收」「淨利」以前會被擠成一字一行，整組放不下就整組換到下一行 */
    <span style={{ display: "inline-flex", gap: 4, alignItems: "center", whiteSpace: "nowrap" }}>
      <span style={{ color: "var(--t3)" }}>{label}</span>
      <span style={{ fontFamily: mono, fontWeight: 700, color: c }}>
        {txt}
      </span>
    </span>
  );
};

/* 一張單的商品成本拆成「賣的」與「送的」（標了贈品、品名寫贈品、或結帳價 0） */
const splitGift = (items, total, priceKey, qtyOf, unitOf) => {
  let gift = 0;
  /* 沒填成本的有幾列：賣的 noC、送的 noG（「差在哪」哪一項先不比） */
  let noC = 0;
  let noG = 0;
  (items || []).forEach((it) => {
    const isG =
      it.isGift === true ||
      safeText(it.name).includes("贈品") ||
      !(numOrZero(it[priceKey]) > 0);
    const unit = Number(it.snapshotCost ?? unitOf(it)) || 0;
    if (isG) gift += unit * qtyOf(it);
    if ((it.snapshotCost ?? null) === null && !(unit > 0) && qtyOf(it) > 0) {
      if (isG) noG += 1;
      else noC += 1;
    }
  });
  return { cost: total - gift, gift, noC, noG };
};
/* 淨利率的分母要跟各頁大字一樣：門市只算成本齊全的營收（covRev），其他就是營收 */
const marginOf = (m) => {
  const base = m ? m.covRev ?? m.rev : 0;
  return base > 0 ? roundRate(m.net / base) : null;
};
/* 淨利率差在哪：各項「每 100 元營收花掉幾元」，本期減基期。營業費是自己設的百分比，另外寫、不標好壞 */
const MARGIN_PARTS = [
  ["cost", "商品成本"],
  ["gift", "贈品"],
  ["ch", "通路費"],
  ["tax", "稅"],
  ["comm", "分潤"],
];
const marginDiff = (cur, prev) => {
  if (marginOf(cur) === null || marginOf(prev) === null) return null;
  if (cur.cost === undefined || prev.cost === undefined) return null;
  const per100 = (m, k) => ((m[k] || 0) / (m.covRev ?? m.rev)) * 100;
  return {
    parts: MARGIN_PARTS.map(([k, l]) => ({
      l,
      d: Math.round((per100(cur, k) - per100(prev, k)) * 10) / 10,
      /* 沒填的成本當 0 算，拿來比會變成「成本少了」 */
      bad: (k === "cost" && (cur.noC || prev.noC)) || (k === "gift" && (cur.noG || prev.noG)),
    })).filter((x) => x.bad || x.d !== 0),
    opx: [per100(prev, "opx").toFixed(1), per100(cur, "opx").toFixed(1)],
  };
};

/* partialDay：還沒過完的當月要比到第幾天（總覽傳三平台已匯入最後一天的最小值；
   平台頁不傳＝用該平台月表裡最後一個有單的日子） */
function PeriodCompare({ monthly, sY, sM, partialDay, noNote }) {
  const [open, setOpen] = useState(false);
  const data = useMemo(() => {
    if (!monthly || sY === "All" || sY === "Custom") return null;
    /* 期間還沒結束（當月／當年）：本期只到最後匯入日，基期要切同一天數，
       以前拿「本月 1–22 日」比「上月整月」，每天月中都顯示大幅衰退（2026-09-23 盤查 F17） */
    const now = nowYM();
    const curYm = `${now.y}-${now.m}`;
    const N = partialDay || maxDayOf(monthly[curYm]);
    const partial = N > 0 && N < daysInYm(curYm);
    const sumYear = (y, uptoMonth) => {
      let rev = 0,
        net = 0,
        covRev = 0,
        noComm = false,
        has = false;
      Object.entries(monthly).forEach(([k, v]) => {
        if (!k.startsWith(y + "-")) return;
        const mo = k.slice(5, 7);
        if (uptoMonth && mo > uptoMonth) return;
        has = true;
        const s0 =
          uptoMonth && mo === uptoMonth && partial
            ? sumDaysNet(v, Math.min(N, daysInYm(k)))
            : monthAll(v);
        const s = y === sY ? s0 : sameComm(monthly[`${sY}-${mo}`], s0);
        if (s.noComm) noComm = true;
        rev += s.rev;
        net += s.net;
        covRev += s.covRev ?? s.rev;
      });
      return has ? { rev, net, covRev, noComm } : null;
    };
    /* 節慶型電商季節性強：跟去年同月比優先，跟上月比僅供參考 */
    let cur;
    const groups = [];
    if (sM !== "All") {
      const curKey = `${sY}-${sM}`;
      const isPartial = partial && curKey === curYm;
      const cut0 = (key) =>
        isPartial
          ? sumDaysNet(monthly[key], Math.min(N, daysInYm(key)))
          : monthAll(monthly[key]);
      const tag = isPartial ? `（同期 1–${N} 日）` : "";
      cur = cut0(curKey);
      const cut = (key) => sameComm(cur, cut0(key));
      const mNum = Number(sM);
      const pmKey =
        mNum === 1
          ? `${Number(sY) - 1}-12`
          : `${sY}-${String(mNum - 1).padStart(2, "0")}`;
      const pyKey = `${Number(sY) - 1}-${sM}`;
      if (monthly[pyKey])
        groups.push({
          label: "比去年",
          at: `${mNum} 月${tag}`,
          full: pyKey.replace("-", "/"),
          prev: cut(pyKey),
          primary: true,
        });
      if (monthly[pmKey])
        groups.push({
          label: "比上月",
          at: `${Number(pmKey.slice(5))} 月${tag}`,
          full: pmKey.replace("-", "/"),
          prev: cut(pmKey),
          /* 只有跟上月比才拆「差在哪」 */
          diff: cur ? marginDiff(cur, cut(pmKey)) : null,
        });
    } else {
      /* 當年：今年截至本月最後匯入日 vs 去年同一段（YTD 對 YTD） */
      const isYtd = sY === now.y;
      /* 本月還沒有任何資料：兩邊都只比到上個月底，別拿去年的本月整月來比 0 */
      const prevMo = String(Number(now.m) - 1).padStart(2, "0");
      const upto = isYtd ? (N > 0 ? now.m : prevMo) : null;
      cur = sumYear(sY, upto);
      const py = sumYear(String(Number(sY) - 1), upto);
      const endLabel = !isYtd
        ? ""
        : N > 0
        ? `（同期 1/1–${Number(now.m)}/${partial ? N : daysInYm(curYm)}）`
        : Number(prevMo) > 0
        ? `（同期 1/1–${Number(prevMo)}/${daysInYm(`${now.y}-${prevMo}`)}）`
        : "";
      if (py)
        groups.push({
          label: "比去年",
          at: endLabel,
          full: `${Number(sY) - 1} 年`,
          prev: py,
          primary: true,
        });
    }
    if (!cur || !groups.length) return null;
    return { cur, groups, noComm: groups.some((g) => g.prev?.noComm) };
  }, [monthly, sY, sM, partialDay]);
  if (!data) return null;
  const mCur = marginOf(data.cur);
  const more = data.groups.find((g) => g.diff);
  return (
    /* 能點的那顆會被撐到按鈕的高度，上緣少留 6px，整塊高度才不會變多 */
    <div
      className="hx-cmp"
      style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: more ? 6 : 12 }}
    >
      {data.groups.map((g) => {
        const Box = g.diff ? "button" : "div";
        const mPrev = marginOf(g.prev);
        return (
          <Box
            key={g.full}
            title={`跟 ${g.full} 比`}
            {...(g.diff
              ? {
                  type: "button",
                  "aria-expanded": open,
                  onClick: () => setOpen((v) => !v),
                }
              : {})}
            style={{
              display: "inline-flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "2px 8px",
              padding: "5px 12px",
              borderRadius: 8,
              background: g.primary ? "var(--accent-dim)" : "var(--s2)",
              border: `1px solid ${g.primary ? "var(--accent-bdr)" : "var(--s3)"}`,
              fontSize: 11,
              fontWeight: 600,
            }}
          >
            <span
              style={{
                color: g.primary ? "var(--accent-text)" : "var(--t2)",
                fontWeight: 700,
              }}
            >
              {g.label} {g.at}
            </span>
            <CmpVal label="營收" cur={data.cur.rev} prev={g.prev.rev} />
            <CmpVal label="淨利" cur={data.cur.net} prev={g.prev.net} />
            {/* 淨利率寫前後兩個值，不寫成 %，免得跟左邊兩顆的成長率混在一起 */}
            {mCur !== null && mPrev !== null && (
              <span
                style={{ display: "inline-flex", gap: 4, alignItems: "center", whiteSpace: "nowrap" }}
              >
                <span style={{ color: "var(--t3)" }}>淨利率</span>
                <span style={{ fontFamily: mono, fontWeight: 700, color: "var(--t2)" }}>
                  {fmtP(mPrev)} →{" "}
                  <span
                    style={{
                      color:
                        mCur > mPrev ? "var(--up)" : mCur < mPrev ? "var(--wn)" : "var(--t2)",
                    }}
                  >
                    {fmtP(mCur)}
                  </span>
                </span>
              </span>
            )}
            {g.diff && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 2,
                  color: "var(--t2)",
                  whiteSpace: "nowrap",
                }}
              >
                差在哪
                {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </span>
            )}
          </Box>
        );
      })}
      {open && more && (
        <div style={{
            /* 寬度照上面那一列，不把主卡第一欄撐寬 */
            width: 0,
            minWidth: "100%", flex: "1 1 100%", fontSize: 12, color: "var(--t2)", lineHeight: 1.7 }}>
          {/* 1 個百分點＝每 100 元營收差 1 元，寫成元比較好懂 */}
          跟 {more.at}比，每 100 元營收：
          {more.diff.parts.length
            ? more.diff.parts.map((x, i) => (
                <span key={x.l}>
                  {i ? "、" : ""}
                  {x.l}
                  {x.bad ? (
                    "先不比（有品項沒填成本）"
                  ) : (
                    <b style={{ color: x.d > 0 ? "var(--wn)" : "var(--up)" }}>
                      {x.d > 0 ? "多" : "少"} {Math.abs(x.d).toFixed(1)} 元
                    </b>
                  )}
                </span>
              ))
            : "各項花費差不到 0.1 元"}
          {(() => {
            const [a, b] = more.diff.opx.map(Number);
            const d = Math.abs(b - a).toFixed(1);
            return a === b ? (
              `、營業費一樣是 ${b.toFixed(1)} 元`
            ) : (
              <span>
                、營業費
                <b style={{ color: b > a ? "var(--wn)" : "var(--up)" }}>
                  {b > a ? "多" : "少"} {d} 元
                </b>
                （費率 {a.toFixed(1)}% → {b.toFixed(1)}%）
              </span>
            );
          })()}
        </div>
      )}
      {data.noComm && !noNote && (
        <div style={{ flex: "1 1 100%", fontSize: 10, color: "var(--t3)" }}>
          {sM === "All"
            ? "※ 蝦皮今年有月份還沒填分潤，兩邊都先不扣那個月的分潤來比"
            : `※ 蝦皮 ${Number(sM)} 月還沒填分潤，兩邊都先不扣分潤來比`}
        </div>
      )}
      {/* 沒有去年資料就不顯示跟去年比（09-04 老闆不匯 2025 報表；以前掛「匯入去年報表後顯示」，2026-11-03 稽核拿掉） */}
    </div>
  );
}

/* ─── 訂單展開明細 ───────────────────────────────────────────── */
/* 配方寫成一行字：「梨山茶×1＋茶罐×2」；沒掛配方回 null。三頁明細共用 */
const recipeTextOf = (recipes, components, key) => {
  const ls = recipes?.[key];
  if (!ls || !ls.length) return null;
  return ls
    .map((l) => `${components?.[l.compId]?.name || "（組件已刪）"}×${l.qty}`)
    .join("＋");
};
function OrderDetail({ order, isSL, slFp, slCosts, spCosts, recipes, components }) {
  const has = (item) =>
    Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
    item.snapshotCost !== null;
  const costOf = (item) =>
    has(item)
      ? Number(item.snapshotCost) || 0
      : Number((isSL ? slCosts : spCosts)[item.key]) || 0;
  /* 有幾項沒填成本：沒填的當 0 算，淨利會偏高，要寫在成本那一行 */
  const missN = order.missCost
    ? (order.items || []).filter(
        (it) =>
          !has(it) &&
          !(costOf(it) > 0) &&
          !(order.soldQtyOf && order.soldQtyOf(it) === 0)
      ).length
    : 0;
  const costLabel = missN > 0 ? `商品成本（⚠ 有 ${missN} 項未填）` : "商品成本";
  /* 官網：商品合計怎麼變成訂單營收（以前沒寫客人付的運費，加起來對不上）。對得起來才寫成算式 */
  const lineSum = (order.items || []).reduce(
    (s, it) => s + (Number(it.price) || 0) * it.qty,
    0
  );
  const shipIn = isSL ? numOrZero(order.shippingIncome) : 0;
  const parts = isSL
    ? [
        [numOrZero(order.voucherAmount), "−", "優惠折讓"],
        [shipIn, "＋", "客人付運費"],
        [numOrZero(order.refunded), "−", "已退款"],
      ].filter(([v]) => v > 0)
    : [];
  const sumOk =
    parts.length > 0 &&
    Math.abs(
      parts.reduce((s, [v, sign]) => (sign === "＋" ? s + v : s - v), lineSum) -
        order.revenue
    ) < 1;
  const sumText = sumOk
    ? `商品合計 ${fmt$(lineSum)}${parts
        .map(([v, sign, t]) => ` ${sign} ${t} ${fmt$(v)}`)
        .join("")} ＝ 訂單營收 ${fmt$(order.revenue)}`
    : "";

  const lines = isSL
    ? (() => {
        const fin = slOrderFin(order, slFp, slCosts);
        return [
          { l: "訂單營收", v: order.revenue },
          { l: costLabel, v: -fin.oc, neg: true },
          {
            l: `金流手續費（${order.paymentMethod || "—"}${
              fin.payKnown ? "" : " ⚠ 比不到費率表，套 2.2%"
            }）`,
            v: -fin.pf,
            neg: true,
          },
          {
            l: `物流成本（${order.deliveryMethod || "—"}${
              fin.intlFreeShip
                ? " ⚠ 海外免運單，運費成本記 0（實際有付運費，淨利偏高）"
                : fin.sfFreeEst
                ? fin.dlvKnown
                  ? "；順豐免運單，記帳單實付平均"
                  : ` ⚠ 順豐免運單比不到目的地，套港澳平均 ${fin.sc2}`
                : fin.dlvKnown
                ? ""
                : ` ⚠ 比不到運費表，套預設 ${SL_SHIP_FALLBACK}`
            }）`,
            v: -fin.sc2,
            neg: true,
          },
          { l: "通路後毛利", v: fin.cm, sub: true },
          { l: "內部營業費", v: -fin.opx, neg: true },
          {
            l: order.isTaxExempt ? "稅賦（免稅）" : "稅賦",
            v: -fin.tax,
            neg: true,
          },
          { l: "最終淨利", v: fin.net, bold: true },
        ];
      })()
    : [
        { l: "商品總價（含補貼還原・已扣賣場券）", v: order.localGross },
        { l: "平台手續費＋金流＋蝦幣回饋", v: -order.totalOrderFee, neg: true },
        { l: costLabel, v: -order.orderCost, neg: true },
        { l: "通路後毛利", v: order.grossProfit, sub: true },
        { l: "內部營業費", v: -order.orderOpExpense, neg: true },
        { l: "稅賦（以買家支付計）", v: -order.orderTax, neg: true },
        { l: "分潤前淨利", v: order.finalNetProfit, bold: true },
      ];
  /* 缺成本時毛利、淨利算不準，跟訂單表一樣寫「—」 */
  if (missN > 0)
    lines.forEach((r) => {
      if (r.sub || r.bold) r.v = null;
    });

  const metaBits = isSL
    ? [
        order.status && `狀態：${order.status}`,
        !sumOk &&
          order.voucherAmount > 0 &&
          `優惠折讓：${fmt$(order.voucherAmount)}`,
        !sumOk && shipIn > 0 && `客人付運費：${fmt$(shipIn)}`,
        Number(order.refunded) > 0 &&
          `⚠ 已退款 ${fmt$(order.refunded)}（營收已扣成淨額）`,
        order.hasReturn && !(Number(order.refunded) > 0) && "⚠ 此訂單有退貨單",
      ].filter(Boolean)
    : [
        order.status && `狀態：${order.status}`,
        order.refundStatus && `退貨／退款：${order.refundStatus}`,
        order.partRef &&
          `⚠ 部分退款：以留下的部分入帳${
            order.partRefCostAll
              ? "（成本仍以全部商品計；重匯該月蝦皮報表可補上退貨數量）"
              : ""
          }`,
        numOrZero(order.sellerVoucher) > 0 &&
          `已扣賣場券 ${fmt$(order.sellerVoucher)}`,
        numOrZero(order.buyerTotal) > 0 &&
          `買家總支付：${fmt$(order.buyerTotal)}`,
      ].filter(Boolean);

  const secTitle = {
    fontSize: 11,
    fontWeight: 700,
    color: "var(--t3)",
    letterSpacing: "0.05em",
    marginBottom: 6,
  };

  return (
    <div
      className="od-grid"
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
        gap: 20,
      }}
    >
      <div>
        <div className="m-only od-id">單號 {order.orderId}</div>
        <div style={secTitle}>商品明細</div>
        {(order.items || []).map((it, i) => {
          const c = costOf(it);
          const price = isSL
            ? Number(it.price) || 0
            : numOrZero(it.activityPrice);
          /* 蝦皮部分退款：跟 spOrderFin 同一個 keepQty，退掉的件數不算營收成本（複審 B5） */
          const kq = !isSL && order.soldQtyOf ? order.soldQtyOf(it) : it.qty;
          const rq = (it.qty || 0) - (kq || 0);
          const rc = recipeTextOf(recipes, components, it.key);
          return (
            /* 版型跟門市明細同一套：品名與金額一行，下面小字寫成本來源 */
            <div
              key={i}
              style={{
                padding: "5px 0",
                borderBottom: "1px dashed var(--s3)",
                fontSize: 12,
              }}
            >
            <div
              className="od-item"
              style={{ display: "flex", justifyContent: "space-between", gap: 10 }}
            >
              <span style={{ color: "var(--t1)", minWidth: 0 }}>
                {stripShop(it.name)}
                {it.option ? `（${it.option}）` : ""} × {it.qty}
                {rq > 0 && (
                  <span style={{ color: "var(--wn)" }}>（退 {rq}）</span>
                )}
                {it.isGift && (
                  <span style={{ color: "var(--purple)" }}>（贈品）</span>
                )}
              </span>
              <span
                style={{
                  fontFamily: mono,
                  whiteSpace: "nowrap",
                  color: "var(--t2)",
                }}
              >
                {fmt$(price * kq)} ／ 成本{" "}
                {c > 0 ? (
                  <>
                    {fmt$(c * kq)}
                    {has(it) && (
                      <span
                        style={{ fontSize: 10, color: "var(--t3)", marginLeft: 3 }}
                        title="此筆成本已隨本期快照鎖定，不受之後改原料價影響"
                      >
                        鎖
                      </span>
                    )}
                  </>
                ) : (
                  <span style={{ color: "var(--wn)", fontWeight: 700 }}>
                    未填
                  </span>
                )}
              </span>
            </div>
            <div
              style={{
                fontSize: 10,
                color: rc ? "var(--accent-text)" : "var(--t3)",
                marginTop: 2,
              }}
            >
              {rc
                ? `配方：${rc}`
                : c > 0
                ? "手填成本"
                : "無成本來源——到成本資料庫掛配方或填成本"}
            </div>
            </div>
          );
        })}
        {sumText && (
          <div
            style={{ fontSize: 11, color: "var(--t3)", marginTop: 8, lineHeight: 1.8 }}
          >
            {sumText}
          </div>
        )}
        {metaBits.length > 0 && (
          <div
            style={{
              fontSize: 11,
              color: "var(--t3)",
              marginTop: 8,
              lineHeight: 1.8,
            }}
          >
            {metaBits.join("　")}
          </div>
        )}
      </div>
      <div>
        <div style={secTitle}>損益拆解</div>
        {lines.map((r, i) => (
          <div
            key={i}
            className="od-line"
            style={{
              display: "flex",
              justifyContent: "space-between",
              padding: r.sub || r.bold ? "8px 0 4px" : "4px 0",
              fontSize: 12,
              borderTop: r.sub || r.bold ? "1px solid var(--s3)" : "none",
              marginTop: r.sub || r.bold ? 4 : 0,
            }}
          >
            <span
              style={{
                color: r.bold ? "var(--t1)" : "var(--t2)",
                fontWeight: r.bold || r.sub ? 700 : 500,
              }}
            >
              {r.l}
            </span>
            <span
              style={{
                fontFamily: mono,
                fontWeight: r.bold ? 800 : 600,
                color:
                  r.v === null
                    ? "var(--t3)"
                    : r.bold
                    ? r.v >= 0
                      ? "var(--up)"
                      : "var(--dn)"
                    : r.neg
                    ? "var(--t2)"
                    : "var(--t1)",
              }}
            >
              {r.v === null ? (r.bold ? "—（缺成本）" : "—") : fmt$(r.v)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* 門市單筆訂單決策明細：版型同 OrderDetail（左 商品明細／右 損益拆解），
   差別在門市無平台抽成、稅只課開票單、成本來源顯示配方 */
function POSOrderDetail({
  order,
  costsEff,
  recipes,
  components,
  ratios,
  onToggleInvoice,
}) {
  const has = (it) =>
    Object.prototype.hasOwnProperty.call(it, "snapshotCost") &&
    it.snapshotCost !== null;
  const unitOf = (it) =>
    has(it) ? Number(it.snapshotCost) || 0 : posItemUnit(it, costsEff, ratios);
  /* 標籤必須與 unitOf 同源：已鎖快照 → 配方 → 手填 → 率 */
  /* 已鎖定且鎖定當下是估算值 → 仍標估算（率可能已刪，能查到就順便顯示） */
  const lockedEst = (it) => has(it) && it.snapshotEst === true;
  const rateOf = (it) =>
    lockedEst(it)
      ? /* 已鎖定的估算：用快照反推鎖定當時的率，不讀現在的率（改過率之後會對不上成本）（F39） */
        Number(it.price) > 0
        ? Math.round((Number(it.snapshotCost) / Number(it.price)) * 1000) / 10 || null
        : null
      : has(it) || Number(costsEff?.[it.key]) > 0
      ? null
      : posRatioUnit(it, costsEff, ratios) !== null
      ? Number(ratios[it.key])
      : null;
  const recipeOf = (key) => recipeTextOf(recipes, components, key);
  const items = order.items || [];
  /* revenue 已是扣退貨後淨額，退貨金額不能再算成「全單折扣」 */
  const discount = posDiscountOf(order);
  const feeLine = order.payFee > 0 && {
    l: `刷卡手續費（${(POS_CARD_FEE.rate * 100).toFixed(1)}%）`,
    v: -order.payFee,
    neg: true,
  };
  const lines = (order.missCost
    ? [
        { l: "訂單營收", v: order.revenue },
        { l: "商品成本", v: null, neg: true, note: items.length ? "未填" : "無明細" },
        { l: "毛利（無平台抽成）", v: null, sub: true, note: "—" },
        feeLine,
        { l: "內部營業費", v: -order.opx, neg: true },
        {
          l: order.hasInvoice ? "稅賦（已開票）" : "稅賦（未開票免課）",
          v: -order.taxAmt,
          neg: true,
        },
        { l: "最終淨利", v: null, bold: true, note: "—（缺成本）" },
      ]
    : [
        { l: "訂單營收", v: order.revenue },
        { l: "商品成本", v: -order.oCost, neg: true },
        { l: "毛利（無平台抽成）", v: order.gp, sub: true },
        feeLine,
        { l: "內部營業費", v: -order.opx, neg: true },
        {
          l: order.hasInvoice ? "稅賦（已開票）" : "稅賦（未開票免課）",
          v: -order.taxAmt,
          neg: true,
        },
        { l: "最終淨利", v: order.net, bold: true },
      ]
  ).filter(Boolean);
  const metaBits = [
    order.status && `狀態：${order.status}`,
    order.payMethod && `付款：${order.payMethod}`,
    order.staff && `銷售人員：${order.staff}`,
    order.taxId && `統編：${order.taxId}`,
    order.refundAmt > 0 &&
      `⚠ 部分退貨 ${fmt$(order.refundAmt)}：營收已扣成淨額，成本仍以全部商品計（退的是哪件 POS 匯出沒寫）`,
    order.swapSuspect &&
      "⚠ 疑似單價／數量顛倒：有商品單價≤1 元、數量>100，成本被放大，請到 POS 修單",
    /* 毛利率>85%＝多半是開單沒選克數規格；桌機在毛利欄標 ⚠，手機那欄被隱藏，展開列補一條（F28） */
    !order.missCost &&
      order.revenue > 0 &&
      order.gp / order.revenue > 0.85 &&
      "⚠ 毛利率異常高：可能是開單沒選克數規格（總價打在數量 1 上），淨利可能虛高，請到 POS 確認",
    discount > 0 && `全單折扣：${fmt$(discount)}（已按比例攤入商品）`,
    order.remark && `備註：${order.remark}`,
  ].filter(Boolean);
  const invLabel = order.hasInvoice ? "已開立" : "未開立";
  const invSrc =
    typeof order.invoiceOverride === "boolean"
      ? "手動設定"
      : order.invoiceSrc || (order.hasInvoice ? "" : "無號碼／統編／備註");
  const secTitle = {
    fontSize: 11,
    fontWeight: 700,
    color: "var(--t3)",
    letterSpacing: "0.05em",
    marginBottom: 6,
  };
  return (
    <div
      className="od-grid"
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
        gap: 20,
      }}
    >
      <div>
        <div className="m-only od-id">單號 {order.orderId}</div>
        <div style={secTitle}>商品明細</div>
        {items.length ? (
          items.map((it, i) => {
            const u = unitOf(it);
            const rc = recipeOf(it.key);
            return (
              <div
                key={i}
                style={{
                  padding: "5px 0",
                  borderBottom: "1px dashed var(--s3)",
                  fontSize: 12,
                }}
              >
                <div
                  className="od-item"
                  style={{ display: "flex", justifyContent: "space-between", gap: 10 }}
                >
                  <span style={{ color: "var(--t1)", minWidth: 0 }}>
                    {it.name}
                    {it.option ? `（${it.option}）` : ""} × {it.qty}
                  </span>
                  <span
                    style={{ fontFamily: mono, whiteSpace: "nowrap", color: "var(--t2)" }}
                  >
                    {fmt$((Number(it.price) || 0) * it.qty)} ／ 成本{" "}
                    {u > 0 ? (
                      <>
                        {fmt$(u * it.qty)}
                        {has(it) && (
                          <span
                            style={{ fontSize: 10, color: "var(--t3)", marginLeft: 3 }}
                            title="此筆成本已隨本期快照鎖定，不受之後改原料價影響"
                          >
                            鎖
                          </span>
                        )}
                      </>
                    ) : (
                      <span style={{ color: "var(--wn)", fontWeight: 700 }}>未填</span>
                    )}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 10,
                    color: rc ? "var(--accent-text)" : "var(--t3)",
                    marginTop: 2,
                  }}
                >
                  {rc
                    ? `配方：${rc}`
                    : lockedEst(it)
                    ? `⚠ 估算（已鎖定${rateOf(it) ? `・成本率 ${rateOf(it)}%` : ""}）`
                    : rateOf(it)
                    ? `⚠ 估算：成本率 ${rateOf(it)}%（無規格可查，按金額比例估）`
                    : u > 0
                    ? "手填成本"
                    : "無成本來源——到下方成本資料庫掛配方或填成本"}
                </div>
              </div>
            );
          })
        ) : (
          <div style={{ fontSize: 12, color: "var(--wn)", lineHeight: 1.6 }}>
            這張交易沒有對到商品明細——POS訂單明細的日期範圍往前多抓一個月再匯一次，會自動補齊。
          </div>
        )}
        {metaBits.length > 0 && (
          <div
            style={{ fontSize: 11, color: "var(--t3)", marginTop: 8, lineHeight: 1.8 }}
          >
            {metaBits.join("　")}
          </div>
        )}
        {/* 發票判定：來源＋手動覆寫（企業客走 SHOPLINE 線上獨立發票時 POS 沒號碼，
            老闆可在備註寫「公司戶發票」自動認，或在這裡直接改） */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            marginTop: 8,
            fontSize: 11,
            color: "var(--t3)",
            flexWrap: "wrap",
          }}
        >
          <span>
            發票：
            <b style={{ color: order.hasInvoice ? "var(--up)" : "var(--t2)" }}>
              {invLabel}
            </b>
            {invSrc ? `（${invSrc}）` : ""}
            {order.hasInvoice ? "→ 課稅" : "→ 不課稅"}
          </span>
          {onToggleInvoice && (
            <Btn
              onClick={(e) => {
                e.stopPropagation();
                onToggleInvoice(order.orderId);
              }}
              style={{ fontSize: 10, padding: "3px 8px" }}
            >
              改為{order.hasInvoice ? "未開立" : "已開立"}
            </Btn>
          )}
          {typeof order.invoiceOverride === "boolean" && onToggleInvoice && (
            <Btn
              onClick={(e) => {
                e.stopPropagation();
                onToggleInvoice(order.orderId, "reset");
              }}
              style={{ fontSize: 10, padding: "3px 8px" }}
            >
              恢復自動判定
            </Btn>
          )}
        </div>
      </div>
      <div>
        <div style={secTitle}>損益拆解</div>
        {lines.map((r, i) => (
          <div
            key={i}
            className="od-line"
            style={{
              display: "flex",
              justifyContent: "space-between",
              padding: r.sub || r.bold ? "8px 0 4px" : "4px 0",
              fontSize: 12,
              borderTop: r.sub || r.bold ? "1px solid var(--s3)" : "none",
              marginTop: r.sub || r.bold ? 4 : 0,
            }}
          >
            <span
              style={{
                color: r.bold ? "var(--t1)" : "var(--t2)",
                fontWeight: r.bold || r.sub ? 700 : 500,
              }}
            >
              {r.l}
            </span>
            <span
              style={{
                fontFamily: mono,
                fontWeight: r.bold ? 800 : 600,
                color:
                  r.v === null
                    ? "var(--wn)"
                    : r.bold
                    ? r.v >= 0
                      ? "var(--up)"
                      : "var(--dn)"
                    : r.neg
                    ? "var(--t2)"
                    : "var(--t1)",
              }}
            >
              {r.v === null ? r.note : fmt$(r.v)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* 目前在看的期間換成起訖日（改選「自訂區間」時先帶入）：單月＝1 號到月底，全年＝1/1–12/31，歷年＝有資料的頭尾兩年 */
const rangeOfPeriod = (y, m, years) => {
  if (y === "All") {
    const ys = [...(years || [])].map(String).filter(Boolean).sort();
    return ys.length
      ? { from: `${ys[0]}-01-01`, to: `${ys[ys.length - 1]}-12-31` }
      : { from: "", to: "" };
  }
  if (m === "All") return { from: `${y}-01-01`, to: `${y}-12-31` };
  const ym = `${y}-${m}`;
  return { from: `${ym}-01`, to: `${ym}-${String(daysInYm(ym)).padStart(2, "0")}` };
};

/* 擋下操作時講清楚是哪一種狀況：連不上雲端的，等再久燈也不會變綠，不能叫人等 */
const syncMsg = (dead, sync, online, what = "操作") =>
  dead
    ? `雲端讀取中斷，請重新整理頁面後再${what}`
    : !online
    ? `目前離線，連上網路後再${what}`
    : sync === "error"
    ? "連不上雲端，請重新整理；還是不行請過一陣子再開"
    : `雲端同步中，請等右上角同步燈變綠再${what}`;

/* ─── 匯入報表：認平台、比新舊、整理結果（2026-12-23）──────────── */
const IMP_NAME = { shopline: "官網", shopee: "蝦皮", pos: "門市" };
/* 門市兩份報表的名字，與只到一份時等多久（30 分鐘） */
const POS_FILE = { trans: "交易明細", orders: "訂單明細" };
const POS_STAGE_TTL = 30 * 60 * 1000;
/* 看檔頭認是哪個平台的報表，只認那個平台才有的欄位（門市兩份報表都有「交易號碼」）。
   認不出回 null，照目前那一頁處理：官網報表匯出時少勾欄位，不可以被猜成門市 */
const detectReport = (head) => {
  const h = (head || []).map(nzKey);
  const has = (n) => h.some((x) => x.includes(n));
  if (h.includes("商品ID")) return "shopee";
  if (has("購物車編號") || has("送貨方式")) return "shopline";
  if (has("交易號碼")) return "pos";
  return null;
};
/* 報表是什麼時候匯出的：檔名有時間就用檔名（bestea_pos_orders_20261130150911842.xls），沒有就看檔案的修改時間 */
const fileMade = (f) => {
  const m = /20\d{12}/.exec(f?.name || "");
  if (m) return m[0];
  const d = new Date(f?.lastModified || 0);
  return [
    d.getFullYear(),
    ...[d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].map((n) =>
      String(n).padStart(2, "0")
    ),
  ].join("");
};
/* 門市報表的欄名 → 程式裡的名字。同一欄在不同份可能叫「發票號碼」或「發票號碼 (台灣)」，都認成同一欄 */
const POS_COLS = {
  訂單號碼: "orderId",
  交易號碼: "txId",
  交易類別: "txType",
  交易日期: "txDate",
  訂單日期: "orderDate",
  訂單狀態: "status",
  付款方式: "payMethod",
  訂單合計: "total",
  /* 這一筆交易的金額（退貨列是負數）；「訂單合計」每一列都印整單總額（F10） */
  交易金額: "txAmt",
  交易備註: "remark",
  銷售人員: "staff",
  統一編號: "taxId",
  發票號碼: "invoiceNo",
  商品名稱: "prodName",
  選項: "option",
  商品結帳價: "price",
  數量: "qty",
};
const posCol = (h) => {
  const s = nzKey(h);
  return (
    Object.keys(POS_COLS).find((n) => (n === "選項" || n === "數量" ? s === n : s.includes(n))) || s
  );
};
/* 認一份門市報表：哪一種、有哪些單、資料從哪天到哪天。
   key＝同一列在兩份檔裡怎麼對：訂單明細看訂單號碼；交易明細看交易號碼，沒有這欄就看單號＋類別＋日期＋金額 */
const posFileInfo = (rows) => {
  const cols = (rows?.[0] || []).map(posCol);
  const at = (n) => cols.lastIndexOf(n);
  const kind = at("商品名稱") > -1 ? "orders" : "trans";
  const di = Math.max(at("交易日期"), at("訂單日期"));
  const cell = (r, n) => safeText(r?.[at(n)]);
  const oid = (r) => cell(r, "訂單號碼").replace(/^#/, "");
  const date = (r) => normDate(safeText(r?.[di]));
  const body = (rows || []).slice(1).filter(oid);
  const dates = {};
  body.forEach((r) => {
    dates[oid(r)] = date(r);
  });
  return {
    kind,
    ok: body.length > 0 && (kind === "orders" || at("付款方式") > -1),
    cols,
    body,
    ids: new Set(Object.keys(dates)),
    dates,
    days: body.map(date).filter((d) => !d.startsWith("1970")).sort(),
    date,
    oid,
    key: (r, byTx) =>
      kind === "orders"
        ? oid(r)
        : (byTx && cell(r, "交易號碼")) ||
          [oid(r), cell(r, "交易類別"), date(r), cell(r, "交易金額")].join("|"),
  };
};
/* 同一種報表好幾份：合成一份，等於重新匯出一份日期完整的。同一筆好幾份都有，用後匯出的那份；
   照日期排，同一張單的預訂列在前、結清列在後，付款方式才會留最後一次的 */
const joinPosFiles = (files) => {
  if (files.length < 2) return files[0]?.rows;
  const list = [...files].sort((a, b) => a.made.localeCompare(b.made));
  const byTx = list.every((x) => x.cols.includes("交易號碼"));
  const last = new Map();
  list.forEach((x) => x.body.forEach((r) => last.set(x.key(r, byTx), x)));
  const cols = [...new Set(list.flatMap((x) => x.cols))];
  return [
    cols,
    ...list
      .flatMap((x) => {
        const at = cols.map((c) => x.cols.lastIndexOf(c));
        return x.body
          .filter((r) => last.get(x.key(r, byTx)) === x)
          .map((r) => [x.date(r), at.map((i) => (i < 0 ? "" : r[i] ?? ""))]);
      })
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map((x) => x[1]),
  ];
};
/* 這一批哪些可以匯、哪些要等另一半。files＝這次放的＋30 分鐘內放過的（used＝已經匯過）；
   known(id, 種類)＝更早就匯過，已經有那一半
   ・匯過的只拿來補「跟這次同一張單」的列，先放後放結果才一樣；商品已經在帳上、這次又沒有的
     不用再補，免得舊檔蓋回去
   ・交易明細：過半的單找得到商品，或跟某份訂單明細有同一張單、日期也重疊就匯；兩種各只有一份時放寬成有一項就匯
   ・回傳的 hold 每份都留著，left＝none 還沒匯、part 匯了但還有兩成以上缺另一半（這兩種顯示在匯入框）、quiet 都齊了 */
const planPosFiles = (files, known) => {
  const of = (l, kind) => l.filter((x) => x.kind === kind);
  const idsOf = (l) => new Set(l.flatMap((x) => [...x.ids]));
  const hit = (x, set) => [...x.ids].filter((id) => set.has(id)).length;
  /* 日期讀不到的（1970）分不出來，當成在範圍內 */
  const inDays = (d, x) =>
    !x.days.length || d.startsWith("1970") || (d >= x.days[0] && d <= x.days[x.days.length - 1]);
  const meet = (a, b) =>
    !a.days.length || !b.days.length || inDays(a.days[0], b) || inDays(b.days[0], a);
  const fresh = files.filter((x) => !x.used);
  const [T, O] = [of(fresh, "trans"), of(fresh, "orders")];
  const newO = idsOf(O);
  const near = (ids) =>
    files
      .filter((x) => x.used)
      .map((x) => {
        const body = x.body.filter((r) => {
          const id = x.oid(r);
          return ids.has(id) && (x.kind === "trans" || newO.has(id) || !known(id, "orders"));
        });
        return { ...x, body, rows: [x.rows[0], ...body], ids: new Set(body.map(x.oid)) };
      })
      .filter((x) => x.body.length);
  const old = near(idsOf(fresh));
  const allO = [...O, ...of(old, "orders")];
  const oIds = idsOf(allO);
  const bare = (x) => [...x.ids].filter((id) => !oIds.has(id) && !known(id, "orders")).length;
  const pair = T.length === 1 && O.some((o) => hit(T[0], o.ids) || meet(o, T[0]));
  const fit = T.filter(
    (x) => pair || bare(x) * 2 <= x.ids.size || allO.some((o) => hit(x, o.ids) && meet(o, x))
  );
  const go = pair || fit.some((x) => hit(x, oIds)) ? fit : [];
  /* 單號全在別份裡的（例如只有預訂那列）一起匯，列才不會少 */
  const tIds = idsOf([...go, ...of(old, "trans")]);
  const useT = T.filter((x) => go.includes(x) || hit(x, tIds) === x.ids.size);
  const hitO = O.filter((x) => hit(x, tIds));
  const useO = hitO.length || !pair ? hitO : O.filter((o) => meet(o, T[0]));
  const use = [...useT, ...useO];
  const all = [...use, ...near(idsOf(use))];
  const done = files.filter((x) => x.used || use.includes(x));
  const left = (x) => {
    if (!done.includes(x)) return "none";
    const other = x.kind === "trans" ? "orders" : "trans";
    const have = idsOf(of(files, other));
    /* 日期落在另一種報表裡卻對不到的不用等：訂單明細多半是還沒付款，交易明細多半是更早的預訂單 */
    const lack = [...x.ids].filter(
      (id) =>
        !have.has(id) &&
        !known(id, other) &&
        !of(done, other).some((y) => inDays(x.dates[id], y))
    );
    return lack.length > x.ids.size * 0.2 ? "part" : "quiet";
  };
  return {
    trans: use.length ? of(all, "trans") : [],
    orders: use.length ? of(all, "orders") : [],
    hold: files.map((x) => ({ ...x, used: done.includes(x), left: left(x) })),
  };
};
/* 交易明細一列裡，預訂、結清各記各的那幾格 */
const POS_PAY = ["payMethod", "staff", "invoiceNo", "taxId", "remark"];
/* 訂單走到哪一步，數字大＝比較後面；不認得的狀態回 0（不拿來比） */
const orderStage = (status) => {
  const s = safeText(status);
  if (/取消|不成立|刪除|已退款/.test(s)) return 9;
  if (s.startsWith("已完成")) return s.includes("鑑賞期") ? 7 : 8;
  return { 處理中: 2, 已確認: 2, 待出貨: 3, 運送中: 4, 已送達: 5 }[s] || 0;
};
/* 這份報表裡的單比手上那張舊＝選到之前下載的檔：狀態倒退，或退款不見了 */
const isStaleRow = (old, next) => {
  const a = orderStage(old.status);
  const b = orderStage(next.status);
  if (a && b && b !== a) return b < a;
  return (
    numOrZero(old.refunded) > numOrZero(next.refunded) ||
    (safeText(old.refundStatus).includes("同意") && !safeText(next.refundStatus))
  );
};
/* 不計入營收的單（取消、整單退款、門市測試單），判斷跟三平台的彙總一致 */
const impDead = (pf, o) => {
  const st = safeText(o?.status);
  if (pf === "shopee") {
    const r = spRevenueOf(o);
    return r.isCanc || r.isRef;
  }
  if (pf === "pos") {
    const rev = numOrZero(o.revenue);
    return /取消|退款|已退/.test(st) || (rev > 0 && rev <= POS_TEST_MAX);
  }
  const rf = numOrZero(o.refunded);
  return /取消|刪除/.test(st) || (rf > 0 && numOrZero(o.revenue) - rf <= 0);
};
/* 這張單算進營收的金額 */
const impVal = (pf, o) =>
  !o || impDead(pf, o)
    ? 0
    : pf === "shopee"
    ? spRevenueOf(o).gross
    : numOrZero(o.revenue) - (pf === "shopline" ? numOrZero(o.refunded) : 0);
/* 合併前後比一次：新增幾張、更新幾張（內容真的有變的）、哪些舊單的營收變了（取消、退款、改金額） */
const impDiff = (pf, prev, next, ids) => {
  /* bk、pd 是門市預訂列、結清列的底稿，畫面上看不到，只差這個不算更新 */
  const face = (o) => {
    const { bk, pd, ...rest } = deepClean(o) || {};
    return stableStringify(rest);
  };
  const d = { add: 0, upd: 0, moved: [] };
  ids.forEach((id) => {
    const a = prev[id];
    if (!a) {
      d.add++;
      return;
    }
    if (face(a) !== face(next[id])) d.upd++;
    const from = impVal(pf, a);
    const to = impVal(pf, next[id]);
    if (Math.abs(from - to) >= 1)
      d.moved.push({
        ym: String(a.date).slice(0, 7),
        diff: to - from,
        gone: to === 0,
        locked: !!a.snapshotFeeParams,
      });
  });
  return d;
};
const md = (d) => `${Number(String(d).slice(5, 7))}/${Number(String(d).slice(8, 10))}`;
const mdRange = (list) => {
  const s = (list || []).filter((d) => d && !String(d).startsWith("1970")).sort();
  if (!s.length) return "";
  const [a, b] = [md(s[0]), md(s[s.length - 1])];
  return a === b ? a : `${a}–${b}`;
};
/* 門市單號開頭是開單時間（UTC），換成台灣日期；POS 訂單明細就是照這一天抓的 */
const posIdDate = (id) => {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})/.exec(String(id));
  if (!m) return "";
  const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] + 8));
  return Number.isNaN(t.getTime()) ? "" : t.toISOString().slice(0, 10);
};
/* 舊單營收變動：分「變成取消或退款」跟「改了金額」，各月各算，已鎖定的月份標出來 */
const impMovedNotes = (moved) =>
  [true, false]
    .map((gone) => {
      const l = moved.filter((x) => x.gone === gone);
      if (!l.length) return null;
      const by = {};
      l.forEach((x) => {
        const b = by[x.ym] || (by[x.ym] = { diff: 0, locked: false });
        b.diff += x.diff;
        b.locked = b.locked || x.locked;
      });
      const at = Object.keys(by)
        .sort()
        .map(
          (ym) =>
            `${ym.replace("-", "/")} 營收${by[ym].diff < 0 ? "少" : "多"} ${fmt$(
              Math.abs(by[ym].diff)
            )}${by[ym].locked ? "（已鎖定的月份）" : ""}`
        );
      return {
        w: true,
        t: `${l.length} 張先前匯過的單${
          gone ? "變成取消或退款" : "改了金額"
        }，${at.join("、")}`,
      };
    })
    .filter(Boolean);
/* 還沒定案的單：之後取消或退貨，要再匯一次才扣得掉。下個月 15 號多半都定案了；已經過了就再等一週 */
const impOpenNote = (pf, orders, ids, dates, now = new Date()) => {
  const open = ids
    .map((id) => orders[id])
    .filter((o) => o && !impDead(pf, o) && !safeText(o.status).startsWith("已完成"));
  if (!open.length) return null;
  const amt = fmt$(open.reduce((s, o) => s + impVal(pf, o), 0));
  if (pf === "pos")
    return {
      t: `${open.length} 張還沒收款（${amt}），之後付款或取消，匯下個月的報表就會更新`,
    };
  const s = dates.filter((d) => !d.startsWith("1970")).sort();
  const last = s[s.length - 1] || "";
  let d = new Date(Number(last.slice(0, 4)), Number(last.slice(5, 7)), 15);
  if (!(d > now)) d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7);
  const one = s.length > 0 && s[0].slice(0, 7) === last.slice(0, 7);
  return {
    t: `還有 ${open.length} 張沒定案（${amt}），${d.getMonth() + 1}/${d.getDate()} 後再匯一次${
      one ? ` ${Number(last.slice(5, 7))} 月報表` : "同一段日期的報表"
    }`,
  };
};
/* 這批單裡還沒有成本的商品。口徑跟主卡的「未填成本 N」一樣：取消單、已凍結成本的列、
   掛了成本率的門市泛稱鍵都不算；用合併後的單數，重匯已鎖定的月份才不會誤報 */
const impMissCosts = (pf, orders, ids, costs, ratios) => {
  const miss = {};
  ids.forEach((id) => {
    const o = orders[id];
    if (!o || impDead(pf, o)) return;
    const keep = pf === "shopee" ? spRevenueOf(o).keepQty : null;
    (o.items || []).forEach((i) => {
      if (Object.prototype.hasOwnProperty.call(i, "snapshotCost") && i.snapshotCost !== null)
        return;
      if (Number(costs[i.key]) > 0 || (pf === "pos" && Number(ratios?.[i.key]) > 0)) return;
      if (keep && !(keep(i) > 0)) return;
      const ym = String(o.date).slice(0, 7);
      const m = miss[i.key];
      if (!m || ym > m.ym)
        miss[i.key] = {
          k: i.key,
          ym,
          name: `${stripShop(i.name)}${i.option ? `（${i.option}）` : ""}`,
        };
    });
  });
  return Object.values(miss);
};
/* 門市：交易有、商品明細沒有的單。看缺的是比較新還是比較舊的單，才知道要換檔還是往前多抓 */
const posMissingNote = (ids, orders, from, to) => {
  if (!ids.length) return null;
  const days = ids.map((id) => posIdDate(id) || String(orders[id]?.date || "")).sort();
  const amt = fmt$(ids.reduce((s, id) => s + impVal("pos", orders[id]), 0));
  const last = days[days.length - 1];
  const how =
    to && last > to
      ? `訂單明細只到 ${md(to)}，請換一份匯到 ${md(last)} 的`
      : from && days[0] < from
      ? "訂單明細的日期往前多抓一個月再匯一次就會補齊"
      : "請重新匯出訂單明細再匯一次";
  return {
    w: true,
    t: `${ids.length} 張交易沒有對到商品明細（${mdRange(
      days
    )}，${amt}），先算營收、不算毛利。${how}`,
  };
};
/* 「上次匯入」：三平台共用，放在匯入框下面。右下角通知只留一句，細節留在這裡，到下次匯入才換掉 */
const ImportResult = ({ res, filled, onToggle, onFix }) => {
  if (!res?.at) return null;
  const d = new Date(res.at);
  /* 缺成本那行用現在的成本表重算：補好一項少一項，全補完就不顯示 */
  const notes = (res.notes || [])
    .map((x) => {
      if (!x.miss) return x;
      const left = x.miss.filter((m) => !filled(m.k));
      return left.length
        ? {
            w: true,
            /* 剩下的可能在比較早的月份 */
            fix: left.map((m) => m.ym || x.ym).sort().pop(),
            t: `${left.length} 項還沒填成本：${left
              .slice(0, 3)
              .map((m) => m.name)
              .join("、")}${left.length > 3 ? "…" : ""}`,
          }
        : null;
    })
    .filter(Boolean);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const line = { fontSize: 11, lineHeight: 1.6, marginTop: 6, overflowWrap: "anywhere" };
  return (
    <div
      className="imp-res"
      style={{
        border: "1px solid var(--s3)",
        borderRadius: 10,
        padding: res.open ? "4px 10px 10px" : "4px 10px",
        color: "var(--t2)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontSize: 11, fontWeight: 700, flex: 1, minWidth: 0 }}>
          上次匯入 {d.getMonth() + 1}/{d.getDate()} {hm}
        </span>
        <Btn
          v="ghost"
          onClick={onToggle}
          aria-expanded={!!res.open}
          aria-label={res.open ? "收起上次匯入的結果" : "展開上次匯入的結果"}
          style={iconBtn}
        >
          {res.open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </Btn>
      </div>
      {res.open && (
        <>
          <div style={{ fontSize: 11, lineHeight: 1.6 }}>
            資料 {res.range || "—"}
            <br />
            {res.n} 張（新增 {res.add}、更新 {res.upd}）
          </div>
          {notes.map((x, i) => (
            <div key={i} style={{ ...line, color: x.w ? "var(--wn)" : "var(--t2)" }}>
              {x.w ? "⚠ " : ""}
              {x.t}
              {x.fix && (
                <div>
                  <Btn
                    onClick={() => onFix(x.fix)}
                    style={{ fontSize: 10, padding: "3px 12px", marginTop: 4 }}
                  >
                    去補
                  </Btn>
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  );
};

/* ─── Main App ───────────────────────────────────────────────── */
function ProfitCenter() {
  const [theme, setTheme] = useState(() => gl(SK.theme, "light"));
  const [platform, setPlatform] = useState(() => gl(SK.platform, "overview"));
  /* 存值蓋過預設，但新欄位（posTargetNet）要從預設補進舊存檔 */
  const [slFp, setSlFp] = useState(() => fpWithDefaults(DEFAULT_FP_SL, gl(SK.slFp, {})));
  const [spFp, setSpFp] = useState(() => fpWithDefaults(DEFAULT_FP_SP, gl(SK.spFp, {})));
  /* 內部營業費／預估稅率＝全公司單一口徑（老闆 2026-08-31 明示「全通路一致」），
     唯一來源是 slFp，只在官網頁可編輯；蝦皮、門市讀同一份值、畫面上唯讀顯示。
     spFp 只留自己的淨利目標（仍同步寫入 opExpense/tax 讓備份檔向下相容）。 */
  const [slCosts, setSlCosts] = useState(() => gl(SK.slCosts, {}));
  const [spCosts, setSpCosts] = useState(() => gl(SK.spCosts, {}));
  const [slOrders, setSlOrders] = useState(() => gl(SK.slOrders, {}));
  const [spOrders, setSpOrders] = useState(() => gl(SK.spOrders, {}));
  const [commissions, setCommissions] = useState(() => gl(SK.commissions, {}));
  const [components, setComponents] = useState(() => gl(SK.components, {}));
  const [slRecipes, setSlRecipes] = useState(() => gl(SK.slRecipes, {}));
  const [spRecipes, setSpRecipes] = useState(() => gl(SK.spRecipes, {}));
  const [posOrders, setPosOrders] = useState(() => gl(SK.posOrders, {}));
  const [posCosts, setPosCosts] = useState(() => gl(SK.posCosts, {}));
  const [posRecipes, setPosRecipes] = useState(() => gl(SK.posRecipes, {}));
  /* 泛稱品項成本率 { costKey: % }：見 posRatioUnit */
  const [posRatios, setPosRatios] = useState(() => gl(SK.posRatios, {}));
  /* 門市匯入：30 分鐘內放過的報表都留著（匯過的 left＝quiet），等另一半或當參考 */
  const posHold = useRef([]);
  const posNow = useRef(posOrders);
  posNow.current = posOrders;
  /* 還在等另一半的顯示在匯入框上（posHold 是 ref，改了畫面不會動）：先講還沒匯的，都匯了才講缺一部分的 */
  const [posWait, setPosWait] = useState(null);
  const holdPos = useCallback((list) => {
    posHold.current = list;
    const by = (left) => list.filter((x) => x.left === left);
    const show = by("none").length ? by("none") : by("part");
    const range = (k) => {
      const l = show.filter((x) => x.kind === k);
      return l.length ? mdRange(l.flatMap((x) => x.days)) : null;
    };
    setPosWait(
      show.length
        ? { at: Math.min(...show.map((x) => x.at)), trans: range("trans"), orders: range("orders") }
        : null
    );
  }, []);
  /* 上次匯入的結果，三平台各留一份，存這台電腦；impDone＝剛做完的那一批 */
  const [impLast, setImpLast] = useState(() => gl(SK.impLast, {}));
  const [impDone, setImpDone] = useState(null);
  const [impBusy, setImpBusy] = useState(false);
  /* 門市通路過濾：KPI 預設只算「現場零售」（老闆 2026-08-18 定）；
     其他通路（經銷／電話／Omnichat…）仍顯示在通路表上、數字照算，勾了才計入 KPI。
     用「計入清單」而非「排除清單」：之後新出現的通路自動不計入，不會偷偷灌進零售 KPI */
  const [posIncluded, setPosIncluded] = useState(() => {
    /* 空陣列＝合法（全部不計入），要跟雲端一致，不能重整後偷偷變回 retail */
    const v = gl(SK.posIncluded, ["retail"]);
    return Array.isArray(v) ? v : ["retail"];
  });
  /* 門市運費：老闆 2026-08-19 拍板「不另計，視為含在內部營業費 % 裡」——
     勿再提運費欄位／每筆扣運費的方案 */

  const [toasts, setToasts] = useState([]);
  const toastIdRef = useRef(0);
  const [confirmBox, setConfirmBox] = useState(null);
  /* 預設期間＝當月（不是資料裡的最新月）：進來就停在這個月，沒匯報表就顯示空白 */
  const [sY, setSY] = useState(() => nowYM().y);
  const [sM, setSM] = useState(() => nowYM().m);
  const [range, setRange] = useState({ from: "", to: "" });
  const [search, setSearch] = useState("");
  const [mSearch, setMSearch] = useState("");
  const dSearch = useDebounced(search);
  const dMSearch = useDebounced(mSearch);
  const [lossOnly, setLossOnly] = useState(false);
  const [sync, setSync] = useState("connecting");
  const [cReady, setCReady] = useState(false);
  const [aReady, setAReady] = useState(false);
  const [costSort, setCostSort] = useState({ key: "soldQty", dir: "desc" });
  const [orderSort, setOrderSort] = useState({ key: "date", dir: "desc" });
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(30);
  const [dragOver, setDragOver] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const [recipeEditKey, setRecipeEditKey] = useState(null);
  /* 成本資料庫是 480px 高的捲動區：按畫面下方那幾列的配方鈕，編輯器會開在看不到的地方
     （像沒反應，要自己往下捲）。打開時把編輯器捲進來；只在打開那一下捲，之後使用者自己捲不干涉 */
  useEffect(() => {
    if (!recipeEditKey) return;
    const el = document.getElementById("recipe-editor-row");
    if (!el || !el.scrollIntoView) return;
    el.scrollIntoView({ block: "nearest" });
    /* 表頭是黏在捲動區頂端的（th 的 position:sticky）。組件多的配方在手機上（一條組件佔兩行）會比
       「捲動區扣掉表頭」還高，上面那一步貼齊捲動區頂端，標題就剛好被表頭蓋住。
       往回捲被蓋住的那一段讓標題露出來；裝不下的下半部照常在捲動區裡往下滑
       （2026-11-13 正式站：門市「禮盒包裝」8 個組件，手機上編輯器 631px、標題被蓋 37px） */
    const table = el.closest("table");
    const head = table && table.querySelector("thead th");
    const box = table && table.parentElement;
    if (head && box) {
      const covered = head.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
      if (covered > 0) box.scrollTop -= covered;
    }
  }, [recipeEditKey]);
  const [newComp, setNewComp] = useState({ name: "", price: "", cat: "" });
  /* 原料庫空的時候預設展開（引導新手），有內容則收合省空間 */
  /* null＝沒按過。以前打開網頁那一刻就決定：新電腦、新手機本機還沒有資料，原料庫每次都攤開佔半個畫面 */
  const [compOpenSet, setCompPanelOpen] = useState(null);
  const [compCatOpen, setCompCatOpen] = useState({});
  const [compSearch, setCompSearch] = useState("");
  const dCompSearch = useDebounced(compSearch);
  const [cleanupOnly, setCleanupOnly] = useState(false);
  const [soldOnly, setSoldOnly] = useState(false);
  /* 「只看未填」：打開那一刻把缺成本的鍵記成一份名單（Set），填好的那列不會瞬間消失；null＝沒開 */
  const [missKeys, setMissKeys] = useState(null);
  /* 從總覽提醒、頁首標籤直接跳到某張清單：to＝top｜loss｜miss｜channels，做完就清掉 */
  const [jump, setJump] = useState(null);
  const [posFocus, setPosFocus] = useState(null);

  const fRef = useRef({});
  const cRef = useRef(null);
  const cDoc = useRef(null);
  const prevSlMonthlyHashes = useRef({});
  const prevSpMonthlyHashes = useRef({});
  const prevPosMonthlyHashes = useRef({});
  const sTimer = useRef(null);
  /* 寫入失敗的自動重試：saveTick 變動會重新觸發存檔 effect；saveRetry 限次數 */
  const [saveTick, setSaveTick] = useState(0);
  const saveRetry = useRef(0);
  /* 同步改用「內容比對」而非時間戳：lastMetaCore＝最後一次套用／寫入的 meta 內容
     （去掉 updatedAtMs/updatedBy、鍵序無關），月份文件用 prevXMonthlyHashes 的 ordersJson 比對。
     自己的 echo 內容相同→不重套；別台的變動內容不同→一定套用——不再被 50ms 視窗、
     兩台時鐘快慢、同批 meta 先到等條件擋掉（2026-09-03 盤查 M22–M25） */
  const lastMetaCore = useRef(null);
  /* 上次跟雲端一致的設定（物件）：別台的設定送到時，拿它判斷這台改過哪幾格（mergeMeta） */
  const metaBase = useRef(null);
  /* 設定檔快滿只提醒一次；存檔一直失敗的那則通知要記 id，存成功後收掉 */
  const metaFullWarned = useRef(false);
  const saveFailToast = useRef(null);
  /* 訂單 state 是 immutable 更新：參照沒變＝內容沒變。存檔時先比參照，
     省掉三平台 5,400 筆訂單重新 groupOrdersByMonth＋逐月 JSON.stringify
     （只改一個淨利目標也會跑一次，主執行緒約 20–40ms） */
  const lastSavedOrders = useRef({ sl: null, sp: null, pos: null });
  /* 首載閘門：meta＋三個月份集合的第一份快照都到齊才 cReady；之前不寫雲端、也不收匯入／改成本 */
  const firstLoads = useRef({ meta: false, sl: false, sp: false, pos: false });
  /* 任一支監聽收到終止型錯誤就設 true：存檔 effect 看到就不寫，燈號維持紅（F12） */
  const listenerDead = useRef(false);
  /* 已送出、還沒被 server 確認的存檔輪數：>0 時燈不可轉綠、關頁要攔（F32） */
  const inFlight = useRef(0);
  const meta = useRef({
    clientId: typeof window !== "undefined" ? gcid() : "",
  });
  const [lastSyncAt, setLastSyncAt] = useState(0);

  /* toast：帶動作（復原）的通知給較長的 10 秒，時間到一樣自動消失 */
  const toast = useCallback((msg, opts = {}) => {
    const id = ++toastIdRef.current;
    const { type = "info", action, actionLabel, sticky } = opts;
    const duration = opts.duration ?? (action ? 10000 : 3500);
    setToasts((p) => [
      ...p,
      { id, msg, type, duration, action, actionLabel, sticky, removing: false },
    ]);
    /* sticky：不自動消失，等使用者關掉或程式用 id 收掉（存檔失敗用） */
    if (sticky) return id;
    setTimeout(() => {
      setToasts((p) =>
        p.map((t) => (t.id === id ? { ...t, removing: true } : t))
      );
      setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 350);
    }, duration);
    return id;
  }, []);
  const removeToast = useCallback((id) => {
    setToasts((p) =>
      p.map((t) => (t.id === id ? { ...t, removing: true } : t))
    );
    setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 350);
  }, []);

  /* 首載閘門的共用守衛：雲端首份快照到齊前的任何寫入都會被首載整份取代而靜默消失，
     以前只有匯入／還原／填成本／改參數／成本率五個入口有擋（2026-09-23 盤查 F11） */
  const cReadyRef = useRef(false);
  useEffect(() => {
    cReadyRef.current = cReady;
  }, [cReady]);
  /* 離線偵測：以前離線開頁只會一直「連線中」轉圈，叫人等燈變綠卻等不到（2026-11-03 稽核） */
  const [online, setOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine !== false
  );
  const onlineRef = useRef(online);
  useEffect(() => {
    onlineRef.current = online;
  }, [online]);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  const syncRef = useRef(sync);
  useEffect(() => {
    syncRef.current = sync;
  }, [sync]);
  const guardWrite = useCallback(
    (what) => {
      const dead = listenerDead.current;
      if (cReadyRef.current && !dead) return true;
      const bad = dead || (onlineRef.current && syncRef.current === "error");
      toast(syncMsg(dead, syncRef.current, onlineRef.current, what), {
        type: bad ? "error" : "warning",
        duration: 6000,
      });
      return false;
    },
    [toast]
  );

  /* localStorage 寫入失敗（容量滿）時提醒一次，避免無聲遺失本地快取 */
  const storageWarned = useRef(false);
  const persist = useCallback(
    (k, v) => {
      if (!sl_s(k, v) && !storageWarned.current) {
        storageWarned.current = true;
        toast("瀏覽器的本機儲存空間不足，這台裝置的暫存可能不完整（雲端同步不受影響）", {
          type: "warning",
          duration: 8000,
        });
      }
    },
    [toast]
  );

  /* 分頁名稱：宿主頁面預設叫「React」，手機分頁列／書籤只看得到那四個字。
     這裡自己設，不管貼到哪個宿主都會對（同 2026-09-11 營收戰情室的做法）。 */
  useEffect(() => {
    document.title = "利潤決策中心";
  }, []);

  useEffect(() => {
    persist(SK.theme, theme);
  }, [theme, persist]);
  /* 視窗捲軸的軌道、頁面捲過頭露出來的底，畫的是 <html> 的畫布，不在我們的根元素（data-theme 那層）裡：
     畫布預設是白的，深色主題時視窗最右邊會有一條 4px 的白邊。深色時把底色與 color-scheme 也掛到 <html>；
     淺色時清掉，維持瀏覽器原本的樣子（淺色主題不動） */
  useEffect(() => {
    const el = document.documentElement;
    if (theme === "dark") {
      el.style.backgroundColor = "#1F1E1D";
      el.style.colorScheme = "dark";
    } else {
      el.style.backgroundColor = "";
      el.style.colorScheme = "";
    }
    return () => {
      el.style.backgroundColor = "";
      el.style.colorScheme = "";
    };
  }, [theme]);
  useEffect(() => {
    persist(SK.platform, platform);
  }, [platform, persist]);
  useEffect(() => {
    persist(SK.slFp, slFp);
  }, [slFp, persist]);
  useEffect(() => {
    persist(SK.spFp, spFp);
  }, [spFp, persist]);
  useEffect(() => {
    persist(SK.slCosts, slCosts);
  }, [slCosts, persist]);
  useEffect(() => {
    persist(SK.spCosts, spCosts);
  }, [spCosts, persist]);
  /* 訂單本機快取只存最近 CACHE_MONTHS 個月（開頁先畫用；雲端是全量，首載整份取代、
     寫入要等首載到齊，所以本機少存舊月份不會刪到雲端）。三平台全存在 2026-11 已用掉
     Chrome 上限約 89%、約 12 月中寫滿（2026-11-03 稽核，老闆「全部修」） */
  useEffect(() => {
    persist(SK.slOrders, recentOrdersForCache(slOrders));
  }, [slOrders, persist]);
  useEffect(() => {
    persist(SK.spOrders, recentOrdersForCache(spOrders));
  }, [spOrders, persist]);
  useEffect(() => {
    persist(SK.commissions, commissions);
  }, [commissions, persist]);
  useEffect(() => {
    persist(SK.components, components);
  }, [components, persist]);
  useEffect(() => {
    persist(SK.slRecipes, slRecipes);
  }, [slRecipes, persist]);
  useEffect(() => {
    persist(SK.spRecipes, spRecipes);
  }, [spRecipes, persist]);
  useEffect(() => {
    persist(SK.posOrders, recentOrdersForCache(posOrders));
  }, [posOrders, persist]);
  useEffect(() => {
    persist(SK.posCosts, posCosts);
  }, [posCosts, persist]);
  useEffect(() => {
    persist(SK.posRecipes, posRecipes);
  }, [posRecipes, persist]);
  useEffect(() => {
    persist(SK.posRatios, posRatios);
  }, [posRatios, persist]);
  useEffect(() => {
    persist(SK.posIncluded, posIncluded);
  }, [posIncluded, persist]);

  /* Firebase init */
  useEffect(() => {
    try {
      const app = getApps().length ? getApp() : initializeApp(FBC);
      const auth = getAuth(app),
        db = getFirestore(app);
      cDoc.current = doc(db, FSPC.collection, FSPC.docId);
      fRef.current._db = db;
      fRef.current._slOrdDoc = doc(
        db,
        FSPC_SL_ORD.collection,
        FSPC_SL_ORD.docId
      );
      fRef.current._spOrdDoc = doc(
        db,
        FSPC_SP_ORD.collection,
        FSPC_SP_ORD.docId
      );
      fRef.current._slMonthlyColl = collection(db, SL_MONTHLY_COLL);
      fRef.current._spMonthlyColl = collection(db, SP_MONTHLY_COLL);
      fRef.current._posMonthlyColl = collection(db, POS_MONTHLY_COLL);
      setSync("connecting");
      let retry = null;
      const un = onAuthStateChanged(auth, async (u) => {
        try {
          if (!u) {
            await signInAnonymously(auth);
            return;
          }
          setAReady(true);
        } catch (e) {
          console.error("[Auth Error]", e);
          setSync("error");
          /* 登入失敗過 30 秒再試一次就好，一直試會被擋更久 */
          if (!retry)
            retry = setTimeout(() => {
              setSync("connecting");
              signInAnonymously(auth).catch((err) => {
                console.error("[Auth Error]", err);
                setSync("error");
              });
            }, 30000);
        }
      });
      return () => {
        clearTimeout(retry);
        un();
      };
    } catch (e) {
      console.error("[Firebase Init Error]", e);
      setSync("error");
    }
  }, []);

  /* Firebase load (meta + monthly collections) */
  useEffect(() => {
    if (!aReady || !cDoc.current) return;

    const parseMeta = (snap) => {
      if (!snap.exists()) return null;
      const d = snap.data();
      if (d?.payloadJson) {
        try {
          return JSON.parse(d.payloadJson);
        } catch {
          return null;
        }
      }
      if (d?.payload) return d.payload;
      return null;
    };

    /* 舊版「單一 doc → 按月拆分」的自動遷移已於 2026-03-21 完成（雲端 splitByMonth=true），
       2026-09-23 盤查 F01 拿掉：它在離線／連線慢開頁時會收到「不存在」的快取快照，
       把這台 localStorage 的舊訂單整份覆蓋雲端每個月份。真要救舊資料走下面的 forceLegacyRestore。 */

    // === LEGACY DATA RESTORE (manual via DevTools) ===
    // Usage in browser console:
    //   window.forceLegacyRestore()           -> inspect legacy docs only
    //   window.forceLegacyRestore("apply")   -> write legacy orders into monthly collections
    window.forceLegacyRestore = async (mode) => {
      try {
        console.log("[Restore] mode:", mode || "inspect");
        const slOldSnap = await getDoc(fRef.current._slOrdDoc);
        const spOldSnap = await getDoc(fRef.current._spOrdDoc);
        const slOldRaw = slOldSnap.exists() ? slOldSnap.data() : null;
        const spOldRaw = spOldSnap.exists() ? spOldSnap.data() : null;
        const parse = (raw) => {
          if (!raw) return null;
          if (raw.ordersJson) {
            try { return JSON.parse(raw.ordersJson); } catch { return null; }
          }
          return raw.orders || null;
        };
        const slLegacy = parse(slOldRaw) || {};
        const spLegacy = parse(spOldRaw) || {};
        const slCount = Object.keys(slLegacy).length;
        const spCount = Object.keys(spLegacy).length;
        const sample = (obj) =>
          Object.entries(obj)
            .slice(0, 2)
            .map(([k, v]) => ({
              k: k.length > 60 ? k.slice(0, 60) + "..." : k,
              vType: typeof v,
              vKeys: v && typeof v === "object" ? Object.keys(v).slice(0, 8) : null,
            }));
        const slSample = sample(slLegacy);
        const spSample = sample(spLegacy);
        console.log("[Restore] sl legacy count:", slCount, "sample:", slSample);
        console.log("[Restore] sp legacy count:", spCount, "sample:", spSample);
        if (mode !== "apply") {
          console.log("[Restore] inspect-only. Run forceLegacyRestore('apply') to write monthly docs.");
          return { slCount, spCount, slSample, spSample };
        }
        if (!window.confirm("Will write " + slCount + " SL + " + spCount + " SP orders into monthly collections. Proceed?")) return;
        const slByMonth = groupOrdersByMonth(slLegacy);
        const spByMonth = groupOrdersByMonth(spLegacy);
        const ms = Date.now();
        const writes = [];
        for (const [ym, orders] of Object.entries(slByMonth)) {
          writes.push(
            setDoc(doc(fRef.current._db, SL_MONTHLY_COLL, ym), {
              ordersJson: JSON.stringify(orders),
              count: Object.keys(orders).length,
              updatedAtMs: ms,
            })
          );
        }
        for (const [ym, orders] of Object.entries(spByMonth)) {
          writes.push(
            setDoc(doc(fRef.current._db, SP_MONTHLY_COLL, ym), {
              ordersJson: JSON.stringify(orders),
              count: Object.keys(orders).length,
              updatedAtMs: ms,
            })
          );
        }
        await Promise.all(writes);
        setSlOrders(slLegacy);
        setSpOrders(spLegacy);
        console.log("[Restore] DONE. Wrote", writes.length, "monthly docs.");
        return { wrote: writes.length, slCount, spCount };
      } catch (e) {
        console.error("[Restore] error:", e);
        return { error: e.message };
      }
    };
    // === END LEGACY DATA RESTORE ===

    /* 燈號只在 meta＋三個月份集合都到齊（＝cReady）時才從「連線中」轉綠：
       以前 meta 一到就轉綠，訂單集合（約 4.5MB）還在下載，
       照「等燈變綠再操作」的提示去做反而會被首份快照蓋掉（2026-09-23 盤查 F11） */
    const markFirst = (k) => {
      firstLoads.current[k] = true;
      if (Object.values(firstLoads.current).every(Boolean)) {
        setCReady(true);
        setSync((s) => (s === "connecting" ? "synced" : s));
      }
    };
    /* 監聽器收到終止型錯誤＝這台已經收不到雲端的改動：燈號轉紅、不再往雲端寫，
       免得拿本機舊快取覆蓋雲端（2026-09-23 盤查 F12） */
    const listenerDied = (label, msg) => {
      if (!listenerDead.current)
        toast(msg || `雲端讀取中斷（${label}），請重新整理頁面；在那之前的修改不會寫回雲端`, {
          type: "error",
          duration: 12000,
        });
      listenerDead.current = true;
      setSync("error");
    };

    // meta 監聽（內容比對：自己寫入的 echo 內容相同→不重套；別台改了→一定套）
    const unMeta = onSnapshot(
      cDoc.current,
      async (snap) => {
        /* 首載一律等伺服器快照：離線或連線慢時 SDK 會先給一份空的快取快照（exists=false），
           拿它當首載會把「還沒下載」誤當成「雲端沒有」（2026-09-23 盤查 F01） */
        if (snap.metadata?.fromCache && !firstLoads.current.meta) return;
        try {
          const metaData = parseMeta(snap);
          /* 開頁時雲端有設定檔、內容卻讀不出來：不能當成「雲端沒有」，否則約一秒後就拿這台的
             （新裝置是空白的）蓋掉整個成本庫。開頁之後才壞的不擋，這台的完整版會把它存回去 */
          if (
            snap.exists() &&
            !firstLoads.current.meta &&
            (!metaData || typeof metaData !== "object" || Array.isArray(metaData))
          ) {
            listenerDied("設定", "雲端的設定讀不進來，先不存也不覆蓋（雲端資料還在），請找 Claude 處理");
            markFirst("meta");
            return;
          }
          const core = metaCoreOf(metaData);
          /* 自己還沒被 server 確認的寫入（hasPendingWrites）不套用：lastMetaCore 改成
             「寫成功才推進」之後，這裡不擋會把自己 in-flight 的內容當成別台的改動重套 */
          const own = !!snap.metadata?.hasPendingWrites;
          if (metaData && !own && core !== lastMetaCore.current) {
            lastMetaCore.current = core;
            /* 逐鍵合併，不整包取代：這台剛改、還沒存出去（0.9 秒內）的那一格，
               以前會被別台剛好送到的設定蓋回舊值，而且沒有提示 */
            const base = metaBase.current || {};
            const now = {
              ...metaData,
              slFp: metaData.slFp && fpWithDefaults(DEFAULT_FP_SL, metaData.slFp),
              spFp: metaData.spFp && fpWithDefaults(DEFAULT_FP_SP, metaData.spFp),
              /* 空陣列＝合法設定（全部不計入），照樣套用才會兩台一致 */
              posIncluded: Array.isArray(metaData.posIncluded) ? metaData.posIncluded : null,
            };
            metaBase.current = now;
            /* 自己剛存的內容繞回來不算「別台」，不提示；同一次更新只提示一次 */
            let told = metaData.updatedBy === meta.current.clientId;
            const onHit = () => {
              if (told) return;
              told = true;
              setTimeout(
                () =>
                  toast("另一台剛改了同一格設定，先留你這台改的，請核對一次", {
                    type: "warning",
                    duration: 8000,
                  }),
                0
              );
            };
            const put = (setter, k) => {
              if (now[k]) setter((mine) => mergeMeta(base[k], mine, now[k], onHit));
            };
            put(setSlFp, "slFp");
            put(setSpFp, "spFp");
            put(setSlCosts, "slCosts");
            put(setSpCosts, "spCosts");
            put(setCommissions, "commissions");
            put(setComponents, "components");
            put(setSlRecipes, "slRecipes");
            put(setSpRecipes, "spRecipes");
            put(setPosCosts, "posCosts");
            put(setPosRecipes, "posRecipes");
            put(setPosRatios, "posRatios");
            put(setPosIncluded, "posIncluded");
            setLastSyncAt(Date.now());
          }
          markFirst("meta");
        } catch (e) {
          console.error("[Meta Snapshot Error]", e);
          listenerDied("設定");
          markFirst("meta");
        }
      },
      (err) => {
        console.error("[Meta Snapshot Error]", err);
        listenerDied("設定");
        markFirst("meta");
      }
    );

    /* 三個月份集合共用同一支監聽（原本三段 108 行完全同構，修一份漏兩份）：
       以每個月份 doc 的 ordersJson 內容比對——新增／修改／刪除 doc 都會被偵測到；
       hash 只在真的套用時才整組換掉，自己剛寫入的內容本來就等於 hash → 不會重套自己 */
    const listenMonthly = (coll, setter, hashesRef, key, label) => {
      /* 雲端月份 doc 讀不進來（ordersJson 空白、壞掉、不是物件）＝回 null。這種月份記在
         hashesRef.bad：存檔時不寫也不刪。以前首載跳過它卻把 hash 留著，第一次存檔就被當成
         「本機刪掉這個月」把雲端那個月刪掉（2026-11-04 複審，老闆「怎修你修」） */
      const parseMo = (json) => {
        if (!json) return null;
        try {
          const o = JSON.parse(json);
          return o && typeof o === "object" && !Array.isArray(o) ? o : null;
        } catch {
          return null;
        }
      };
      const warnBad = (yms) =>
        setTimeout(
          () =>
            toast(
              `雲端${label} ${yms.join("、")} 的訂單讀不進來：這幾個月先不存也不刪（雲端資料還在）`,
              { type: "error", duration: 15000 }
            ),
          0
        );
      let first = true;
      const done = () => {
        if (first) {
          first = false;
          markFirst(key);
        }
      };
      return onSnapshot(
        coll,
        (snapshot) => {
          /* 首載只認伺服器快照（見 meta 監聽的說明）：快取的空集合會把本機訂單清成 0 */
          if (first && snapshot.metadata?.fromCache) return;
          try {
            const prev = hashesRef.current;
            const next = {};
            snapshot.forEach((docSnap) => {
              /* 自己 in-flight 的寫入（還沒被 server 確認）：當作雲端沒變，
                 等 ack 到了 hash 也推進了，自然對得上 */
              if (docSnap.metadata?.hasPendingWrites) {
                if (prev[docSnap.id] !== undefined) next[docSnap.id] = prev[docSnap.id];
                return;
              }
              next[docSnap.id] = docSnap.data()?.ordersJson || "";
            });
            const changed =
              Object.keys(next).some((ym) => prev[ym] !== next[ym]) ||
              Object.keys(prev).some((ym) => !(ym in next));
            if (first) {
              /* 首載：雲端為準、整份取代——本機 localStorage 可能是別台改過之前的舊版，
                 不能拿來蓋雲端（2026-09-03 M26） */
              const all = {};
              const okHash = {};
              const bad = [];
              Object.entries(next).forEach(([ym, json]) => {
                const mo = parseMo(json);
                if (!mo) {
                  bad.push(ym);
                  return;
                }
                Object.assign(all, mo);
                okHash[ym] = json;
              });
              /* 讀不進來的月份不進 hash：存檔的刪除只看 hash，就不會把它刪掉 */
              hashesRef.bad = new Set(bad);
              hashesRef.current = okHash;
              setter(all);
              setLastSyncAt(Date.now());
              if (bad.length) warnBad(bad);
            } else if (changed) {
              /* 之後的快照：逐月合併，不整包取代。本機在 900ms 防抖內還沒寫出去的改動
                 （匯入／鎖定／發票覆寫／重置）不能被別台的快照沖掉（2026-09-04 delta 審查 3/3）。
                 判「本機這個月有沒有改」＝本機該月 json 是否還等於上次同步點的 hash */
              setter((local) => {
                const localBy = groupOrdersByMonth(local);
                const merged = {};
                const newHash = {};
                const newBad = [];
                let conflicts = 0;
                new Set([...Object.keys(next), ...Object.keys(localBy)]).forEach((ym) => {
                  const cloudJson = next[ym];
                  const oldHash = prev[ym];
                  const localMo = localBy[ym] || null;
                  const localJson = localMo ? JSON.stringify(localMo) : undefined;
                  const localDirty = localJson !== oldHash;
                  if (cloudJson === undefined) {
                    hashesRef.bad?.delete(ym);
                    /* 雲端沒這個月（別台重置）：本機沒改→跟著刪；本機有改→留著，之後會寫上去 */
                    if (localDirty && localMo) {
                      Object.assign(merged, localMo);
                      if (oldHash !== undefined) newHash[ym] = oldHash;
                    }
                    return;
                  }
                  if (cloudJson === oldHash) {
                    /* 雲端沒變：保留本機（可能有待寫的改動） */
                    if (localMo) Object.assign(merged, localMo);
                    newHash[ym] = cloudJson;
                    return;
                  }
                  const cloudMo = parseMo(cloudJson);
                  if (!cloudMo) {
                    /* 雲端這個月讀不進來：本機照舊、不記 hash（存檔不寫不刪），只在剛壞掉時提醒一次 */
                    if (!hashesRef.bad) hashesRef.bad = new Set();
                    if (!hashesRef.bad.has(ym)) newBad.push(ym);
                    hashesRef.bad.add(ym);
                    if (localMo) Object.assign(merged, localMo);
                    return;
                  }
                  hashesRef.bad?.delete(ym);
                  if (!localDirty || localJson === cloudJson) {
                    /* 雲端變了、本機沒改（或改成一模一樣＝自己的 ack 先到）：吃雲端 */
                    Object.assign(merged, cloudMo);
                    newHash[ym] = cloudJson;
                    return;
                  }
                  /* 兩邊都變且不同：訂單級合併，本機改過的訂單優先；
                     hash 停在舊值 → 下次存檔會把合併結果寫出去。
                     「改過」逐張跟上次同步的內容比：沒改過的用雲端版（以前整個月都用本機的，
                     別台剛更新的別張單會被蓋回舊版）；刪除也照同一條規則 */
                  conflicts++;
                  const baseMo = parseMo(oldHash) || {};
                  const mine = localMo || {};
                  const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
                  new Set([...Object.keys(cloudMo), ...Object.keys(mine)]).forEach((id) => {
                    const v = same(mine[id], baseMo[id]) ? cloudMo[id] : mine[id];
                    if (v !== undefined) merged[id] = v;
                  });
                  if (oldHash !== undefined) newHash[ym] = oldHash;
                });
                hashesRef.current = newHash;
                if (newBad.length) warnBad(newBad);
                if (conflicts)
                  setTimeout(
                    () =>
                      toast(
                        `另一台剛改過${label}的 ${conflicts} 個月份，已與本機未存檔的改動合併`,
                        { type: "warning", duration: 8000 }
                      ),
                    0
                  );
                return merged;
              });
              setLastSyncAt(Date.now());
            }
          } catch (e) {
            console.error(`[${label} Monthly Snapshot Error]`, e);
          }
          done();
        },
        (err) => {
          console.error(`[${label} Monthly Snapshot Error]`, err);
          listenerDied(label);
          done();
        }
      );
    };
    /* 最後一個參數是給人看的平台名（提示文字用）：以前傳 SL／SP／POS，
       提示會寫成「雲端SL 2026-10 的訂單讀不進來」（2026-11-12 掃描） */
    const unSl = listenMonthly(
      fRef.current._slMonthlyColl,
      setSlOrders,
      prevSlMonthlyHashes,
      "sl",
      "官網"
    );
    const unSp = listenMonthly(
      fRef.current._spMonthlyColl,
      setSpOrders,
      prevSpMonthlyHashes,
      "sp",
      "蝦皮"
    );
    const unPos = listenMonthly(
      fRef.current._posMonthlyColl,
      setPosOrders,
      prevPosMonthlyHashes,
      "pos",
      "門市"
    );

    return () => {
      unMeta();
      unSl();
      unSp();
      unPos();
    };
    // 監聽器只在登入完成時建立一次；slOrders/spOrders 僅供一次性遷移讀取
    // eslint-disable-next-line
  }, [aReady]);

  /* Firebase save (meta + only changed months) */
  useEffect(() => {
    /* cReady＝四個監聽的首份快照都到齊；在那之前本機 state 還沒跟雲端對齊，不能寫。
       不再用 applying 早退（那會把 900ms 內被遠端快照打斷的本機改動永久丟掉）：
       改由「內容比對」決定要不要寫，echo 回來內容相同就不會再寫一次 */
    if (!aReady || !cReady || !cDoc.current) return;
    /* 監聽器已經死掉＝本機收不到雲端的改動，這時寫出去等於拿舊版覆蓋雲端（F12） */
    if (listenerDead.current) {
      setSync("error");
      return;
    }
    clearTimeout(sTimer.current);
    /* 有待寫改動時燈先轉「待同步」，關分頁會被 beforeunload 攔下；
       timer 跑完發現沒東西要寫會回 synced（遠端套用造成的 900ms 閃爍可接受） */
    setSync((s) => (s === "synced" ? "pending" : s));
    sTimer.current = setTimeout(async () => {
      sTimer.current = null;
      /* 排定後、觸發前監聽器才死掉：同樣不寫、燈維持紅（複審 A2） */
      if (listenerDead.current) {
        setSync("error");
        return;
      }
      const onSuccess = [];
      try {
        const ms = Date.now();
        const db = fRef.current._db;

        const metaPl = deepClean({
          slFp,
          spFp,
          slCosts,
          spCosts,
          commissions,
          components,
          slRecipes,
          spRecipes,
          posCosts,
          posRecipes,
          posRatios,
          posIncluded,
          updatedAtMs: ms,
          updatedBy: meta.current.clientId,
        });

        const writes = [];
        /* meta 只在內容真的變了才寫（去掉時間戳比對）——從雲端套回來的內容不會被自己再寫一次 */
        /* hash／lastMetaCore／lastSavedOrders 一律「寫成功才推進」——寫入被 server 拒絕時
           記號留在舊值，下一輪存檔會自然重寫；以前在 await 之前就推進，失敗後永遠不重試
           且燈會變綠（2026-09-04 delta 審查 3/3） */
        const core = metaCoreOf(metaPl);
        if (core !== lastMetaCore.current) {
          const payloadJson = JSON.stringify(metaPl);
          /* 成本、配方、參數全在同一份文件，雲端上限 1 MiB，滿了整份都存不進去：八成就先講 */
          const pct = Math.round((new Blob([payloadJson]).size / 1048576) * 100);
          if (pct >= 80 && !metaFullWarned.current) {
            metaFullWarned.current = true;
            toast(`成本設定已用 ${pct}%，請找 Claude 處理`, { type: "warning", duration: 12000 });
          }
          writes.push(
            setDoc(
              cDoc.current,
              {
                payloadJson,
                updatedAtMs: ms,
                updatedBy: metaPl.updatedBy,
                splitByMonth: true,
                updatedAtServer: serverTimestamp(),
              },
              { merge: true }
            ).then(() => {
              lastMetaCore.current = core;
              metaBase.current = metaPl;
            })
          );
        }

        /* 三平台共用：訂單參照沒變就整段跳過（不重算月份分組、不重新序列化） */
        const pushMonthlyWrites = (orders, coll, hashesRef, refKey) => {
          if (lastSavedOrders.current[refKey] === orders) return;
          const byMonth = groupOrdersByMonth(orders);
          Object.entries(byMonth).forEach(([ym, mo]) => {
            /* 雲端這個月讀不進來：先不寫，免得用本機的版本蓋掉雲端（雲端恢復後監聽會自動接回） */
            if (hashesRef.bad?.has(ym)) return;
            const json = JSON.stringify(mo);
            if (hashesRef.current[ym] === json) return;
            writes.push(
              setDoc(doc(db, coll, ym), {
                ordersJson: json,
                count: Object.keys(mo).length,
                updatedAtMs: ms,
              }).then(() => {
                hashesRef.current[ym] = json;
              })
            );
          });
          /* 偵測已刪除的月份（重置本期／清空最後一筆） */
          Object.keys(hashesRef.current).forEach((ym) => {
            if (!byMonth[ym] && !hashesRef.bad?.has(ym)) {
              writes.push(
                deleteDoc(doc(db, coll, ym)).then(() => {
                  delete hashesRef.current[ym];
                })
              );
            }
          });
          /* 這個平台全部寫成功才記「已存過這個參照」 */
          onSuccess.push(() => {
            lastSavedOrders.current[refKey] = orders;
          });
        };
        pushMonthlyWrites(slOrders, SL_MONTHLY_COLL, prevSlMonthlyHashes, "sl");
        pushMonthlyWrites(spOrders, SP_MONTHLY_COLL, prevSpMonthlyHashes, "sp");
        pushMonthlyWrites(
          posOrders,
          POS_MONTHLY_COLL,
          prevPosMonthlyHashes,
          "pos"
        );

        const clearFail = () => {
          saveRetry.current = 0;
          if (!saveFailToast.current) return;
          removeToast(saveFailToast.current);
          saveFailToast.current = null;
        };
        if (!writes.length) {
          onSuccess.forEach((f) => f());
          /* 改回原本的數字＝跟雲端一樣，「還沒存到」那則通知也要收掉 */
          if (!listenerDead.current && inFlight.current === 0) clearFail();
          /* 前一輪還在寫（inFlight>0）就維持「儲存中」，由那一輪完成時轉綠 */
          setSync(
            listenerDead.current ? "error" : inFlight.current > 0 ? "saving" : "synced"
          );
          return;
        }
        setSync("saving");
        /* 兩輪存檔重疊時，先完成的那輪不可把燈設綠——後一輪還在上傳，
           這時關分頁會丟掉最後一次修改（2026-09-23 盤查 F32） */
        inFlight.current += 1;
        try {
          await Promise.all(writes);
        } finally {
          inFlight.current -= 1;
        }
        onSuccess.forEach((f) => f());
        clearFail();
        setLastSyncAt(Date.now());
        if (listenerDead.current) setSync("error");
        else if (inFlight.current === 0 && !sTimer.current) setSync("synced");
      } catch (e) {
        console.error("[Save Error]", e);
        /* 記號都沒推進，下一輪存檔會自然重寫。這裡只負責亮紅燈＋排一次自動重試
           （最多兩次；再失敗就等使用者下一個動作再觸發） */
        setSync("error");
        if (saveRetry.current < 2) {
          saveRetry.current += 1;
          setTimeout(() => setSaveTick((t) => t + 1), 5000);
        } else {
          /* 自動重試也失敗：講清楚還沒存到，給一顆鈕再存（次數歸零，按下去又有三次機會） */
          if (saveFailToast.current) removeToast(saveFailToast.current);
          saveFailToast.current = toast("剛剛的修改還沒存到雲端，先不要關這一頁", {
            type: "error",
            sticky: true,
            actionLabel: "再存一次",
            action: () => {
              saveFailToast.current = null;
              saveRetry.current = 0;
              setSaveTick((t) => t + 1);
            },
          });
        }
      }
    }, 900);
    return () => {
      clearTimeout(sTimer.current);
      sTimer.current = null;
    };
  }, [
    saveTick,
    slFp,
    spFp,
    slCosts,
    spCosts,
    slOrders,
    spOrders,
    commissions,
    components,
    slRecipes,
    spRecipes,
    posOrders,
    posCosts,
    posRecipes,
    posRatios,
    posIncluded,
    aReady,
    cReady,
    toast,
    removeToast,
  ]);

  /* 還有沒寫出去的改動（timer 待跑／儲存中／失敗）時關分頁要攔：以前 900ms 內
     關掉分頁＝雲端沒收到、重開又被首載快照蓋回去，燈卻一直顯示已同步 */
  useEffect(() => {
    const h = (e) => {
      const s = syncRef.current;
      if (
        sTimer.current ||
        inFlight.current > 0 ||
        s === "pending" ||
        s === "saving" ||
        s === "error"
      ) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, []);

  /* 匯入時的缺欄警告：平台改欄名時，缺席的金額欄會被靜默當 0，
     報表照樣說「已匯入 N 筆」。這支把缺席的關鍵欄一次講清楚 */
  const warnMissingCols = (pairs, hdrs, name = "報表") => {
    const miss = pairs.filter(([, i]) => i === undefined || i === -1).map(([n]) => n);
    if (!miss.length) return [];
    console.warn("[匯入] 缺少關鍵欄位", miss, "實際檔頭：", hdrs);
    toast(
      `⚠ 這份${name}缺少關鍵欄位：${miss.join("、")}——相關數字會失真。請確認匯出時有勾這些欄位`,
      { type: "warning", duration: 12000 }
    );
    return [{ w: true, t: `${name}缺少欄位：${miss.join("、")}，相關數字會失真，請重新匯出再匯一次` }];
  };

  /* 這一批匯入（可能好幾份檔）每個平台記一份：動到哪些單、合併前的樣子、要講的事。
     三個解析函式只負責填，等全部合併完、畫面更新後才一次整理成「上次匯入」（見 impDone 那支 effect）。
     合併寫在 functional updater 裡，可能會重跑，所以一律用 Set 收 */
  const impBatch = useRef({ recs: {}, half: null });
  const impRec = (pf) => {
    const { recs } = impBatch.current;
    if (!recs[pf])
      recs[pf] = {
        ids: new Set(),
        stale: new Set(),
        part: new Set(),
        dates: [],
        last: "",
        prev: null,
        late: [],
      };
    return recs[pf];
  };

  /* ─── Shopline CSV/XLSX Parser ─────────────────────────────── */
  const processSLParsed = (parsed) => {
    if (!Array.isArray(parsed) || parsed.length < 2) {
      toast("這個檔案讀不到資料（空檔，或不是訂單報表）", { type: "error" });
      return;
    }
    const hdrs = parsed[0].map((h) => safeText(h).replace(/^\uFEFF/, ""));
    const idx = (n) => nzIndex(hdrs, n);
    const idxF = (a, b) => {
      const i = idx(a);
      return i !== -1 ? i : idx(b);
    };

    const im = {
      cartId: idx("購物車編號"),
      orderId: idx("訂單號碼"),
      /* 不再後備「訂單成立於」：真實報表那一欄是來源（前台購物網站／後台-手動建立），
         不是日期；以前缺「訂單日期」時會整批靜默落進 1970（F31） */
      date: idx("訂單日期"),
      status: idx("訂單狀態"),
      payMethod: idx("付款方式"),
      delivery: idx("送貨方式"),
      subtotal: idx("訂單小計"),
      shippingFee: idx("運費"),
      discount: idx("優惠折扣"),
      creditOffset: idx("折抵購物金"),
      pointOffset: idx("點數折現"),
      total: idx("訂單合計"),
      paidTotal: idx("付款總金額"),
      refunded: idx("已退款金額"),
      prodName: idx("商品名稱"),
      option: idx("選項"),
      prodId: idx("商品貨號"),
      qty: idx("數量"),
      unitPrice: idxF("商品結帳價", "商品原價"),
      prodType: idx("商品類型"),
      addOnType: idx("加購品類型"),
      itemDiscount: idx("商品折扣金額"),
      orderShare: idx("全單折扣金額"),
      creditShare: idx("折抵購物金分攤"),
      pointShare: idx("點數折現分攤"),
      taxExempt: idx("發票稅別"),
      invoiceStatus: idx("發票狀態"),
      returnId: idx("退貨單編號"),
    };

    /* 檔頭指紋：官網報表一定有「送貨方式」或「購物車編號」；門市 POS 訂單明細沒有、
       蝦皮有「商品ID」——丟錯分頁不能靜默當官網單套費率。要排在「找不到必要欄位」前面：
       蝦皮報表沒有「訂單號碼」欄，排後面這句永遠輪不到（匯入時會先看檔頭分流，這裡是第二道） */
    if (idx("商品ID") > -1) {
      toast("這份是蝦皮報表（有「商品ID」欄），請切到蝦皮分頁再匯入", {
        type: "error",
        duration: 8000,
      });
      return;
    }
    if (im.orderId === -1 || im.date === -1) {
      toast("找不到必要欄位（訂單號碼／訂單日期），請確認是官網（SHOPLINE）的訂單報表", {
        type: "error",
        duration: 8000,
      });
      return;
    }
    if (im.delivery === -1 && im.cartId === -1) {
      toast(
        "這份缺「送貨方式／購物車編號」欄，不像官網報表——若是門市 POS 訂單明細請切到門市分頁",
        { type: "error", duration: 8000 }
      );
      return;
    }
    /* 金額關鍵欄缺席只會靜默當 0（營收 0、成本照扣＝整批顯示虧損），必須講出來 */
    const colNotes = warnMissingCols(
      [
        ["訂單狀態", im.status],
        ["付款總金額／訂單合計", im.paidTotal > -1 ? im.paidTotal : im.total],
        ["商品結帳價／商品原價", im.unitPrice],
        ["數量", im.qty],
        /* 退款、免稅、贈品靠這三欄判斷，少了不會報錯、只會算錯 */
        ["已退款金額", im.refunded],
        ["發票狀態", im.invoiceStatus],
        ["商品類型", im.prodType],
      ],
      hdrs,
      "官網報表"
    );

    const newOrders = {};

    for (let i = 1; i < parsed.length; i++) {
      const row = parsed[i];
      if (!row || row.length < 5) continue;

      const rawOrderId = safeText(row[im.orderId]);
      if (!rawOrderId) continue;

      const cartId = im.cartId > -1 ? safeText(row[im.cartId]) : rawOrderId;
      const groupKey = cartId || rawOrderId;

      const date = normDate(row[im.date]);

      const rowRevenue = () =>
        numOrZero(
          im.paidTotal > -1
            ? row[im.paidTotal]
            : im.total > -1
            ? row[im.total]
            : 0
        );
      const rowVoucher = () =>
        numOrZero(im.discount > -1 ? row[im.discount] : 0) +
        numOrZero(im.creditOffset > -1 ? row[im.creditOffset] : 0) +
        numOrZero(im.pointOffset > -1 ? row[im.pointOffset] : 0);
      const rowShipping = () =>
        numOrZero(im.shippingFee > -1 ? row[im.shippingFee] : 0);
      const rowRefunded = () =>
        numOrZero(im.refunded > -1 ? row[im.refunded] : 0);

      if (!newOrders[groupKey]) {
        const statusRaw = im.status > -1 ? safeText(row[im.status]) : "";
        /* 不課稅：發票稅別「免稅」或「零稅率」（海外出口單，例「零稅率-非經海關出口」），
           或發票狀態「待開立」。零稅率比照待開立不扣 6.2%（老闆 2026-09-23 裁示；
           真實報表的稅別只出現過 應稅／零稅率／空白，「免稅」從沒出現過） */
        const taxType = im.taxExempt > -1 ? safeText(row[im.taxExempt]) : "";
        const isTaxExempt =
          /免稅|零稅率/.test(taxType) ||
          (im.invoiceStatus > -1 &&
            safeText(row[im.invoiceStatus]) === "待開立");
        const hasReturn = im.returnId > -1 && safeText(row[im.returnId]) !== "";
        const payMethod = im.payMethod > -1 ? safeText(row[im.payMethod]) : "";
        const delivMethod = im.delivery > -1 ? safeText(row[im.delivery]) : "";

        newOrders[groupKey] = {
          orderId: rawOrderId,
          date,
          status: statusRaw,
          revenue: rowRevenue(),
          voucherAmount: rowVoucher(),
          shippingIncome: rowShipping(),
          /* 已退款金額：全額退視同取消、部分退以淨額入帳（slData／slMonthly 同一判斷） */
          refunded: rowRefunded(),
          paymentMethod: payMethod,
          deliveryMethod: delivMethod,
          isTaxExempt,
          hasReturn,
          items: [],
          _orderIds: [rawOrderId],
        };
      } else if (!newOrders[groupKey]._orderIds.includes(rawOrderId)) {
        // 同一購物車內的另一張訂單：金額累加，避免只取第一張造成漏算。
        // 但這張自己是取消／刪除就不累加金額——否則整組會「非全對即全錯」
        // （狀態／免稅／退貨旗標仍只取第一張，至少讓金額是對的）
        newOrders[groupKey]._orderIds.push(rawOrderId);
        const rowStatus = im.status > -1 ? safeText(row[im.status]) : "";
        if (!rowStatus.includes("取消") && !rowStatus.includes("刪除")) {
          newOrders[groupKey].revenue += rowRevenue();
          newOrders[groupKey].voucherAmount += rowVoucher();
          newOrders[groupKey].shippingIncome += rowShipping();
          newOrders[groupKey].refunded += rowRefunded();
        }
      }

      const prodName =
        im.prodName > -1 ? safeText(row[im.prodName]) : "未知商品";
      const option = im.option > -1 ? safeText(row[im.option]) : "";
      const qty = parseInt(im.qty > -1 ? row[im.qty] || 1 : 1, 10) || 1;
      const price = numOrZero(im.unitPrice > -1 ? row[im.unitPrice] : 0);
      const prodType = im.prodType > -1 ? safeText(row[im.prodType]) : "商品";
      const addOnType = im.addOnType > -1 ? safeText(row[im.addOnType]) : "";
      const isGift = prodType === "贈品";

      if (!prodName) continue;

      const costKey = `${prodName}_${option}`.trim();

      /* 逐列分攤：商品折扣（任選幾件幾折）＋全單折扣＋購物金＋點數（報表已按商品行攤好），
         商品表營收要扣掉才對得上訂單營收。以前漏了商品折扣，打折的那支茶毛利會偏高（2026-12-23） */
      const share =
        numOrZero(im.itemDiscount > -1 ? row[im.itemDiscount] : 0) +
        numOrZero(im.orderShare > -1 ? row[im.orderShare] : 0) +
        numOrZero(im.creditShare > -1 ? row[im.creditShare] : 0) +
        numOrZero(im.pointShare > -1 ? row[im.pointShare] : 0);
      newOrders[groupKey].items.push({
        key: costKey,
        name: prodName,
        option,
        qty,
        price,
        share,
        isGift,
        isAddOn: prodType === "加購品",
        addOnType,
      });
    }

    const rec = impRec("shopline");
    setSlOrders((p) => {
      if (!rec.prev) rec.prev = p;
      const merged = { ...p };
      /* 成員單號索引：同一購物車的任何一張單號都指回同一筆儲存紀錄，
         避免之後的部分報表（只含 cart 內另一張單）被誤判為新訂單而重複入帳 */
      const memberIdx = {};
      Object.entries(merged).forEach(([sk, o]) => {
        (o.memberIds || [o.orderId]).forEach((id) => {
          memberIdx[id] = sk;
        });
      });
      Object.values(newOrders).forEach((order) => {
        const { _orderIds, ...clean } = order;
        let sk = clean.orderId;
        for (const id of _orderIds) {
          if (memberIdx[id]) {
            sk = memberIdx[id];
            break;
          }
        }
        const old = merged[sk];
        rec.ids.add(sk);
        /* 部分重匯防護：本次檔案缺了該購物車既有成員單號時，
           整筆覆蓋會讓缺席成員的營收靜默消失——保留舊合併紀錄不動 */
        if (
          old?.memberIds &&
          old.memberIds.some((id) => !_orderIds.includes(id))
        ) {
          rec.part.add(sk);
          return;
        }
        /* 選到之前下載的舊檔：已取消、已完成的單不能退回「處理中」，留手上這張 */
        if (old && isStaleRow(old, clean)) {
          rec.stale.add(sk);
          return;
        }
        /* 吸收同購物車先前被分開儲存的舊紀錄（歷史資料時期產生），
           避免同一張單同時存在於合併紀錄與獨立紀錄而重複入帳 */
        _orderIds.forEach((id) => {
          const otherKey = memberIdx[id];
          if (otherKey && otherKey !== sk && merged[otherKey]) {
            delete merged[otherKey];
          }
        });
        clean.orderId = sk;
        clean.memberIds = [
          ...new Set([...(old?.memberIds || []), ..._orderIds]),
        ];
        clean.memberIds.forEach((id) => {
          memberIdx[id] = sk;
        });
        /* 重匯同單：保留既有快照，避免鎖定的歷史參數被靜默清除 */
        merged[sk] = withOldSnapshot(old, clean);
      });
      return merged;
    });
    Object.values(newOrders).forEach((o) => rec.dates.push(String(o.date)));
    /* 比不到費率表的送貨／付款方式：不再無聲套預設，匯入時點名一次（明細列也會標 ⚠） */
    const unkDlv = new Set();
    const unkPay = new Set();
    Object.values(newOrders).forEach((o) => {
      if (
        !slSF(o.deliveryMethod) &&
        !slIntl(o.deliveryMethod) &&
        slShipRate(o.deliveryMethod) === null
      )
        unkDlv.add(o.deliveryMethod || "（空白）");
      if (slPayRate(o.paymentMethod) === null)
        unkPay.add(o.paymentMethod || "（空白）");
    });
    const noDateSl = Object.values(newOrders).filter((o) =>
      String(o.date).startsWith("1970")
    ).length;
    const intlFree = Object.values(newOrders).filter(
      (o) =>
        !slSF(o.deliveryMethod) &&
        slIntl(o.deliveryMethod) &&
        !(numOrZero(o.shippingIncome) > 0) &&
        !String(o.status || "").includes("取消")
    ).length;
    /* 合併完才回答（rec.part 在 updater 裡收） */
    rec.late.push(() => [
      ...colNotes,
      noDateSl && {
        w: true,
        t: `${noDateSl} 張讀不到訂單日期（暫歸 1970-01），請確認匯出時有勾「訂單日期」`,
      },
      unkDlv.size && {
        w: true,
        t: `送貨方式「${[...unkDlv].join("、")}」不在運費表，運費成本先用 ${SL_SHIP_FALLBACK} 元算`,
      },
      unkPay.size && {
        w: true,
        t: `付款方式「${[...unkPay].join("、")}」不在費率表，手續費先用 2.2% 算`,
      },
      intlFree && {
        w: true,
        t: `${intlFree} 張海外免運單的運費成本記 0，實際有付運費，淨利會偏高`,
      },
      rec.part.size && {
        t: `${rec.part.size} 筆合併結帳的單，這份報表只有其中幾張，先留原本的；要更正請匯日期完整的報表`,
      },
    ]);
  };

  /* ─── Shopee CSV/XLSX Parser ────────────────────────────────── */
  const processSPParsed = (parsed) => {
    if (!Array.isArray(parsed) || parsed.length < 2) {
      toast("這個檔案讀不到資料（空檔，或不是訂單報表）", { type: "error" });
      return;
    }
    const hdrs = parsed[0].map((h) => safeText(h).replace(/^\uFEFF/, ""));
    const idx = (n) => nzIndex(hdrs, n);
    const idxF = (a, b) => {
      const i = idx(a);
      return i !== -1 ? i : idx(b);
    };

    const im = {
      orderId: idx("訂單編號"),
      date: idx("訂單成立日期"),
      status: idx("訂單狀態"),
      refundStatus: idx("退貨 / 退款狀態"),
      grossPrice: idx("商品總價"),
      buyerTotal: idx("買家總支付金額"),
      coinDiscount: idx("蝦幣折抵"),
      platformSubsidy: idx("蝦皮補貼金額"),
      platformShippingSubsidy: idx("蝦皮補助運費"),
      sellerVoucher: idxF("賣場優惠券", "賣家負擔優惠券"),
      platformVoucher: idxF("優惠券", "蝦皮負擔優惠券"),
      sellerCoinCashback: idxF("賣家蝦幣回饋券", "賣家負擔蝦幣回饋券"),
      txFee: idx("成交手續費"),
      otherFee: idx("其他服務費"),
      paymentFee: idx("金流與系統處理費"),
      prodName: idx("商品名稱"),
      optName: idx("商品選項名稱"),
      prodId: idx("商品ID"),
      optId: idx("規格ID"),
      qty: idx("數量"),
      activityPrice: idx("商品活動價格"),
      /* 部分退款要靠它分辨「退了哪幾件」（F04）；缺欄時退回用買家實付判斷 */
      retQty: idx("退貨數量"),
    };

    /* 檔頭指紋：官網／門市報表丟到蝦皮分頁要擋下來（排在「找不到必要欄位」前面才輪得到） */
    if (idx("購物車編號") > -1 || idx("送貨方式") > -1) {
      toast("這份是官網報表（有「送貨方式／購物車編號」欄），請切到官網分頁再匯入", {
        type: "error",
        duration: 8000,
      });
      return;
    }
    if (idx("交易號碼") > -1) {
      toast("這份是門市報表（有「交易號碼」欄），請切到門市分頁再匯入", {
        type: "error",
        duration: 8000,
      });
      return;
    }
    if (im.orderId === -1 || im.date === -1) {
      toast("找不到必要欄位（訂單編號／訂單成立日期），請確認是蝦皮的訂單報表", {
        type: "error",
        duration: 8000,
      });
      return;
    }
    /* 金額關鍵欄缺席＝算出來的錢一定錯（手續費少扣＝淨利虛高、退款狀態讀不到＝
       退款單全算營收），但程式只會靜默當 0。只警告這幾欄，避免警報疲勞 */
    const colNotes = warnMissingCols([
      ["訂單狀態", im.status],
      ["退貨 / 退款狀態", im.refundStatus],
      ["商品總價", im.grossPrice],
      ["成交手續費", im.txFee],
      ["金流與系統處理費", im.paymentFee],
      ["數量", im.qty],
    ], hdrs, "蝦皮報表");

    const newOrders = {};
    const rec = impRec("shopee");
    rec.late.push(() => colNotes);

    for (let i = 1; i < parsed.length; i++) {
      const row = parsed[i];
      if (!row || row.length < 5) continue;
      const orderId = safeText(row[im.orderId]);
      if (!orderId) continue;
      const date = normDate(row[im.date]);
      /* 蝦皮的下單時間有幾點幾分：月底當天匯的，看得出最後幾小時的單還沒進來 */
      const hm = /\d{1,2}:\d{2}/.exec(safeText(row[im.date]))?.[0];
      if (hm && `${date} ${hm}` > rec.last) rec.last = `${date} ${hm}`;

      if (!newOrders[orderId]) {
        const rawGross =
          numOrZero(im.grossPrice > -1 ? row[im.grossPrice] : 0) +
          numOrZero(im.coinDiscount > -1 ? row[im.coinDiscount] : 0) +
          numOrZero(im.platformSubsidy > -1 ? row[im.platformSubsidy] : 0) +
          numOrZero(im.platformVoucher > -1 ? row[im.platformVoucher] : 0);

        newOrders[orderId] = {
          orderId,
          date,
          status: im.status > -1 ? safeText(row[im.status]) : "",
          refundStatus:
            im.refundStatus > -1 ? safeText(row[im.refundStatus]) : "",
          grossPrice: rawGross,
          buyerTotal: numOrZero(im.buyerTotal > -1 ? row[im.buyerTotal] : 0),
          sellerVoucher: numOrZero(
            im.sellerVoucher > -1 ? row[im.sellerVoucher] : 0
          ),
          platformVoucher: 0,
          coinOffset: 0,
          sellerCoinCashback: numOrZero(
            im.sellerCoinCashback > -1 ? row[im.sellerCoinCashback] : 0
          ),
          exactOrderFee:
            numOrZero(im.txFee > -1 ? row[im.txFee] : 0) +
            numOrZero(im.otherFee > -1 ? row[im.otherFee] : 0) +
            numOrZero(im.paymentFee > -1 ? row[im.paymentFee] : 0),
          items: [],
        };
      }

      newOrders[orderId].items.push({
        key: `${im.prodId > -1 ? safeText(row[im.prodId]) : ""}_${
          im.optId > -1 ? safeText(row[im.optId]) : ""
        }`,
        qty: parseInt(im.qty > -1 ? row[im.qty] || 1 : 1, 10) || 1,
        name: im.prodName > -1 ? safeText(row[im.prodName]) : "未知商品",
        option: im.optName > -1 ? safeText(row[im.optName]) : "",
        activityPrice: numOrZero(
          im.activityPrice > -1 ? row[im.activityPrice] : 0
        ),
        ...(im.retQty > -1
          ? { retQty: parseInt(row[im.retQty], 10) || 0 }
          : {}),
      });
    }

    setSpOrders((p) => {
      if (!rec.prev) rec.prev = p;
      const merged = { ...p };
      Object.values(newOrders).forEach((order) => {
        const old = merged[order.orderId];
        rec.ids.add(order.orderId);
        /* 選到之前下載的舊檔：已取消、已完成的單不能退回「運送中」，留手上這張 */
        if (old && isStaleRow(old, order)) {
          rec.stale.add(order.orderId);
          return;
        }
        /* 重匯同單：保留既有快照，避免鎖定的歷史參數被靜默清除 */
        merged[order.orderId] = withOldSnapshot(old, order);
      });
      return merged;
    });
    Object.values(newOrders).forEach((o) => rec.dates.push(String(o.date)));
  };

  /* ─── 門市 POS 解析（交易明細＋POS訂單明細，兩份 join） ────── */
  const posHeaderIdx = (head) => {
    const idx = {};
    head.forEach((h, i) => {
      const k = POS_COLS[posCol(h)];
      if (k) idx[k] = i;
    });
    return idx;
  };

  /* 門市匯入：兩種報表各自合成一份再對起來（planPosFiles 決定用哪幾份） */
  const processPOSParsed = (tFiles, oFiles) => {
    /* 少欄位以前完全不講：發票判定全變未開、數量全變 1 都看不出來。每份檔各自查，合起來會看不出誰少了 */
    const part = (kind, files, need) => {
      /* 重放一份都匯過的交易明細時，沒有訂單明細要讀（商品沿用帳上的） */
      const rows = joinPosFiles(files) || [[]];
      const lack = need.filter((n) => files.some((x) => !x.used && !x.cols.includes(n)));
      return {
        rows,
        idx: posHeaderIdx(rows[0]),
        colNotes: warnMissingCols(
          lack.map((n) => [n, -1]),
          rows[0],
          `門市${POS_FILE[kind]}`
        ),
      };
    };
    const have = {
      trans: part("trans", tFiles, [
        "交易類別",
        "訂單狀態",
        "付款方式",
        "訂單合計",
        "交易備註",
        "統一編號",
        "發票號碼",
      ]),
      orders: part("orders", oFiles, ["訂單合計", "訂單狀態", "選項", "商品結帳價", "數量"]),
    };

    /* 1) 交易明細 → 每張訂單的通路/發票/備註（結清為主、退貨標記） */
    const tIdx = have.trans.idx;
    const head = {};
    let refundNoTxAmt = false;
    for (let i = 1; i < have.trans.rows.length; i++) {
      const r = have.trans.rows[i];
      if (!r || !r.length) continue;
      const oid = safeText(r[tIdx.orderId]).replace(/^#/, "");
      if (!oid) continue;
      const txType = safeText(r[tIdx.txType]);
      const isRefund = txType.includes("退貨") || txType.includes("退款");
      const rec =
        head[oid] ||
        (head[oid] = {
          payMethod: "",
          date: "",
          remark: "",
          staff: "",
          taxId: "",
          invoiceNo: "",
          refunded: false,
          refundAmt: 0,
          status: "",
          total: 0,
          chan: "",
          refDate: "",
          refunds: {},
        });
      if (isRefund) {
        /* 退貨列要讀「交易金額」（負數＝這次退了多少）；「訂單合計」在退貨列印的是
           正的整單總額，拿它當退款額會讓部分退貨一律被判成全額退款（2026-09-23 盤查 F10）。
           缺「交易金額」欄時才退回訂單合計，並在匯入完點名 */
        rec.refunded = true;
        /* 還沒收款就取消的預訂單，退貨列金額是 0、狀態「已取消」：不讀狀態會被當成退 0 元，
           整張營收一直留在帳上 */
        if (safeText(r[tIdx.status]).includes("取消")) rec.cancelled = true;
        const noAmt = !safeText(r[tIdx.txAmt]);
        if (noAmt) refundNoTxAmt = true;
        const amt = Math.abs(numOrZero(r[noAmt ? tIdx.total : tIdx.txAmt]));
        /* 以交易號碼為鍵記每一筆退貨：重疊的匯出窗口重複出現同一列不重算，
           不同月份的兩次部分退貨則會相加（複審 A4）。沒有交易號碼才直接累加 */
        const txKey = tIdx.txId !== undefined ? safeText(r[tIdx.txId]) : "";
        if (txKey) rec.refunds[txKey] = amt;
        else rec.refundAmt += amt;
        /* 退貨日只當最後的後備（沒有結清列、也沒有訂單明細日期時才用），
           不可蓋過訂單明細的訂單日期（複審 A3） */
        {
          const nd = normDate(safeText(r[tIdx.txDate]));
          if (!rec.refDate && safeText(r[tIdx.txDate]) && !nd.startsWith("1970"))
            rec.refDate = nd;
        }
        continue;
      }
      /* 通路標記跟付款工具分開記：預訂列選了「經銷／合作／企業…」、結清改用轉帳或現金時，
         以前最後一列蓋掉前一列，35,000 的經銷單被記成現場零售（2026-09-23 盤查 F03）。
         非退貨列裡第一個非零售的通路標記優先；付款方式照舊存最後一列（明細顯示用） */
      const side = txType.includes("預訂") ? "bk" : "pd";
      rec[side] = rec[side] || {};
      POS_PAY.forEach((k) => {
        rec[side][k] = safeText(r[tIdx[k]]) || rec[side][k] || "";
      });
      const pcRow = posChannelOf(safeText(r[tIdx.payMethod]));
      if (pcRow !== "retail" && !rec.chan) rec.chan = pcRow;
      rec.payMethod = safeText(r[tIdx.payMethod]) || rec.payMethod;
      /* normDate 對空字串會回 1970-01-01（truthy），舊寫法 `|| rec.date` 是死碼：
         交易日期空白時會把已對到的日期蓋成 1970。空白就保留前一列的日期。
         註：rec.total 用「覆蓋」是對的——交易明細的「訂單合計」每一列都是整單總額，
         改成累加會讓預訂＋結清的單營收翻倍（2026-09-03 用 7 份真實檔驗過） */
      const txDateRaw = safeText(r[tIdx.txDate]);
      /* 認列月＝預訂月（老闆 2026-09-23 裁示，與 09-07「已確認未付款的預訂單照算」同一個邏輯）：
         同一張單取最早的非退貨交易日，之後的結清列不會把它往後搬 */
      if (txDateRaw) {
        const nd = normDate(txDateRaw);
        /* 讀不懂的日期 normDate 會回 1970，不能讓它當成「最早」 */
        if (!nd.startsWith("1970") && (!rec.date || nd < rec.date)) rec.date = nd;
      }
      rec.remark = safeText(r[tIdx.remark]) || rec.remark;
      rec.staff =
        (tIdx.staff !== undefined ? safeText(r[tIdx.staff]) : "") || rec.staff;
      rec.taxId = safeText(r[tIdx.taxId]) || rec.taxId;
      rec.status = safeText(r[tIdx.status]) || rec.status;
      rec.total = numOrZero(r[tIdx.total]) || rec.total;
      rec.invoiceNo = safeText(r[tIdx.invoiceNo]) || rec.invoiceNo;
    }

    /* 退款額＝各筆退貨（以交易號碼去重）＋沒有交易號碼的直接累加 */
    Object.values(head).forEach((rec) => {
      rec.refundAmt += Object.values(rec.refunds).reduce((a, v) => a + v, 0);
    });

    /* 2) 訂單明細 → 商品行 */
    const oIdx = have.orders.idx;
    const built = {};
    for (let i = 1; i < have.orders.rows.length; i++) {
      const r = have.orders.rows[i];
      if (!r || !r.length) continue;
      const oid = safeText(r[oIdx.orderId]).replace(/^#/, "");
      const nm = safeText(r[oIdx.prodName]);
      if (!oid || !nm) continue;
      const opt = safeText(r[oIdx.option]);
      const total = numOrZero(r[oIdx.total]);
      if (!built[oid])
        built[oid] = {
          orderId: oid,
          revenue: 0,
          status: safeText(r[oIdx.status]),
          orderDate: normDate(safeText(r[oIdx.orderDate])),
          items: [],
        };
      if (total > 0 && !built[oid].revenue) built[oid].revenue = total;
      /* 數量：空白才回退 1；明確的 0／小數照實保留（parseInt||1 會把 0 和 1.5 都變 1） */
      const qRaw = safeText(r[oIdx.qty]);
      const qNum = parseFloat(qRaw);
      built[oid].items.push({
        key: `${nm}_${opt}`,
        name: nm,
        option: opt,
        qty: qRaw === "" || Number.isNaN(qNum) ? 1 : qNum,
        price: numOrZero(r[oIdx.price]),
      });
    }

    /* 3) join：以訂單號碼串起來。交易有、明細沒有（早開單晚付款、明細範圍沒抓到）
       的訂單不丟——先以「無商品明細」入帳，營收照算、毛利排除；下次補匯明細會自動補齊 */
    const orphanTrans = [];
    /* 本次窗口只出現「退貨列」（沒有結清列、明細也沒抓到）的舊單：不能把先前入帳的營收覆蓋成 0，
       merge 時要用舊單重算淨額（見下方 setPosOrders） */
    const refundOnlyIds = new Set();
    const newOrders = {};
    const unknownPay = new Set();
    Object.entries(head).forEach(([oid, h]) => {
      const b = built[oid];
      if (!b) orphanTrans.push(oid);
      if (!b && !h.total && h.refunded) refundOnlyIds.add(oid);
      const channel = h.chan || posChannelOf(h.payMethod);
      if (
        channel === "retail" &&
        h.payMethod &&
        !POS_RETAIL_PAY_KNOWN.test(h.payMethod)
      )
        unknownPay.add(h.payMethod);
      const inv = posInvoiceOf({
        invoiceNo: h.invoiceNo,
        taxId: h.taxId,
        remark: h.remark,
        channel,
      });
      /* 退貨抵銷：淨額 = 結清 − 退貨。淨額 ≤0 ＝全額退（整單排除）；>0 ＝部分退貨，以淨額入帳
         （成本仍以全部商品計，明細裡會標示供人工複核） */
      const grossTotal = b?.revenue || h.total || 0;
      const netTotal = grossTotal - (h.refundAmt || 0);
      const fullRefund = h.refunded && (netTotal <= 0 || !!h.cancelled);
      const partialRefund = h.refunded && !fullRefund;
      /* 兩份不是同一天匯的，狀態看走得比較後面的那份 */
      const hs = h.cancelled ? "已取消" : h.status;
      const st = `${b && orderStage(b.status) >= orderStage(hs) ? b.status : hs || b?.status || ""}${
        fullRefund ? " 已退款" : partialRefund ? " 含部分退貨" : ""
      }`;
      newOrders[oid] = {
        orderId: oid,
        date: h.date || b?.orderDate || h.refDate || "",
        status: st,
        channel,
        payMethod: h.payMethod,
        staff: h.staff,
        hasInvoice: inv.has,
        invoiceSrc: inv.src,
        invoiceNo: h.invoiceNo,
        taxId: h.taxId,
        remark: h.remark,
        revenue: partialRefund ? netTotal : grossTotal,
        refundAmt: h.refundAmt || 0,
        refunds: h.refunds,
        /* 退款前的整單金額：merge 時要跟舊單的退款合併重算（存檔前會刪掉） */
        _gross: grossTotal,
        _cancelled: !!h.cancelled,
        _bk: h.bk,
        _pd: h.pd,
        items: b ? b.items : [],
      };
    });
    /* 反向孤兒：訂單明細有、交易明細沒有（多半是還沒付款、或交易明細範圍沒抓到）。
       不能當營收入帳（沒收到錢），但也不能靜默吞掉——列出來提醒 */
    const orphanBuilt = Object.keys(built).filter((oid) => !head[oid]);

    /* 4) 自動建配方：對沒有配方的商品鍵套規則引擎 */
    const autoR = {};
    const unmatched = [];
    Object.values(newOrders).forEach((o) =>
      o.items.forEach((it) => {
        if (posRecipes[it.key] || autoR[it.key]) return;
        const lines = posAutoRecipe(it, components, slRecipes, posCosts);
        if (lines && lines.length) autoR[it.key] = lines;
        else if (!unmatched.includes(it.key)) unmatched.push(it.key);
      })
    );
    if (Object.keys(autoR).length)
      setPosRecipes((p) => ({ ...autoR, ...p }));

    /* 日期空白（只有退貨列又沒有舊單可沿用）：進 1970 保底桶而不是 "unknown" 月份 doc，並點名 */
    /* 在 updater 裡收，React 下一次 render 才跑：跟 keptLockedMonth 一樣等 setTimeout 再讀（複審 A5） */
    const noDateIds = new Set();
    /* 部分退貨的張數要看合併後的結果（跟舊單退款合併後可能變全額退或變部分退）（二輪複審 R2A-3） */
    const partialIds = new Set();
    /* 同一張單不因重匯換月（F02）：同一張單在不同匯入窗口會看到不同的交易列
       （8 月只有「預訂」列、9 月窗口只剩「結清」列），以前日期跟著最後一列跳，把已鎖月份的單搬走，
       還把舊月的快照 % 帶到新月份（9 月總覽營業費率 35.01% 的來源）。
       老闆 2026-09-23 裁示認列＝預訂月：日期只會往早移。這裡的計數用 Set 收（updater 在 StrictMode 會跑兩次） */
    const keptLockedMonth = new Set();
    /* 退款合併：以交易號碼為鍵把舊單記過的退貨與這次的合起來（重疊窗口不重算、跨月份的兩次相加）。
       舊資料沒有 refunds 表（09-23 前匯入的都是全額退）就沿用舊語意取 max（複審 A4） */
    const sumR = (m) => Object.values(m || {}).reduce((a, v) => a + (Number(v) || 0), 0);
    const mergeRefunds = (old, o) => {
      const oldHas = old && old.refunds && Object.keys(old.refunds).length > 0;
      const refunds = { ...(oldHas ? old.refunds : {}), ...(o.refunds || {}) };
      const keyless = Math.max(0, (o.refundAmt || 0) - sumR(o.refunds));
      let refundAmt = sumR(refunds) + keyless;
      if (old && !oldHas && Number(old.refundAmt) > 0)
        refundAmt = Math.max(refundAmt, Number(old.refundAmt));
      return { refunds, refundAmt };
    };
    const stripRef = (st) => String(st || "").replace(/ (已退款|含部分退貨)$/, "");
    const rec = impRec("pos");
    setPosOrders((p) => {
      if (!rec.prev) rec.prev = p;
      const merged = { ...p };
      Object.values(newOrders).forEach((o0) => {
        const { _gross, _cancelled, _bk, _pd, ...o1 } = o0;
        let o = o1;
        const old = merged[o.orderId];
        rec.ids.add(o.orderId);
        /* 整張取消：這次的退貨列寫「已取消」，或先前就記過「沒收款就取消」（退款額 0）。
           後者再匯到較舊、還沒有退貨列的報表時也不能活回來 */
        const wasDead =
          !_cancelled &&
          !!old &&
          /取消| 已退款$/.test(String(old.status || "")) &&
          !(Number(old.refundAmt) > 0) &&
          !String(o.status || "").includes("取消");
        const dead = _cancelled || wasDead;
        if (refundOnlyIds.has(o.orderId) && old) {
          /* 舊單已入帳、本次只看到退貨：以舊營收重算淨額，日期／明細／通路全部沿用舊單 */
          /* 已全額退的單存的是退款前總額（跟一般路徑同口徑），不可再加一次退款額
             （否則重疊窗口只看到退貨列時會被翻回「含部分退貨」、整單營收記回去）（二輪複審 R2A-1） */
          const wasFull = / 已退款$/.test(String(old.status || ""));
          const gross = wasFull
            ? Number(old.revenue) || 0
            : (Number(old.revenue) || 0) + (Number(old.refundAmt) || 0);
          const { refunds, refundAmt } = mergeRefunds(old, o);
          const net = dead ? 0 : gross - refundAmt;
          merged[o.orderId] = {
            ...old,
            refunds,
            refundAmt,
            revenue: net > 0 ? net : gross,
            status: `${_cancelled ? "已取消" : stripRef(old.status)}${
              net <= 0 ? " 已退款" : " 含部分退貨"
            }`,
          };
          if (net > 0) partialIds.add(o.orderId);
          else partialIds.delete(o.orderId);
          return;
        }
        /* 舊單記過退貨、或這次有退貨：跟舊單的退款合併後重算淨額（這次窗口只看到結清列時，
           舊的退款也不會被洗掉） */
        if (
          old &&
          (dead || o.refundAmt > 0 || (old.refunds && Object.keys(old.refunds).length))
        ) {
          const { refunds, refundAmt } = mergeRefunds(old, o);
          if (refundAmt > 0 || dead) {
            const gross = _gross || o.revenue || 0;
            const net = dead ? 0 : gross - refundAmt;
            o = {
              ...o,
              refunds,
              refundAmt,
              revenue: net > 0 ? net : gross,
              status: wasDead
                ? `${stripRef(old.status)} 已退款`
                : `${stripRef(o.status)}${net <= 0 ? " 已退款" : " 含部分退貨"}`,
            };
          }
        }
        if (!o.date) {
          o = { ...o, date: old?.date || "1970-01-01" };
          if (!old?.date) noDateIds.add(o.orderId);
        }
        /* 預訂月認列：舊單已經有較早的日期（先匯過預訂列），這次窗口只剩結清列時不往後搬 */
        if (old?.date && old.date !== "1970-01-01" && o.date && old.date < o.date) {
          o = { ...o, date: old.date };
        } else if (
          old?.snapshotFeeParams &&
          old.date &&
          o.date &&
          String(old.date).slice(0, 7) !== String(o.date).slice(0, 7)
        ) {
          /* 反向（新報表的日期比舊的早）又跨月，且舊單已鎖定：保留原月份，不動已鎖的月 */
          o = { ...o, date: old.date };
          keptLockedMonth.add(o.orderId);
        }
        /* 這次只有交易頭、沒有明細，但先前已匯過完整明細 → 保留舊明細，別被空陣列蓋掉 */
        let next =
          !o.items.length && old?.items?.length ? { ...o, items: old.items } : o;
        /* 本次判成現場零售、舊單記的是別的通路（本次窗口只看到結清列）：沿用舊通路並重判發票（F03） */
        if (next.channel === "retail" && old?.channel && old.channel !== "retail") {
          const inv2 = posInvoiceOf({
            invoiceNo: next.invoiceNo,
            taxId: next.taxId,
            remark: next.remark,
            channel: old.channel,
          });
          next = { ...next, channel: old.channel, hasInvoice: inv2.has, invoiceSrc: inv2.src };
        }
        const stale =
          !!old &&
          !dead &&
          isStaleRow({ status: stripRef(old.status) }, { status: stripRef(o1.status) });
        /* 預訂、結清兩列常分在兩個月的報表：各記各的、各用最後一次匯到的，結清有寫的為準、空的用預訂那列補，
           跟一次匯完整的一樣。只有結清列、也已完成的單不用記。先前沒分開記的，還沒完成就當預訂列、完成了就當結清列 */
        {
          const was = old && Object.fromEntries(POS_PAY.map((k) => [k, old[k] || ""]));
          const split = !!(old?.bk || old?.pd);
          const open = !!old && !/已完成|取消|已退款/.test(String(old.status || ""));
          const had = split ? old : { bk: open ? was : null, pd: open ? null : was };
          const [a, z] = stale ? [had, { bk: _bk, pd: _pd }] : [{ bk: _bk, pd: _pd }, had];
          const [bk, pd] = [a.bk || z.bk, a.pd || z.pd];
          const both = Object.fromEntries(POS_PAY.map((k) => [k, pd?.[k] || bk?.[k] || ""]));
          const inv = posInvoiceOf({ ...both, channel: next.channel });
          next = {
            ...next,
            ...both,
            hasInvoice: inv.has,
            invoiceSrc: inv.src,
            ...(bk ? { bk } : {}),
            ...(pd && (bk || !/已完成/.test(String(o1.status))) ? { pd } : {}),
          };
        }
        /* 選到之前下載的舊檔（官網、蝦皮同一套）：已完成的不退回未收款，收款方式、發票、金額都留手上這張；
           日期照上面的規則、缺的明細照補、退款取多的那次 */
        if (stale) {
          rec.stale.add(o.orderId);
          /* 金額用手上那張自己的算：舊檔的整單金額可能是改價前的。整張退款、取消的照留 */
          const full = impDead("pos", old);
          const had = numOrZero(old.refundAmt);
          const back = Math.max(had, numOrZero(next.refundAmt));
          const gross = numOrZero(old.revenue) + (full ? 0 : had);
          const allBack = !full && back > 0 && gross - back <= 0;
          const keep = {
            ...next,
            ...old,
            ...Object.fromEntries(
              [...POS_PAY, "hasInvoice", "invoiceSrc", "bk", "pd"]
                .filter((k) => next[k] !== undefined)
                .map((k) => [k, next[k]])
            ),
            date: next.date,
            items: old.items?.length ? old.items : next.items,
            refunds: next.refunds,
            refundAmt: back,
            revenue: full || allBack ? gross : gross - back,
            status: full
              ? old.status
              : stripRef(old.status) + (allBack ? " 已退款" : back > 0 ? " 含部分退貨" : ""),
          };
          /* 手上那張只看過結清列時沒有通路標記，舊檔的預訂列有：補上並重判發票 */
          if ((old.channel || "retail") === "retail" && next.channel !== "retail") {
            const inv3 = posInvoiceOf({ ...keep, channel: next.channel });
            keep.channel = next.channel;
            keep.hasInvoice = inv3.has;
            keep.invoiceSrc = inv3.src;
          }
          next = keep;
        }
        /* 老闆手動改過的發票判定（invoiceOverride）重匯不能被自動判定蓋掉 */
        if (old && typeof old.invoiceOverride === "boolean")
          next = {
            ...next,
            hasInvoice: old.invoiceOverride,
            invoiceOverride: old.invoiceOverride,
            invoiceSrc: "手動設定",
          };
        merged[o.orderId] = withOldSnapshot(old, next);
        if (String(merged[o.orderId].status || "").includes("含部分退貨"))
          partialIds.add(o.orderId);
        else partialIds.delete(o.orderId);
      });
      return merged;
    });

    Object.values(newOrders).forEach((o) => rec.dates.push(String(o.date)));
    /* 雲端先前已有明細的不算「沒對到」：合併會沿用舊明細（posSplitOrphans 說明） */
    const { kept: orphanKept, missing: orphanMissing } = posSplitOrphans(
      orphanTrans,
      posOrders,
      refundOnlyIds
    );
    const oDays = posFileInfo(have.orders.rows).days;
    const autoN = Object.keys(autoR).length;
    /* 合併完才回答：partialIds、noDateIds、keptLockedMonth 都在 updater 裡收，
       「沿用明細」那句也要看合併後還是不是有效單（整張退款的不能說毛利照算） */
    rec.late.push((orders) => {
      /* 訂單明細往前多抓時，上個月已經入帳的不算 */
      const noTx = orphanBuilt.filter((id) => !orders[id]);
      /* 同一批前面那個月的報表已經帶到明細的，也算沿用、不算缺 */
      const got = (id) => !!orders[id]?.items?.length;
      const keptOk = [...orphanKept, ...orphanMissing.filter(got)].filter(
        /* 還沒收款的、之前就完成的（重匯同一份）都不算這次付款 */
        (id) =>
          !impDead("pos", orders[id]) &&
          /已完成/.test(orders[id]?.status || "") &&
          !/已完成/.test(rec.prev?.[id]?.status || "")
      );
      return [
        ...(have.trans.colNotes || []),
        ...(have.orders.colNotes || []),
        posMissingNote(
          orphanMissing.filter((id) => !got(id)),
          orders,
          oDays[0],
          oDays[oDays.length - 1]
        ),
        unknownPay.size && {
          w: true,
          t: `付款方式「${[...unknownPay].join("、")}」不在通路對照表，先算現場零售`,
        },
        refundNoTxAmt && {
          w: true,
          t: "交易明細缺「交易金額」欄，部分退貨會被當成整張退，請重新匯出再匯一次",
        },
        noDateIds.size && {
          w: true,
          t: `${noDateIds.size} 張交易沒有日期（暫歸 1970-01），補匯含結清那筆的交易明細就會修正`,
        },
        keptLockedMonth.size && {
          w: true,
          t: `${keptLockedMonth.size} 張已鎖定月份的單，這次報表的日期落在別的月份，先留在原本的月份；要改請先解除那個月的鎖定`,
        },
        noTx.length && {
          t: `${noTx.length} 張有商品明細、沒有交易紀錄（多半還沒付款），先不入帳；之後匯較新的交易明細就會補上`,
        },
        keptOk.length && {
          t: `${keptOk.length} 張是先前匯過的預訂單、這次付款，沿用原本的商品明細（毛利照算、不用補匯）`,
        },
        partialIds.size && {
          t: `${partialIds.size} 張部分退貨，已扣掉退款再入帳`,
        },
        autoN && { t: `${autoN} 項新商品已自動配好成本` },
      ];
    });
    if (unmatched.length)
      console.warn("[POS] 無法自動對應成本的商品：", unmatched);
    if (orphanBuilt.length)
      console.warn("[POS] 有明細但無交易紀錄（未入帳）的訂單：", orphanBuilt);
    if (orphanMissing.length) console.warn("[POS] join 不到、雲端也沒有明細的交易：", orphanMissing);
    if (orphanKept.length) console.info("[POS] join 不到、沿用雲端舊明細的交易：", orphanKept);
  };

  /* 讀一份檔成「一列一列」。xls 解析器第一次用到才載，沒載到下次可以再試 */
  const readReport = async (f) => {
    const isX = /\.xlsx?$/i.test(f.name);
    if (!isX && !/\.csv$/i.test(f.name)) throw new Error("只能放 CSV、XLS、XLSX 檔");
    if (isX && typeof window.XLSX === "undefined") {
      if (!window.__xlsxLoading) {
        window.__xlsxLoading = new Promise((res, rej) => {
          const s2 = document.createElement("script");
          s2.src =
            "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
          s2.onload = res;
          s2.onerror = rej;
          document.head.appendChild(s2);
        });
      }
      try {
        await window.__xlsxLoading;
      } catch {
        window.__xlsxLoading = null;
        throw new Error("XLSX 解析器載入失敗，請確認網路後重試");
      }
    }
    const data = await new Promise((res, rej) => {
      const rd = new FileReader();
      rd.onload = (ev) => res(ev.target.result);
      rd.onerror = () => rej(new Error("檔案讀取失敗，請重試"));
      if (isX) rd.readAsArrayBuffer(f);
      else rd.readAsText(f);
    });
    if (!isX) return parseCSV(data);
    const wb = window.XLSX.read(data, { type: "array" });
    const j = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {
      header: 1,
      defval: "",
      raw: false,
    });
    return j.map((r) => r.map((c) => String(c)));
  };

  /* 匯入一批檔：一份一份照順序讀，看檔頭決定是哪個平台的（認不出才照目前那一頁），
     全部做完才整理一次結果。再丟一批會排在後面 */
  const impQueue = useRef(Promise.resolve());
  const processFiles = (list) => {
    const files = Array.from(list || []);
    /* 雲端首載還沒到齊前匯入，會被首份快照整包覆蓋掉；監聽器已中斷的，匯了也存不回雲端——先擋 */
    if (!files.length || !guardWrite("匯入")) return;
    setImpBusy(true);
    impQueue.current = impQueue.current.then(async () => {
      const bad = (f, err) => {
        console.error("[Parse Error]", err);
        toast(`「${f.name}」讀不進來：${err.message}`, { type: "error", duration: 8000 });
      };
      const got = [];
      for (const f of files) {
        try {
          const rows = await readReport(f);
          const pf = detectReport(rows[0]) || (platform === "overview" ? "" : platform);
          if (!pf) throw new Error("認不出是哪個平台的報表，請到那個平台的頁面再匯一次");
          got.push({ f, rows, pf });
        } catch (err) {
          bad(f, err);
        }
      }
      const run = (x) => {
        try {
          if (x.pf === "shopline") processSLParsed(x.rows);
          else processSPParsed(x.rows);
        } catch (err) {
          bad(x.f, err);
        }
      };
      got.filter((x) => x.pf !== "pos").forEach(run);
      /* 門市要交易明細＋訂單明細；先前單獨放過、還在等的也一起算 */
      const now = Date.now();
      const fresh = got
        .filter((x) => x.pf === "pos")
        .map((x) => ({ ...x, ...posFileInfo(x.rows), made: fileMade(x.f), at: now }))
        .filter((x) => {
          if (!x.ok)
            toast(
              x.body.length
                ? `認不出「${x.f.name}」是哪一種門市報表（需含「付款方式」或「商品名稱」欄）`
                : `「${x.f.name}」讀不到資料（空檔，或不是門市報表）`,
              { type: "error", duration: 8000 }
            );
          return x.ok;
        });
      if (fresh.length) {
        const held = posHold.current.filter((x) => now - x.at <= POS_STAGE_TTL);
        if (posHold.current.some((x) => x.left === "none" && !held.includes(x)))
          toast("先前收到的門市報表放超過 30 分鐘，已取消，請跟另一半一起再放一次", {
            type: "warning",
            duration: 8000,
          });
        const { trans, orders, hold } = planPosFiles([...held, ...fresh], (id, half) =>
          half === "orders" ? posNow.current[id]?.items?.length > 0 : !!posNow.current[id]
        );
        if (trans.length) {
          try {
            processPOSParsed(trans, orders);
          } catch (err) {
            bad({ name: [...trans, ...orders].map((x) => x.f.name).join("、") }, err);
          }
        }
        holdPos(hold);
        const idle = hold.filter((x) => x.left === "none");
        const kinds = [...new Set(idle.map((x) => x.kind))];
        if (idle.some((x) => x.at === now))
          impBatch.current.half =
            kinds.length > 1
              ? "門市的交易明細跟訂單明細不是同一段日期，兩份都先留著，還差各自的另一半"
              : `已收到門市${POS_FILE[kinds[0]]}，還差${POS_FILE[kinds[0] === "trans" ? "orders" : "trans"]}`;
      }
      const batch = impBatch.current;
      impBatch.current = { recs: {}, half: null };
      setImpBusy(false);
      setImpDone(batch);
    });
  };

  const handleFile = (e) => {
    processFiles(e.target.files);
    e.target.value = "";
  };

  /* ─── 期間過濾（年月／自訂區間共用） ────────────────────── */
  /* 目前平台實際有資料的月份（切平台時保留期間，但該平台沒有那個月就視為全月份，
     避免切到門市看見一片 0——期間選擇本身不變，切回去照樣是原本的月份） */
  const monthsOfPlatform = useMemo(() => {
    const src =
      platform === "pos"
        ? posOrders
        : platform === "shopline"
        ? slOrders
        : platform === "shopee"
        ? spOrders
        : null;
    if (!src) return null;
    return new Set(
      Object.values(src)
        .map((o) => String(o.date || ""))
        .filter((d) => sY === "All" || d.startsWith(sY))
        .map((d) => d.substring(5, 7))
        .filter(Boolean)
    );
  }, [platform, posOrders, slOrders, spOrders, sY]);
  /* 該平台在所選月份沒資料時退成「全月份」，避免切平台看到一片 0（2026-08-18 定）。
     **例外：當月不退**——當月本來就可能還沒匯報表，退成全年會把上個月的數字端出來，
     老闆要的是空白等匯入（2026-09-03） */
  const curYM = nowYM();
  const isCurMonth = sY === curYM.y && sM === curYM.m;
  /* 「歷年數據」一律全月份：以前月份下拉照樣能選 08，inPeriod 拿「All-08」比對，
     三平台全被濾光，分潤卻照扣全部月份，畫出憑空的 −65,928（2026-09-23 盤查 F06） */
  const effM =
    sY === "All"
      ? "All"
      : sM !== "All" && !isCurMonth && monthsOfPlatform && !monthsOfPlatform.has(sM)
      ? "All"
      : sM;

  const inPeriod = useCallback(
    (d) => {
      const s = String(d || "");
      if (sY === "Custom") {
        if (range.from && s < range.from) return false;
        if (range.to && s > range.to) return false;
        return true;
      }
      if (sY !== "All" && !s.startsWith(sY)) return false;
      if (effM !== "All" && !s.startsWith(`${sY}-${effM}`)) return false;
      return true;
    },
    [sY, effM, range]
  );

  /* ─── 有效成本表：配方（組件×用量）優先，無配方回退手填 ── */
  const slEffCosts = useMemo(
    () => resolveCosts(slCosts, slRecipes, components),
    [slCosts, slRecipes, components]
  );
  const spEffCosts = useMemo(
    () => resolveCosts(spCosts, spRecipes, components),
    [spCosts, spRecipes, components]
  );
  /* 蝦皮實際採用的費率參數：淨利目標用自己的，營業費／稅率吃全公司口徑（slFp） */
  const spFpEff = useMemo(
    () => ({ ...spFp, opExpense: slFp.opExpense, tax: slFp.tax }),
    [spFp, slFp.opExpense, slFp.tax]
  );
  const posEffCosts = useMemo(
    () => resolveCosts(posCosts, posRecipes, components),
    [posCosts, posRecipes, components]
  );
  /* 計算用的門市訂單：零售付款的公版單改歸經銷·老客價（posEffectiveOrders）。只給讀取端用 */
  const posOrdersEff = useMemo(() => posEffectiveOrders(posOrders), [posOrders]);

  /* ─── 一批匯入做完：整理成「上次匯入」、每個平台一句通知、切到該看的那一頁 ───── */
  useEffect(() => {
    persist(SK.impLast, impLast);
  }, [impLast, persist]);
  /* 門市只到一份，等超過 30 分鐘就收掉，免得隔天拿新的一份去配舊的 */
  useEffect(() => {
    if (!posWait) return undefined;
    const t = setTimeout(
      () => holdPos(posHold.current.filter((x) => Date.now() - x.at < POS_STAGE_TTL)),
      Math.max(0, posWait.at + POS_STAGE_TTL - Date.now())
    );
    return () => clearTimeout(t);
  }, [posWait, holdPos]);
  const goFixCost = (pf, ym) => {
    pickMonth(ym);
    goTo(pf, "miss");
  };
  useEffect(() => {
    if (!impDone) return;
    const src = {
      shopline: [slOrders, slEffCosts],
      shopee: [spOrders, spEffCosts],
      pos: [posOrders, posEffCosts, posRatios],
    };
    const done = Object.keys(impDone.recs).filter((pf) => impDone.recs[pf].ids.size);
    Object.keys(impDone.recs)
      .filter((pf) => !done.includes(pf))
      .forEach((pf) => toast(`這份${IMP_NAME[pf]}報表裡沒有訂單`, { type: "warning", duration: 6000 }));
    /* 停在哪一頁：目前這頁有匯到就留著，沒有才切到第一份報表的平台 */
    const stay = !done.length
      ? impDone.half
        ? "pos"
        : platform
      : done.includes(platform) || (platform === "overview" && !impDone.half)
      ? platform /* 在總覽匯入就留在總覽 */
      : done[0];
    /* 等下會換平台或換月份時，數字框裡正在打的先存到原本的地方；留在原頁就不打斷 */
    const toYm = (stay === "overview" ? done : done.filter((pf) => pf === stay))
      .flatMap((pf) => impDone.recs[pf].dates)
      .filter(Boolean)
      .sort()
      .pop()
      ?.slice(0, 7);
    if (stay !== platform || (toYm && toYm !== `${sY}-${sM}`)) {
      const el = document.activeElement;
      if (el && el.tagName === "INPUT" && el.type === "number") el.blur();
    }
    const out = {};
    done.forEach((pf) => {
      const r = impDone.recs[pf];
      const [orders, costs, ratios] = src[pf];
      const ids = [...r.ids].filter((id) => orders[id]);
      const d = impDiff(pf, r.prev || {}, orders, ids);
      const miss = impMissCosts(pf, orders, ids, costs, ratios);
      const missYm = miss.map((m) => m.ym).sort().pop();
      const dates = r.dates.filter(Boolean).sort();
      const notes = [
        ...r.late.flatMap((f) => f(orders)),
        r.stale.size && {
          w: true,
          t: `這份比上次匯的舊，${r.stale.size} 張保留較新的狀態`,
        },
        ...impMovedNotes(d.moved),
        miss.length && { miss, ym: missYm },
        impOpenNote(pf, orders, ids, dates),
      ]
        /* 門市一次匯兩個月時，兩邊講同一件事只留一句 */
        .filter((x, i, l) => x && (!x.t || l.findIndex((y) => y && y.t === x.t) === i))
        /* 要處理的排前面 */
        .sort((a, b) => (b.w || b.miss ? 1 : 0) - (a.w || a.miss ? 1 : 0));
      out[pf] = {
        at: Date.now(),
        open: true,
        range: `${mdRange(dates)}${
          r.last && r.last.slice(0, 10) === dates[dates.length - 1] ? ` ${r.last.slice(11)}` : ""
        }`,
        n: ids.length,
        add: d.add,
        upd: d.upd,
        notes,
      };
      const name = IMP_NAME[pf];
      const warn = notes.filter((x) => x.w).length;
      toast(
        `${
          pf === stay && pf !== platform ? `這份是${name}報表，已切到${name}頁。` : ""
        }已匯入 ${ids.length} 張${name}訂單${
          miss.length ? `，${miss.length} 項還沒填成本` : ""
        }${warn ? `，${miss.length ? "另" : ""}有 ${warn} 件事要看（寫在「上次匯入」）` : ""}`,
        {
          type: miss.length || warn ? "warning" : "success",
          duration: miss.length || warn || pf !== stay ? 10000 : 5000,
          ...(miss.length
            ? { actionLabel: "去補", action: () => goFixCost(pf, missYm) }
            : pf !== stay
            ? { actionLabel: "去看", action: () => goTo(pf) }
            : {}),
        }
      );
    });
    if (toYm) {
      setSY(toYm.slice(0, 4));
      setSM(toYm.slice(5, 7));
    }
    if (done.length) setImpLast((p) => ({ ...p, ...out }));
    if (impDone.half) toast(impDone.half, { duration: 6000 });
    if (stay !== platform) setPlatform(stay);
    // 只在一批匯入做完時跑一次，用的是合併後那一輪的資料
    // eslint-disable-next-line
  }, [impDone]);

  /* ─── Shopline Data Processing ────────────────────────────── */
  /* ─── 門市 POS 期間彙總 ─────────────────────────────────────── */
  const posData = useMemo(() => {
    const all = Object.values(posOrdersEff);
    if (!all.length) return null;
    const years = [...new Set(all.map((o) => String(o.date).substring(0, 4)))]
      .filter(Boolean)
      .sort()
      .reverse();
    const t = {
      rev: 0,
      cost: 0,
      gp: 0,
      net: 0,
      opExpTotal: 0,
      taxTotal: 0,
      valid: 0,
      rawTotal: 0,
      cancelledTotal: 0,
      testTotal: 0,
      testCount: 0,
      noCostRev: 0,
      noCostCount: 0,
      estRev: 0,
      estCost: 0,
      estCount: 0,
      invoiceRev: 0,
      coveredRev: 0,
      coveredGp: 0,
      coveredNet: 0,
      coveredOp: 0,
      coveredTax: 0,
      payFeeTotal: 0,
      coveredPayFee: 0,
      lossCount: 0,
      cancelledAll: 0,
    };
    const mkBucket = (key, label) => ({
      key,
      label,
      rev: 0,
      cost: 0,
      gp: 0,
      net: 0,
      op: 0,
      tax: 0,
      payFee: 0,
      coveredPayFee: 0,
      orders: 0,
      noCostRev: 0,
      noCostCount: 0,
      estRev: 0,
      estCost: 0,
      estCount: 0,
      invoiceRev: 0,
      coveredRev: 0,
      coveredGp: 0,
      coveredNet: 0,
      coveredOp: 0,
      coveredTax: 0,
      lossCount: 0,
    });
    const addBucket = (ch, fin, order) => {
      ch.rev += fin.gross;
      ch.cost += fin.oCost;
      ch.gp += fin.gp;
      ch.net += fin.finalNet;
      ch.op += fin.opAmt;
      ch.tax += fin.txAmt;
      ch.payFee += fin.payFee;
      ch.orders++;
      if (fin.missCost) {
        ch.noCostRev += fin.gross;
        ch.noCostCount++;
      } else {
        ch.coveredRev += fin.gross;
        ch.coveredGp += fin.gp;
        ch.coveredNet += fin.finalNet;
        ch.coveredOp += fin.opAmt;
        ch.coveredTax += fin.txAmt;
        ch.coveredPayFee += fin.payFee;
        if (fin.finalNet < 0) ch.lossCount++;
        /* 這筆的成本含估算（走成本率）——毛利率/淨利率會受影響，畫面要標明 */
        if (fin.hasEst) {
          ch.estRev += fin.gross;
          ch.estCost += fin.estCost;
          ch.estCount++;
        }
      }
      if (order.hasInvoice) ch.invoiceRev += fin.gross;
    };
    const byChannel = {};
    POS_CHANNELS.forEach((c) => {
      byChannel[c.key] = mkBucket(c.key, c.label);
    });
    /* 經銷·老客價再拆兩桶：付款方式本來就是經銷／老客價的、跟從現場零售搬過來的公版單
       （posEffectiveOrders）。只給通路拆解表看出來源，不進合計、不影響計入。
       搬過來的不一定都是到店（付款也可能是轉帳／宅配），標籤寫「零售付款」不寫「到店」 */
    const dealerSplit = {
      direct: mkBucket("dealer_direct", "付款＝經銷／老客價"),
      moved: mkBucket("dealer_gongban", "公版（零售付款）"),
    };
    const mm = {};
    /* 未計入通路賣出的品項：商品表不收（KPI 口徑），但成本資料庫要看得到、未填成本要算得到——
       鎖定會把這些單一起凍結，以前它們沒成本時提醒與確認框都說「0 項未填」（F15） */
    const exclItems = {};
    const ol = [];
    all.forEach((order) => {
      if (!inPeriod(order.date)) return;
      const fin = posOrderFin(order, slFp, posEffCosts, posRatios);
      const excluded = !posIncluded.includes(order.channel);
      t.rawTotal += fin.gross;
      /* 取消額／測試單跟營收、筆數同一個計入口徑：只看現場零售時，
         以前會印出六通路合計的取消額（放大約 8 倍）（F23）。全通路合計另存 cancelledAll */
      if (fin.isCanc) {
        t.cancelledAll += fin.gross;
        if (!excluded) t.cancelledTotal += fin.gross;
        return;
      }
      if (fin.isTest) {
        if (!excluded) {
          t.testTotal += fin.gross;
          t.testCount++;
        }
        return;
      }
      const ch = byChannel[order.channel] || byChannel.retail;
      /* 通路層一律照算（表上看得到）；總計 KPI／商品表只加未被排除的通路 */
      addBucket(ch, fin, order);
      if (ch.key === "dealer")
        addBucket(
          order.gongbanMoved ? dealerSplit.moved : dealerSplit.direct,
          fin,
          order
        );
      /* 訂單明細表列出「所有」有效訂單（含未計入 KPI 的通路，畫面上會灰掉標示）——
         逐筆檢視經銷單賺不賺正是這張表的用途；KPI／商品表才受計入清單限制 */
      ol.push({
        ...order,
        oCost: fin.oCost,
        gp: fin.gp,
        payFee: fin.payFee,
        opx: fin.opAmt,
        taxAmt: fin.txAmt,
        net: fin.finalNet,
        missCost: fin.missCost,
        hasEst: fin.hasEst,
        estCost: fin.estCost,
        excludedCh: excluded,
        swapSuspect: posSwapSuspect(order.items),
        channelLabel:
          posChannelLabel(order.channel) + (order.gongbanMoved ? "（公版）" : ""),
      });
      if (excluded) {
        order.items.forEach((it) => {
          if (!it.key) return;
          if (!exclItems[it.key])
            exclItems[it.key] = {
              key: it.key,
              name: it.name,
              option: it.option || "標準規格",
              soldQty: 0,
              unsnapped: false,
            };
          exclItems[it.key].soldQty += it.qty || 1;
          if (
            !(
              Object.prototype.hasOwnProperty.call(it, "snapshotCost") &&
              it.snapshotCost !== null
            )
          )
            exclItems[it.key].unsnapped = true;
        });
        return;
      }
      /* 商品行營收＝結帳價×數量，是「全單折扣前」的價；把折扣按比例攤回各行，
         商品毛利率才會跟訂單毛利率對得起來（例：公版華崗 400×8=3200、全單折 200、合計 3000） */
      const lineSum = order.items.reduce(
        (s, it) => s + (Number(it.price) || 0) * (it.qty || 1),
        0
      );
      /* 合計 0（免費單／全額折讓）也要攤成 0，否則商品表按原價入營收、跟 KPI 對不上 */
      const scale = lineSum > 0 ? fin.gross / lineSum : 1;
      /* 商品行結帳價全空／全 0 但訂單合計有值（贈品／人工調整單）：
         按數量等權攤，別讓這筆營收在商品表消失 */
      const qtySum = order.items.reduce((s, it) => s + (it.qty || 1), 0);
      const evenSplit = lineSum <= 0 && fin.gross > 0 && qtySum > 0;
      order.items.forEach((it) => {
        const has =
          Object.prototype.hasOwnProperty.call(it, "snapshotCost") &&
          it.snapshotCost !== null;
        const unit = has
          ? Number(it.snapshotCost) || 0
          : posItemUnit(it, posEffCosts, posRatios);
        const ir = evenSplit
          ? (fin.gross * (it.qty || 1)) / qtySum
          : (Number(it.price) || 0) * (it.qty || 1) * scale;
        const ic = unit * (it.qty || 1);
        if (!mm[it.key])
          mm[it.key] = {
            key: it.key,
            name: it.name,
            option: it.option || "標準規格",
            soldQty: 0,
            profitContribution: 0,
            totalRevenue: 0,
            totalCost: 0,
            unsnapped: false,
          };
        mm[it.key].soldQty += it.qty || 1;
        mm[it.key].totalRevenue += ir;
        mm[it.key].totalCost += ic;
        mm[it.key].profitContribution += ir - ic;
        if (!has) mm[it.key].unsnapped = true;
        /* missRev＝沒填成本的那幾列營收；跨月看時同一項可能只有一個月沒填 */
        if (!has && !(unit > 0)) mm[it.key].missRev = (mm[it.key].missRev || 0) + ir;
      });
      t.rev += fin.gross;
      t.cost += fin.oCost;
      t.gp += fin.gp;
      t.net += fin.finalNet;
      t.opExpTotal += fin.opAmt;
      t.taxTotal += fin.txAmt;
      t.payFeeTotal += fin.payFee;
      t.valid++;
      if (fin.missCost) {
        t.noCostRev += fin.gross;
        t.noCostCount++;
      } else {
        /* 毛利率只用「成本齊全」的訂單當分母，否則會被無成本單灌成虛高 */
        t.coveredRev += fin.gross;
        t.coveredGp += fin.gp;
        t.coveredNet += fin.finalNet;
        t.coveredOp += fin.opAmt;
        t.coveredTax += fin.txAmt;
        t.coveredPayFee += fin.payFee;
        if (fin.finalNet < 0) t.lossCount++;
        if (fin.hasEst) {
          t.estRev += fin.gross;
          t.estCost += fin.estCost;
          t.estCount++;
        }
      }
      if (order.hasInvoice) t.invoiceRev += fin.gross;
    });
    ol.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const covered = t.rev - t.noCostRev;
    return {
      years,
      orderList: ol,
      matrixList: Object.values(mm).sort((a, b) => b.soldQty - a.soldQty),
      /* 只在未計入通路賣出的品項（商品表沒有的鍵）——成本資料庫補列用 */
      exclOnlyItems: Object.values(exclItems).filter((p) => !mm[p.key]),
      channels: POS_CHANNELS.map((c) => byChannel[c.key])
        .filter((c) => c.rev > 0 || c.orders > 0)
        .map((c) => ({ ...c, excluded: !posIncluded.includes(c.key) })),
      dealerSplit,
      /* 總覽用：六個通路一律列出（沒單的也給 0 列），且不受「計入清單」影響 */
      channelsAll: POS_CHANNELS.map((c) => ({
        ...byChannel[c.key],
        excluded: !posIncluded.includes(c.key),
      })),
      cancelledTotal: t.cancelledTotal,
      testCount: t.testCount,
      summary: {
        ...t,
        /* 毛利／淨利率一律用「成本齊全」的訂單當基數 */
        grossMargin: t.coveredRev > 0 ? t.coveredGp / t.coveredRev : 0,
        netMargin: t.coveredRev > 0 ? t.coveredNet / t.coveredRev : 0,
        aov: t.valid > 0 ? t.rev / t.valid : 0,
        costCoverage: t.rev > 0 ? covered / t.rev : 0,
        /* 覆蓋率中有多少是「用成本率估的」——毛利率／淨利率的可信度指標 */
        estShare: t.coveredRev > 0 ? t.estRev / t.coveredRev : 0,
        invoiceRate: t.rev > 0 ? t.invoiceRev / t.rev : 0,
      },
    };
  }, [posOrdersEff, posEffCosts, posRatios, slFp, inPeriod, posIncluded]);

  /* 門市每月營收／淨利（環比同比用；門市頁＝計入的通路；總覽＝全部通路）。
     淨利只算成本齊全的單 */
  const buildPosMonthly = useCallback(
    (channelFilter) => {
      const map = {};
      Object.values(posOrdersEff).forEach((o) => {
        const ym = String(o.date || "").substring(0, 7);
        if (ym.length < 7) return;
        if (channelFilter && !channelFilter.includes(o.channel)) return;
        const fin = posOrderFin(o, slFp, posEffCosts, posRatios);
        if (fin.isCanc || fin.isTest) return;
        if (!map[ym]) map[ym] = { rev: 0, net: 0, byDay: {} };
        map[ym].rev += fin.gross;
        const net = fin.missCost ? 0 : fin.finalNet;
        map[ym].net += net;
        /* 細項只收成本齊全的單，跟門市頁大字同一個分母；r 開頭＝現場零售（總覽「淨利率比上月」用） */
        const retail = !POS_CHANNELS.some((c) => c.key === o.channel && c.key !== "retail");
        addDay(
          map[ym],
          o.date,
          fin.gross,
          net,
          fin.missCost
            ? { covRev: 0 }
            : {
                covRev: fin.gross,
                ...splitGift(o.items, fin.oCost, "price", (it) => it.qty || 1, (it) =>
                  posItemUnit(it, posEffCosts, posRatios)
                ),
                ch: fin.payFee,
                opx: fin.opAmt,
                tax: fin.txAmt,
                rRev: retail ? fin.gross : 0,
                rNet: retail ? net : 0,
              }
        );
      });
      return map;
    },
    [posOrdersEff, slFp, posEffCosts, posRatios]
  );
  const posMonthly = useMemo(
    () => buildPosMonthly(posIncluded),
    [buildPosMonthly, posIncluded]
  );
  const posMonthlyAll = useMemo(() => buildPosMonthly(null), [buildPosMonthly]);

  const slData = useMemo(() => {
    const all = Object.values(slOrders);
    if (!all.length) return null;
    const years = [...new Set(all.map((o) => String(o.date || "").substring(0, 4)))]
      .sort()
      .reverse();
    const months = [
      ...new Set(
        all
          .filter((o) => sY === "All" || String(o.date || "").startsWith(sY))
          .map((o) => String(o.date || "").substring(5, 7))
      ),
    ].sort();
    const tnr = pctOr(slFp.targetNet, 15) / 100;
    const mm = {};
    Object.keys(slCosts).forEach((k) => {
      /* costKey＝商品名_選項，用最後一個底線切：有 5 支商品名本身含「 _ 」
         （熱銷茶包 _ 3入組 等），從第一個底線切會把名字砍半、後半段變成假規格 */
      const cut = k.lastIndexOf("_");
      mm[k] = {
        key: k,
        name: cut >= 0 ? k.slice(0, cut) : k,
        option: (cut >= 0 ? k.slice(cut + 1) : "").trim() || "標準規格",
        soldQty: 0,
        profitContribution: 0,
        totalRevenue: 0,
        totalCost: 0,
      };
    });
    const t = {
      rev: 0,
      inbound: 0,
      pFee: 0,
      sCost: 0,
      cost: 0,
      net: 0,
      valid: 0,
      voucher: 0,
      opExpTotal: 0,
      taxTotal: 0,
      /* 有課到稅的營收（＝有開發票的營收）：報表「發票稅別＝免稅／零稅率」或「發票狀態＝待開立」
         的單不課稅也不算開票，與 slOrderFin 的 isTaxExempt 同一個判斷，
         總覽的全通路開票率就是拿這個當分子 */
      invoiceRev: 0,
      rawTotal: 0,
      cancelledTotal: 0,
      cancelledN: 0,
      contributionMargin: 0,
      giftCost: 0,
      giftQty: 0,
      totalQty: 0,
      returnCount: 0,
      returnRev: 0,
      addOnRev: 0,
      addOnQty: 0,
      addOnOrders: 0,
    };
    const fl = all.filter((o) => {
      if (!inPeriod(o.date)) return false;
      const st = String(o.status || "");
      const cx = st.includes("取消") || st.includes("刪除");
      t.rawTotal += o.revenue;
      /* 全額退款（已退款金額 ≥ 營收）視同取消；部分退款在下面以淨額入帳（與門市規則同口徑） */
      const refunded = Number(o.refunded) || 0;
      if (cx || (refunded > 0 && o.revenue - refunded <= 0)) {
        t.cancelledTotal += o.revenue;
        t.cancelledN += 1;
        return false;
      }
      return true;
    });
    const ol = fl
      .map((order) => {
        const refunded = Number(order.refunded) || 0;
        const ord =
          refunded > 0 ? { ...order, revenue: order.revenue - refunded } : order;
        const fin = slOrderFin(ord, slFp, slEffCosts);
        const lineNet = slLineNets(ord);
        let hasAddOn = false;
        order.items.forEach((item, ii) => {
          const cv =
            Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
            item.snapshotCost !== null
              ? Number(item.snapshotCost) || 0
              : Number(slEffCosts[item.key]) || 0;
          t.totalQty += item.qty;
          /* 本期有賣的品項：訂單上的 name/option 才是真名，蓋掉預埋時從 key 拆出來的猜測 */
          if (mm[item.key]) {
            mm[item.key].name = item.name;
            mm[item.key].option = item.option?.trim() || "標準規格";
          }
          if (!mm[item.key])
            mm[item.key] = {
              key: item.key,
              name: item.name,
              option: item.option?.trim() || "標準規格",
              soldQty: 0,
              profitContribution: 0,
              totalRevenue: 0,
              totalCost: 0,
            };
          mm[item.key].soldQty += item.qty;
          /* 付費件數（排行用，滿額贈不算銷量）與「有沒有未凍結快照的列」（未填成本判斷用） */
          const isGiftLine =
            item.isGift === true ||
            safeText(item.name).includes("贈品") ||
            !((Number(item.price) || 0) > 0);
          mm[item.key].paidQty = (mm[item.key].paidQty || 0) + (isGiftLine ? 0 : item.qty);
          if (mm[item.key].unsnapped === undefined) mm[item.key].unsnapped = false;
          if (
            !(
              Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
              item.snapshotCost !== null
            )
          )
            mm[item.key].unsnapped = true;
          const ir = lineNet[ii],
            ic = cv * item.qty;
          mm[item.key].profitContribution += ir - ic;
          mm[item.key].totalRevenue += ir;
          mm[item.key].totalCost += ic;
          /* missRev＝沒填成本的那幾列營收；跨月看時同一項可能只有一個月沒填 */
          if (
            !(cv > 0) &&
            !(
              Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
              item.snapshotCost !== null
            )
          )
            mm[item.key].missRev = (mm[item.key].missRev || 0) + ir;
          if (item.isGift === true || safeText(item.name).includes("贈品")) {
            t.giftCost += ic;
            t.giftQty += item.qty;
          }
          if (item.isAddOn === true) {
            t.addOnRev += ir;
            t.addOnQty += item.qty;
            hasAddOn = true;
          }
        });
        if (hasAddOn) t.addOnOrders++;
        const { pf, sc2, oc, cm, tax, opx, net } = fin;
        t.rev += ord.revenue;
        t.pFee += pf;
        t.sCost += sc2;
        t.cost += oc;
        t.contributionMargin += cm;
        t.net += net;
        t.inbound += ord.revenue - pf - sc2;
        t.voucher += order.voucherAmount;
        t.opExpTotal += opx;
        t.taxTotal += tax;
        if (!order.isTaxExempt) t.invoiceRev += ord.revenue;
        if (order.hasReturn || refunded > 0) {
          t.returnCount++;
          t.returnRev += refunded;
        }
        t.valid++;
        return {
          ...ord,
          pFee: pf,
          sCost: sc2,
          channelFee: pf + sc2,
          opx,
          taxAmt: tax,
          net,
          oCost: oc,
          missCost: fin.missCost,
          currentOrderContribution: cm,
        };
      })
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    const tnm = t.rev > 0 ? t.net / t.rev : 0;
    return {
      years,
      months,
      orderList: ol,
      /* 缺成本的單算不出盈虧，不列進虧損筆數（跟門市同口徑） */
      lossCount: ol.filter((o) => !o.missCost && o.net < 0).length,
      matrixList: Object.values(mm).sort((a, b) => b.soldQty - a.soldQty),
      summary: {
        ...t,
        trueNetMargin: tnm,
        /* 先四捨五入到畫面精度（兩位小數的百分比）再比：以前 14.996% 會寫
           「淨利率 15.00%、警告、距目標差 0.0%」（F44） */
        gapVal: (Math.round(tnm * 10000) / 10000 - tnr) * 100,
        targetNetRate: tnr,
        grossMargin: t.rev > 0 ? (t.rev - t.cost) / t.rev : 0,
        realCommissionRate: t.rev > 0 ? (t.pFee + t.sCost) / t.rev : 0,
        voucherRate: t.rev > 0 ? t.voucher / t.rev : 0,
        giftCostRate: t.rev > 0 ? t.giftCost / t.rev : 0,
        returnRate: t.valid > 0 ? t.returnCount / t.valid : 0,
      },
    };
  }, [slOrders, sY, slFp, slCosts, slEffCosts, inPeriod]);

  /* ─── Shopee Data Processing ──────────────────────────────── */
  const spData = useMemo(() => {
    const all = Object.values(spOrders);
    if (!all.length) return null;
    const years = [
      ...new Set(
        all.map((o) => String(o.date).substring(0, 4)).filter(Boolean)
      ),
    ]
      .sort()
      .reverse();
    const months =
      sY !== "All"
        ? [
            ...new Set(
              all
                .filter((o) => String(o.date).startsWith(sY))
                .map((o) => String(o.date).substring(5, 7))
                .filter(Boolean)
            ),
          ].sort()
        : [];
    const targetNet = pctOr(spFpEff.targetNet, 10) / 100;
    const prods = {};
    let tG = 0,
      tV = 0,
      tF = 0,
      tC = 0,
      tOp = 0,
      tTx = 0,
      validN = 0,
      lossN = 0,
      refundN = 0,
      refundG = 0;
    const filtered = all.filter((o) => inPeriod(o.date));
    const orderList = filtered
      .map((order) => {
        const fin = spOrderFin(order, spFpEff, spEffCosts);
        if (fin.isCanc) return null;
        if (fin.isRef) {
          refundN++;
          refundG += fin.gross;
          return null;
        }
        /* 商品行＝活動價×數量（券前）；訂單營收＝商品總價（券後）。把差額按比例攤回各行，
           商品表營收合計才等於訂單營收（與門市 scale 同口徑） */
        const lineSum = (order.items || []).reduce(
          (s, it) => s + numOrZero(it.activityPrice) * fin.soldQtyOf(it),
          0
        );
        const scale = lineSum > 0 ? fin.gross / lineSum : 1;
        (order.items || []).forEach((item) => {
          const ic =
            Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
            item.snapshotCost !== null
              ? Number(item.snapshotCost) || 0
              : Number(spEffCosts[item.key]) || 0;
          if (!prods[item.key])
            prods[item.key] = {
              key: item.key,
              name: item.name,
              option: item.option,
              soldQty: 0,
              paidQty: 0,
              estProfit: 0,
              totalRevenue: 0,
              totalCost: 0,
              unsnapped: false,
            };
          const uq = fin.soldQtyOf(item);
          prods[item.key].soldQty += uq;
          if (numOrZero(item.activityPrice) > 0) prods[item.key].paidQty += uq;
          if (
            !(
              Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
              item.snapshotCost !== null
            )
          )
            prods[item.key].unsnapped = true;
          const ir = numOrZero(item.activityPrice) * uq * scale;
          prods[item.key].totalRevenue += ir;
          prods[item.key].totalCost += ic * uq;
          /* missRev：同官網 */
          if (
            uq > 0 &&
            !(ic > 0) &&
            !(
              Object.prototype.hasOwnProperty.call(item, "snapshotCost") &&
              item.snapshotCost !== null
            )
          )
            prods[item.key].missRev = (prods[item.key].missRev || 0) + ir;
          /* 與官網／門市同口徑＝毛利貢獻（營收−商品成本）。以前這裡另外扣了營業費＋稅
             但沒扣手續費，同一欄三平台三種算法（2026-09-23 盤查 F26） */
          prods[item.key].estProfit += ir - ic * uq;
        });

        tG += fin.gross;
        tV += fin.voucher;
        tF += fin.fee;
        tC += fin.oCost;
        tOp += fin.opAmt;
        tTx += fin.txAmt;
        validN++;
        /* 缺成本的單算不出盈虧，不列進虧損筆數（跟門市同口徑） */
        if (!fin.missCost && fin.finalNet < 0) lossN++;
        return {
          ...order,
          partRef: fin.partRef,
          partRefCostAll: fin.partRefCostAll,
          soldQtyOf: fin.soldQtyOf,
          localGross: fin.gross,
          totalOrderFee: fin.fee,
          channelFee: fin.fee,
          orderCost: fin.oCost,
          missCost: fin.missCost,
          netIncome: fin.net,
          grossProfit: fin.gp,
          finalNetProfit: fin.finalNet,
          orderOpExpense: fin.opAmt,
          orderTax: fin.txAmt,
        };
      })
      .filter(Boolean);
    /* 分潤為期間層級費用，從最終淨利實扣；期間用 effM（該平台沒那個月時＝全年，與訂單過濾同口徑） */
    const comm = periodExpense(commissions, sY, effM, range);
    /* tV（賣場券）已含在 tG 裡，不再重扣 */
    const tNetPro = tG - tF - tC - tOp - tTx;
    const afterComm = tNetPro - comm;
    const netMargin = tG > 0 ? afterComm / tG : 0;

    let badge = { label: "虧損", color: "var(--dn)" };
    if (validN === 0) {
      /* 沒訂單不下判斷（以前每月 1 號到匯報表前都顯示紅色「虧損」，2026-11-04 複審） */
      badge = { label: "無資料", color: "var(--t4)" };
    } else if (roundRate(netMargin) >= targetNet) {
      /* 達標的標籤四頁同一個詞「達標」（總覽「整體達標」）：以前官網／門市叫「穩健」、
         蝦皮叫「優秀」、總覽叫「整體健康」（老闆 2026-11-12 裁示統一） */
      badge = { label: "達標", color: "var(--up)" };
    } else if (roundRate(netMargin) >= targetNet * 0.6) {
      badge = { label: "未達標", color: "var(--orange)" };
    } else if (netMargin > 0) {
      badge = { label: "偏弱", color: "var(--wn)" };
    }
    return {
      years,
      months,
      orderList,
      uniqueProducts: Object.values(prods).sort(
        (a, b) => b.soldQty - a.soldQty
      ),
      s: {
        tG,
        tV,
        tF,
        tC,
        tOp,
        tTx,
        tNetPro,
        comm,
        afterComm,
        netMargin,
        targetNet,
        validN,
        lossN,
        refundN,
        refundG,
        badge,
        avgAOV: validN > 0 ? tG / validN : 0,
        avgNetPer: validN > 0 ? afterComm / validN : 0,
        grossMargin: tG > 0 ? (tG - tF - tC) / tG : 0,
        feeRate: tG > 0 ? tF / tG : 0,
        voucherRate: tG > 0 ? tV / tG : 0,
      },
    };
  }, [spOrders, sY, effM, spFpEff, spEffCosts, commissions, range, inPeriod]);

  /* ─── 每月營收/淨利彙總（環比/同比用；已扣分潤） ────────── */
  const slMonthly = useMemo(() => {
    const map = {};
    Object.values(slOrders).forEach((o) => {
      const st = String(o.status || "");
      if (st.includes("取消") || st.includes("刪除")) return;
      const refunded = Number(o.refunded) || 0;
      if (refunded > 0 && (o.revenue || 0) - refunded <= 0) return;
      const ord = refunded > 0 ? { ...o, revenue: o.revenue - refunded } : o;
      const ym = String(o.date || "").substring(0, 7);
      if (ym.length < 7) return;
      if (!map[ym]) map[ym] = { rev: 0, net: 0, byDay: {} };
      const fin = slOrderFin(ord, slFp, slEffCosts);
      const net = fin.net;
      map[ym].rev += ord.revenue || 0;
      map[ym].net += net;
      addDay(map[ym], o.date, ord.revenue || 0, net, {
        ...splitGift(o.items, fin.oc, "price", (it) => it.qty, (it) => slEffCosts[it.key]),
        ch: fin.pf + fin.sc2,
        opx: fin.opx,
        tax: fin.tax,
      });
    });
    return map;
  }, [slOrders, slFp, slEffCosts]);

  /* 官網這一期與上個月的取消（扣掉重下的）：官網頁那張卡、總覽的提醒共用 */
  const slCancel = useMemo(() => {
    const all = Object.values(slOrders);
    const ym = `${sY}-${effM}`;
    const one = /^\d{4}-\d{2}$/.test(ym);
    const back = one ? ymBack(ym, 1) : "";
    const prev = one ? slRealCancel(all, (d) => String(d).startsWith(back)) : null;
    return {
      now: slRealCancel(all, inPeriod),
      prev: prev && prev.all > 0 ? { ...prev, m: Number(back.slice(5)) } : null,
    };
  }, [slOrders, inPeriod, sY, effM]);

  const spMonthly = useMemo(() => {
    const map = {};
    Object.values(spOrders).forEach((o) => {
      const ym = String(o.date || "").substring(0, 7);
      if (ym.length < 7) return;
      const fin = spOrderFin(o, spFpEff, spEffCosts);
      if (fin.isCanc || fin.isRef) return;
      if (!map[ym]) map[ym] = { rev: 0, net: 0, byDay: {} };
      map[ym].rev += fin.gross;
      map[ym].net += fin.finalNet;
      addDay(map[ym], o.date, fin.gross, fin.finalNet, {
        ...splitGift(o.items, fin.oCost, "activityPrice", fin.soldQtyOf, (it) => spEffCosts[it.key]),
        ch: fin.fee,
        opx: fin.opAmt,
        tax: fin.txAmt,
      });
    });
    /* 有分潤但當月無有效訂單時也要入帳（建立負值月份），與主視圖 afterComm 口徑一致 */
    Object.entries(commissions).forEach(([k, v]) => {
      if (v === "" || v === undefined || !/^\d{4}-\d{2}$/.test(k)) return;
      if (!map[k]) map[k] = { rev: 0, net: 0, byDay: {} };
      map[k].net -= Number(v) || 0;
      /* 分潤是整月一筆、不在 byDay 裡：另存，同天數比較時按天數比例扣（複審 B2） */
      map[k].comm = (map[k].comm || 0) + (Number(v) || 0);
    });
    return map;
  }, [spOrders, spFpEff, spEffCosts, commissions]);

  /* 三通路合計月表（總覽環比同比／趨勢淨利線用；門市＝全部通路、淨利只算成本齊全單） */
  const allMonthly = useMemo(() => {
    const map = {};
    [slMonthly, spMonthly, posMonthlyAll].forEach((src) =>
      Object.entries(src).forEach(([k, v]) => {
        if (!map[k]) map[k] = { rev: 0, net: 0, byDay: {} };
        map[k].rev += v.rev;
        map[k].net += v.net;
        if (v.comm !== undefined) map[k].comm = (map[k].comm || 0) + v.comm;
        Object.entries(v.byDay || {}).forEach(([d, x]) => {
          const t = map[k].byDay[d] || (map[k].byDay[d] = { rev: 0, net: 0 });
          /* 成本、通路費這些也一起加（「差在哪」用）；covRev 不帶：總覽的淨利率是用合計營收當分母 */
          Object.keys(x).forEach((f) => {
            if (f !== "covRev") t[f] = (t[f] || 0) + x[f];
          });
        });
      })
    );
    return map;
  }, [slMonthly, spMonthly, posMonthlyAll]);

  /* 總覽用的三平台月表：包成穩定參照，否則 OverviewDashboard 的 alerts/posCompareNote
     useMemo 每次重渲染都失效，會把三平台全部訂單重掃一遍 */
  const monthlyByPlatform = useMemo(
    () => ({ sl: slMonthly, sp: spMonthly, pos: posMonthlyAll }),
    [slMonthly, spMonthly, posMonthlyAll]
  );

  /* ─── Derived state ────────────────────────────────────────── */
  /* 三平台手上最後一張單的日期（不分期間），總覽用來看報表匯到哪一天 */
  const impDays = useMemo(() => {
    const last = (orders) =>
      Object.values(orders).reduce((m, o) => {
        const d = String(o.date || "").slice(0, 10);
        return d > m && /^20\d{2}-\d{2}-\d{2}$/.test(d) ? d : m;
      }, "");
    return { sl: last(slOrders), sp: last(spOrders), pos: last(posOrders) };
  }, [slOrders, spOrders, posOrders]);
  const isOverview = platform === "overview";
  const isSL = platform === "shopline";
  const isPOS = platform === "pos";
  const costs = isPOS ? posCosts : isSL ? slCosts : spCosts;
  const setCosts = isPOS ? setPosCosts : isSL ? setSlCosts : setSpCosts;
  const costsEff = isPOS ? posEffCosts : isSL ? slEffCosts : spEffCosts;
  const recipes = isPOS ? posRecipes : isSL ? slRecipes : spRecipes;
  const setRecipes = isPOS ? setPosRecipes : isSL ? setSlRecipes : setSpRecipes;
  const currentData = isPOS
    ? posData
    : isSL
    ? slData
    : isOverview
    ? null
    : spData;
  const aY0 = isOverview
    ? [
        ...new Set([
          ...(slData?.years || []),
          ...(spData?.years || []),
          ...(posData?.years || []),
        ]),
      ]
        .sort()
        .reverse()
    : (isPOS ? posData : isSL ? slData : spData)?.years || [];
  /* 當年／當月一定要在下拉裡，否則「停在當月」時選單會顯示不出目前選的是什麼 */
  const aY = aY0.includes(curYM.y)
    ? aY0
    : [...aY0, curYM.y].sort().reverse();
  const aM0 = isOverview
    ? sY !== "All" && sY !== "Custom"
      ? [
          ...new Set(
            [
              ...Object.values(slOrders)
                .filter((o) => String(o.date).startsWith(sY))
                .map((o) => String(o.date).substring(5, 7)),
              ...Object.values(spOrders)
                .filter((o) => String(o.date).startsWith(sY))
                .map((o) => String(o.date).substring(5, 7)),
              ...Object.values(posOrders)
                .filter((o) => String(o.date).startsWith(sY))
                .map((o) => String(o.date).substring(5, 7)),
            ].filter(Boolean)
          ),
        ].sort()
      : []
    : isPOS
    ? [
        ...new Set(
          Object.values(posOrders)
            .filter((o) => sY === "All" || String(o.date).startsWith(sY))
            .map((o) => String(o.date).substring(5, 7))
            .filter(Boolean)
        ),
      ].sort()
    : (isSL ? slData : spData)?.months || [];
  const aM =
    sY === curYM.y && !aM0.includes(curYM.m)
      ? [...aM0, curYM.m].sort()
      : aM0;

  useEffect(() => {
    setPage(0);
    setExpandedId(null);
  }, [lossOnly, dSearch, orderSort, sY, sM, platform, range]);
  /* 配方編輯器只在換平台、換期間時收起來；在訂單表搜尋或排序不關它 */
  useEffect(() => {
    setRecipeEditKey(null);
  }, [sY, sM, platform, range]);

  /* 2026-09-03 老闆定：載入不再自動跳到「資料裡的最新月份」，一律停在當月。
     當月還沒匯報表就顯示空白＋「此期間沒有任何有效訂單」提示，等匯入。
     （匯入報表後仍會跳到該批資料的最新月份，見三個 parser 結尾） */

  const slUsage = useMemo(() => buildUsage(slOrders), [slOrders]);
  const spUsage = useMemo(() => buildUsage(spOrders), [spOrders]);
  const posUsage = useMemo(() => buildUsage(posOrders), [posOrders]);

  /* 未過濾的完整商品清單（本期有賣的＋孤兒條目）。
     「未填成本 N」必須從這裡算，不能從畫面篩選後的 matrixList 算——
     否則在成本表打字搜尋就會讓 Hero 的未填提醒整個消失 */
  const matrixAll = useMemo(() => {
    const source =
      (isPOS
        ? posData?.matrixList
        : isSL
        ? slData?.matrixList
        : spData?.uniqueProducts) || [];
    const usage = isPOS ? posUsage : isSL ? slUsage : spUsage;
    /* 門市：只在未計入通路賣出的品項也列進成本資料庫（灰標），才填得到成本（F15） */
    const exclRows = isPOS
      ? (posData?.exclOnlyItems || []).map((p) => ({
          ...p,
          excludedOnly: true,
          profitContribution: 0,
          estProfit: 0,
          totalRevenue: 0,
          totalCost: 0,
        }))
      : [];
    /* 孤兒條目：有成本/配方但本期無銷售的商品——蝦皮先前完全看不到、無法刪除。
       用全歷史訂單找回商品名；查無紀錄則顯示 key */
    const known = new Set([...source, ...exclRows].map((p) => p.key));
    const orphanKeys = [
      ...new Set([...Object.keys(costs), ...Object.keys(recipes)]),
    ].filter((k) => !known.has(k));
    /* 官網／門市的 key 都是「商品名_選項」，可直接拆；蝦皮是 id 對 */
    const splitKey = isSL || isPOS;
    const orphans = orphanKeys.map((k) => {
      const nm = usage.nameMap[k];
      /* 查無歷史紀錄才從 key 拆；用最後一個底線切（商品名本身可能含「 _ 」） */
      const cut = splitKey ? k.lastIndexOf("_") : -1;
      return {
        key: k,
        name:
          nm?.name ||
          (splitKey ? (cut >= 0 ? k.slice(0, cut) : k) : `（查無商品名）${k}`),
        option:
          nm?.option ??
          (splitKey ? (cut >= 0 ? k.slice(cut + 1) : "").trim() || "標準規格" : ""),
        soldQty: 0,
        profitContribution: 0,
        estProfit: 0,
        totalRevenue: 0,
        totalCost: 0,
      };
    });
    const dayMs = 86400000;
    const withUsage = [...source, ...exclRows, ...orphans].map((p) => {
      const last = usage.lastSold[p.key] || null;
      const staleDays =
        last && usage.maxDate
          ? Math.floor(
              (Date.parse(usage.maxDate) - Date.parse(last)) / dayMs
            )
          : null;
      return {
        ...p,
        lastSold: last,
        staleDays,
        neverSold: !last,
        stale: !last || (staleDays !== null && staleDays >= 180),
      };
    });
    return withUsage;
  }, [
    isSL,
    isPOS,
    slData,
    spData,
    posData,
    costs,
    recipes,
    slUsage,
    spUsage,
    posUsage,
  ]);

  const missCost = useMemo(() => {
    /* 口徑＝本期真的有賣的商品（不含孤兒條目），且不受成本表的搜尋／篩選影響。
       以前用 matrixList 算，在搜尋框打字就會讓 Hero 的未填提醒整個消失 */
    const sold = matrixAll.filter((p) => (p.soldQty || 0) > 0);
    const miss = sold.filter((p) => {
      /* 門市掛了成本率的泛稱鍵＝有估算成本，不算未填 */
      if (isPOS && Number(posRatios[p.key]) > 0) return false;
      /* 本期每一列都已凍了非空快照成本的鍵＝淨利用的是快照，不算未填
         （選全年時已鎖月份的改名舊鍵以前會一直報未填）（F21） */
      if (p.unsnapped === false) return false;
      const v = costsEff[p.key];
      return v === undefined || v === null || v === "" || Number(v) === 0;
    });
    const rev = sold.reduce((t, p) => t + (p.totalRevenue || 0), 0);
    return {
      total: sold.length,
      n: miss.length,
      keys: new Set(miss.map((p) => p.key)),
      /* 只算真的沒成本的那幾列；選全年時，已鎖月份的營收不算進來 */
      share: rev > 0 ? miss.reduce((t, p) => t + (p.missRev || 0), 0) / rev : 0,
    };
  }, [matrixAll, costsEff, isPOS, posRatios]);

  const matrixList = useMemo(() => {
    /* 沒填成本的列毛利寫「—」，排序時跟沒有營收的一起沉底 */
    const gmOf = (p) =>
      p.totalRevenue > 0 && !missCost.keys.has(p.key)
        ? (p.totalRevenue - p.totalCost) / p.totalRevenue
        : -Infinity;
    const gpOf = (p) =>
      missCost.keys.has(p.key)
        ? -Infinity
        : p.profitContribution || p.estProfit || 0;
    return matrixAll
      .filter((p) => !cleanupOnly || p.stale)
      .filter((p) => !soldOnly || (p.soldQty || 0) > 0)
      /* 只看未填：打開那一刻的名單＋之後新缺的，剛填好的那列先留著（G-3） */
      .filter((p) => !missKeys || missKeys.has(p.key) || missCost.keys.has(p.key))
      .filter((p) => matchWords(dMSearch, p.name, p.option))
      .sort((a, b) => {
        const { key, dir } = costSort;
        const m = dir === "desc" ? -1 : 1;
        if (key === "name")
          return m * String(a.name).localeCompare(String(b.name));
        if (key === "soldQty") return m * ((a.soldQty || 0) - (b.soldQty || 0));
        if (key === "profit") return m * (gpOf(a) - gpOf(b));
        if (key === "margin") return m * (gmOf(a) - gmOf(b));
        if (key === "cost")
          return (
            m *
            ((Number(costsEff[a.key]) || 0) - (Number(costsEff[b.key]) || 0))
          );
        return 0;
      });
  }, [matrixAll, dMSearch, costSort, costsEff, cleanupOnly, soldOnly, missKeys, missCost]);

  /* 刪手填成本＋配方，10 秒內可復原；批次清理、列尾垃圾桶、移除配方共用（C-4／E-10） */
  const removeCostKeys = useCallback(
    (keys, msg, recipeOnly) => {
      const removedCosts = {};
      const removedRecipes = {};
      const { pf, costs: before } = costNow.current;
      const take = (setter, bag) =>
        setter((p) => {
          const n = { ...p };
          keys.forEach((k) => {
            if (n[k] !== undefined) {
              bag[k] = n[k];
              delete n[k];
            }
          });
          return n;
        });
      if (!recipeOnly) take(setCosts, removedCosts);
      take(setRecipes, removedRecipes);
      toast(msg, {
        type: "info",
        action: () => {
          /* 只補回「目前還是空的」鍵：使用者在這 10 秒內重填的成本不能被舊值蓋掉。
             「空」的口徑要跟 missCost／CostInput 一樣＝undefined／null／""／0——
             清除後那格若被聚焦再失焦會 commit 0，用 undefined 判會誤以為使用者填過。
             略過的鍵用 Set 收（updater 在 StrictMode 會跑兩次，計數器會重複加），
             而且 updater 要到 React 下一次 render 才執行，提示要等它跑完再讀 */
          const skipped = new Set();
          const blankCost = (v) =>
            v === undefined || v === null || v === "" || !(Number(v) > 0);
          const blankRecipe = (v) => !Array.isArray(v) || v.length === 0;
          /* 配方優先於手填：刪掉後改填手填成本的，把舊配方補回去會讓新填的失效 */
          const nowC = costNow.current.costsAll[pf] || {};
          const nowR = costNow.current.recipesAll[pf] || {};
          const redone = new Set(
            keys.filter(
              (k) =>
                !blankRecipe(nowR[k]) ||
                (!blankCost(nowC[k]) &&
                  !(recipeOnly && Number(nowC[k]) === Number(before[k])))
            )
          );
          const restore = (setter, removed, blank) =>
            setter((p) => {
              const n = { ...p };
              Object.entries(removed).forEach(([k, v]) => {
                if (!redone.has(k) && blank(n[k])) n[k] = v;
                else skipped.add(k);
              });
              return n;
            });
          restore(setCosts, removedCosts, blankCost);
          restore(setRecipes, removedRecipes, blankRecipe);
          setTimeout(() => {
            if (skipped.size > 0)
              toast(
                `已復原，但略過 ${skipped.size} 項（清除後已重新填過，保留新值）`,
                { type: "warning", duration: 8000 }
              );
          }, 0);
        },
        actionLabel: "復原",
      });
    },
    [setCosts, setRecipes, toast]
  );
  /* 一鍵清理：刪除目前清單（久未使用過濾後）的手填成本與配方，可復原。
     「從未售出」的鍵不進批次刪除：照交接檔七之五第 3 條，限定組合上架就先建配方，
     那些配方在第一筆訂單進來前都是「無銷售紀錄」，批次清掉會把正在賣的新品刪掉（F25）。
     它們只能逐列刪。 */
  const cleanKeys = matrixList.filter((p) => !p.neverSold).map((p) => p.key);
  const cleanSkippedNew = matrixList.length - cleanKeys.length;
  const bulkCleanStale = () => {
    if (!guardWrite()) return;
    const keys = cleanKeys;
    if (!keys.length) return;
    setConfirmBox({
      title: "清除久未使用條目",
      message:
        `將刪除目前清單中 ${keys.length} 項（180 天以上沒賣）的手填成本與配方。` +
        (cleanSkippedNew > 0
          ? `\n另 ${cleanSkippedNew} 項從未售出（可能是剛上架預先建好的配方）不會一起刪，要刪請逐列處理。`
          : "") +
        `\n訂單紀錄不受影響；之後若再售出，商品會重新出現在清單（成本需重填）。\n10 秒內可在右下角通知按「復原」。`,
      danger: true,
      onOk: () => removeCostKeys(keys, `已清除 ${keys.length} 項成本／配方`),
    });
  };

  const filteredOrders = useMemo(() => {
    if (!currentData) return [];
    const list = currentData.orderList;
    return list
      .filter((o) => {
        /* 缺成本的單算不出賺賠，不混進虧損單 */
        if (
          lossOnly &&
          (o.missCost || (isSL ? o.net >= 0 : o.finalNetProfit >= 0))
        )
          return false;
        /* 三頁同一套比對：規格也找得到（以前「半斤」78 張只出來 23 張），打幾個詞就每個詞都要有 */
        return matchWords(
          dSearch,
          o.orderId,
          o.status,
          o.paymentMethod,
          o.deliveryMethod,
          ...(o.items || []).map((i) => `${i.name} ${i.option || ""}`)
        );
      })
      .sort((a, b) => {
        const { key, dir } = orderSort;
        const m = dir === "desc" ? -1 : 1;
        const gv = (o) =>
          isSL
            ? {
                date: o.date,
                revenue: o.revenue,
                fee: o.channelFee,
                cost: o.oCost,
                profit: o.currentOrderContribution,
                net: o.net,
              }
            : {
                date: o.date,
                revenue: o.localGross,
                fee: o.channelFee,
                cost: o.orderCost,
                profit: o.grossProfit,
                net: o.finalNetProfit,
              };
        const av = gv(a),
          bv = gv(b);
        if (key === "date")
          return (
            m * `${a.date}${a.orderId}`.localeCompare(`${b.date}${b.orderId}`)
          );
        /* 缺成本的單沒有成本、毛利、淨利可比，升冪降冪都排最後（跟門市一樣） */
        if (
          ["cost", "profit", "net"].includes(key) &&
          !!a.missCost !== !!b.missCost
        )
          return a.missCost ? 1 : -1;
        if (key === "revenue")
          return m * ((av.revenue || 0) - (bv.revenue || 0));
        if (key === "fee") return m * ((av.fee || 0) - (bv.fee || 0));
        if (key === "cost") return m * ((av.cost || 0) - (bv.cost || 0));
        if (key === "profit") return m * ((av.profit || 0) - (bv.profit || 0));
        if (key === "net") return m * ((av.net || 0) - (bv.net || 0));
        return 0;
      });
  }, [currentData, isSL, lossOnly, dSearch, orderSort]);

  /* 分頁夾住：資料變少（如重置本期）時避免停在超出範圍的頁碼 */
  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / pageSize));
  const curPage = Math.min(page, totalPages - 1);
  const pagedOrders = useMemo(
    () => filteredOrders.slice(curPage * pageSize, (curPage + 1) * pageSize),
    [filteredOrders, curPage, pageSize]
  );

  /* 目前平台的訂單集（快照鎖定／參數檢視共用；門市與官網蝦皮同一套機制） */
  const ordersOfPlatform = isPOS ? posOrders : isSL ? slOrders : spOrders;
  const isLocked = useMemo(() => {
    if (!currentData?.orderList?.length) return false;
    const src = ordersOfPlatform;
    return currentData.orderList.every((o) => {
      const t = src[o.orderId];
      if (!t?.snapshotFeeParams) return false;
      /* 門市「交易有、明細沒對到」的單沒有品項可凍結成本，只凍參數即視為已鎖 */
      if (!t.items?.length) return isPOS;
      return t.items.every((i) =>
        Object.prototype.hasOwnProperty.call(i, "snapshotCost")
      );
    });
  }, [currentData, ordersOfPlatform, isPOS]);

  /* 「只看未填」：換期間或鎖定就收掉；全部填好也收掉並說一聲（G-3） */
  const costView = `${platform}|${sY}|${sM}|${range.from}|${range.to}`;
  const missView = useRef("");
  useEffect(() => {
    if (!missKeys) return;
    if (isLocked || missView.current !== costView) setMissKeys(null);
    else if (missCost.n === 0 && !recipeEditKey) {
      setMissKeys(null);
      toast("本期成本都填好了", { type: "success" });
    }
  }, [missKeys, isLocked, costView, missCost.n, recipeEditKey, toast]);
  /* 建議配方：有未填、又還沒鎖定才算（鎖定後不要出現未填，老闆 2026-09-03）（G-1） */
  const suggest = useMemo(() => {
    if (isOverview || isLocked || !missCost.n) return null;
    const find = buildSuggest(
      suggestRows(
        { sl: slRecipes, sp: spRecipes, pos: posRecipes },
        { sl: slUsage, sp: spUsage, pos: posUsage },
        spOrders
      ),
      components
    );
    const pf = isPOS ? "pos" : isSL ? "sl" : "sp";
    const out = new Map();
    matrixAll.forEach((p) => {
      if (!missCost.keys.has(p.key)) return;
      const qty = p.paidQty ?? p.soldQty;
      const s = find({ pf, key: p.key, name: p.name, option: p.option });
      out.set(p.key, sgGate(s, qty > 0 ? (p.totalRevenue || 0) / qty : 0, components));
    });
    return out;
  }, [
    isOverview, isLocked, isPOS, isSL, missCost, matrixAll, components, spOrders,
    slRecipes, spRecipes, posRecipes, slUsage, spUsage, posUsage,
  ]);
  const sureItems = useMemo(
    () => (suggest ? matrixAll.filter((p) => suggest.get(p.key)?.sure) : []),
    [suggest, matrixAll]
  );

  /* 目前檢視期間鎖進快照的費率參數（回答「這個月當時用的是幾 %」）；
     期間內若有多組（各月不同）會分組列出 */
  const snapParams = useMemo(() => {
    if (!currentData?.orderList?.length) return null;
    const src = ordersOfPlatform;
    const norm = (v) =>
      v === null || v === undefined || Number.isNaN(Number(v))
        ? null
        : Number(v);
    const sets = new Map();
    /* 鎖定時成本未填（snapshotCost:null）的品項不受快照保護，
       會跟著之後的成本表變動——統計出來明白告知 */
    const nullCostKeys = new Set();
    currentData.orderList.forEach((o) => {
      const rec = src[o.orderId];
      (rec?.items || []).forEach((i) => {
        if (
          Object.prototype.hasOwnProperty.call(i, "snapshotCost") &&
          i.snapshotCost === null
        )
          nullCostKeys.add(i.key);
      });
      const sp = rec?.snapshotFeeParams;
      if (!sp) return;
      const p = {
        opExpense: norm(sp.opExpense),
        tax: norm(sp.tax),
      };
      const key = `${p.opExpense}|${p.tax}`;
      if (!sets.has(key)) sets.set(key, { ...p, count: 0 });
      sets.get(key).count++;
    });
    if (!sets.size) return null;
    const list = [...sets.values()].sort((a, b) => b.count - a.count);
    return { list, mixed: sets.size > 1, nullCostCount: nullCostKeys.size };
  }, [currentData, ordersOfPlatform]);
  const pct = (v) => (v === null ? "—" : `${v}%`);
  /* 官網、蝦皮沒鎖定時也寫出現在是用幾 % 算的（以前只有門市會寫） */
  /* 沒鎖：這裡放「鎖定快照」；鎖好了只寫「已鎖定」，解除的按鈕在側欄那個橘框裡
     （會動到已鎖月份的按鈕，以前紅底夾在警告跟虧損中間，看起來像警示、手機也容易按錯） */
  const lockTag = isLocked ? (
    <Tag v="default">
      <Lock size={10} /> {snapParams?.mixed ? "已鎖定（參數不只一組，見側欄）" : "已鎖定"}
    </Tag>
  ) : (
    <Btn onClick={() => toggleSnap()}>
      <Lock size={11} /> 鎖定快照
    </Btn>
  );
  const liveFeeTag = isLocked ? null : (
    <Tag v="default" className="m-hide">
      {snapParams ? "部分訂單帶快照（見側欄）・現值" : "即時"} 營業費{" "}
      {parseFloat(slFp.opExpense) || 0}%・稅 {parseFloat(slFp.tax) || 0}%
    </Tag>
  );

  /* mode：undefined＝依目前狀態鎖定／解除；"fill"＝已鎖月份只補「成本未填（null）」的品項，
     不動參數與其他品項（以前唯一的路是解除→重鎖，會把整月凍結成本一起丟掉）（F05） */
  const toggleSnap = (mode) => {
    /* 以前無聲 return，按了像當掉（2026-11-03 稽核） */
    if (!currentData?.orderList?.length) {
      toast("本期沒有訂單可以鎖定", { type: "info" });
      return;
    }
    if (!guardWrite()) return;
    /* 各月營業費 % 不同：限制單一月份操作，避免跨月訂單被寫入同一組（今天的）參數
       （用 effM：該平台沒資料的月份會被視為全月份，不能拿來鎖） */
    if (sY === "All" || sY === "Custom" || effM === "All") {
      toast(
        "請先切換到「單一月份」再鎖定／解除快照——各月營業費 % 不同，跨月操作會把同一組參數寫進所有月份",
        { type: "warning", duration: 8000 }
      );
      return;
    }
    const fill = mode === "fill";
    const wasLocked = isLocked && !fill;
    {
      const fpChk = isSL || isPOS ? slFp : spFpEff;
      if (!wasLocked && (numOrNull(fpChk.opExpense) === null || numOrNull(fpChk.tax) === null)) {
        toast("側欄的營業費或稅率是空的，先填好再鎖定（空值會被凍成 0%）", {
          type: "warning",
          duration: 8000,
        });
        return;
      }
    }
    /* 解除會丟掉的凍結成本：先算好給確認框講清楚，並留一份讓 10 秒內可以復原 */
    /* 現值口徑跟「重新鎖定」同一套：有效成本 > 0 用它，門市泛稱鍵走成本率；都沒有＝重鎖後變未填
       （以前只看有效成本，門市 8 月 46 列成本率品項被當成 0，差額報成 −113,839，實際 −4,397）（複審 C1） */
    const unitNow = (i) => {
      const eff = Number(costsEff[i.key]);
      if (eff > 0) return eff;
      return isPOS ? posRatioUnit(i, costsEff, posRatios) : null;
    };
    const frozen = { n: 0, frozenSum: 0, nowSum: 0, unfilled: 0 };
    if (wasLocked)
      currentData.orderList.forEach((o) => {
        (ordersOfPlatform[o.orderId]?.items || []).forEach((i) => {
          if (
            Object.prototype.hasOwnProperty.call(i, "snapshotCost") &&
            i.snapshotCost !== null
          ) {
            const q = Number(i.qty) || 1;
            const u = unitNow(i);
            frozen.n++;
            frozen.frozenSum += (Number(i.snapshotCost) || 0) * q;
            frozen.nowSum += (u || 0) * q;
            if (u === null) frozen.unfilled++;
          }
        });
      });
    /* 補鎖模式：先算這次真的補得起來的列數（成本仍是空的，補了也還是 null）（複審 C3） */
    if (fill) {
      let fillable = 0;
      currentData.orderList.forEach((o) => {
        const t = ordersOfPlatform[o.orderId];
        if (!t?.snapshotFeeParams) return;
        (t.items || []).forEach((i) => {
          if (
            Object.prototype.hasOwnProperty.call(i, "snapshotCost") &&
            i.snapshotCost === null &&
            unitNow(i) !== null
          )
            fillable++;
        });
      });
      if (!fillable) {
        toast("這些品項的成本仍未填，先到成本表補好成本再補鎖", {
          type: "warning",
          duration: 8000,
        });
        return;
      }
    }
    /* 本期既有快照只有一組參數時，還沒鎖的單沿用那一組補鎖，不用今天的側欄值：
       舊月份新進來的單（例：蝦皮 2 月那張部分退款單）才不會被凍成今天的 35%（複審 B1／C2）。
       本期沒有快照、或已經不只一組時，照舊用目前側欄參數 */
    const monthFp = (() => {
      const sets = new Map();
      currentData.orderList.forEach((o) => {
        const sp = ordersOfPlatform[o.orderId]?.snapshotFeeParams;
        if (sp) sets.set(`${sp.opExpense}|${sp.tax}`, sp);
      });
      return sets.size === 1 ? [...sets.values()][0] : null;
    })();
    const apply = () => {
      const backup = {};
      /* 門市沿用官網的營業費／稅率參數（無平台抽成）；
         蝦皮的營業費／稅率也吃全公司口徑（spFpEff） */
      const fp = isSL || isPOS ? slFp : spFpEff;
      const setter = isPOS ? setPosOrders : isSL ? setSlOrders : setSpOrders;
      /* functional update：以「按下確定當下」的最新訂單集為基底，
         避免確認框開啟期間遠端同步進來的訂單被過期閉包覆蓋 */
      setter((src) => {
        const no = { ...src };
        currentData.orderList.forEach((o) => {
          const tg = no[o.orderId];
          if (!tg) return;
          /* 補鎖只處理已鎖的單，不碰未鎖單的參數（複審 C3） */
          if (fill && !tg.snapshotFeeParams) return;
          /* 門市無明細單也要凍參數（營業費／稅率），否則該月永遠鎖不起來；官網蝦皮維持原邏輯 */
          if (!tg.items?.length && !isPOS) return;
          if (wasLocked) {
            backup[o.orderId] = {
              snapshotFeeParams: tg.snapshotFeeParams,
              items: (tg.items || []).map((i) => ({
                has: Object.prototype.hasOwnProperty.call(i, "snapshotCost"),
                snapshotCost: i.snapshotCost,
                snapshotEst: i.snapshotEst,
              })),
            };
            const nx = { ...tg };
            nx.items = (tg.items || []).map((i) => {
              const ni = { ...i };
              delete ni.snapshotCost;
              delete ni.snapshotEst;
              return ni;
            });
            delete nx.snapshotFeeParams;
            no[o.orderId] = nx;
          } else {
            /* 鎖定＝「只補空缺」：已有快照參數的單沿用原參數（各月營業費不同，重匯後補鎖
               不能把歷史 % 蓋成今天的）；已凍結的品項不動，只補沒有快照的品項。
               要整月換參數走「解除 → 改 → 鎖定」。淨利目標是對照線，不進快照。 */
            no[o.orderId] = {
              ...tg,
              snapshotFeeParams: tg.snapshotFeeParams || monthFp || {
                opExpense: numOrNull(fp.opExpense),
                tax: numOrNull(fp.tax),
              },
              items: (tg.items || []).map((i) => {
                if (
                  Object.prototype.hasOwnProperty.call(i, "snapshotCost") &&
                  i.snapshotCost !== null
                )
                  return i;
                /* 凍結「有效成本」；泛稱鍵凍結「該列單價×成本率」並標 snapshotEst；
                   成本 0／空白一律凍 null（＝不受保護，走既有「未填」警示），不能凍成 0 當作有成本 */
                const eff = Number(costsEff[i.key]);
                const rUnit =
                  isPOS && !(eff > 0) ? posRatioUnit(i, costsEff, posRatios) : null;
                return {
                  ...i,
                  snapshotCost: eff > 0 ? eff : rUnit,
                  snapshotEst: !(eff > 0) && rUnit !== null,
                };
              }),
            };
          }
        });
        return no;
      });
      if (!wasLocked) {
        toast(fill ? "已補鎖本期成本未填的品項" : "已鎖定本期成本快照", { type: "success" });
        return;
      }
      /* 復原：只放回「還沒被重新鎖定、品項數沒變」的單（期間內重匯／重鎖過的不覆蓋） */
      toast("已解除快照", {
        type: "info",
        actionLabel: "復原",
        action: () => {
          const skipped = new Set();
          setter((src) => {
            const no = { ...src };
            Object.entries(backup).forEach(([id, b]) => {
              const cur = no[id];
              if (!cur || cur.snapshotFeeParams || (cur.items || []).length !== b.items.length) {
                skipped.add(id);
                return;
              }
              no[id] = {
                ...cur,
                snapshotFeeParams: b.snapshotFeeParams,
                items: cur.items.map((i, k) => {
                  const s = b.items[k];
                  if (!s || !s.has) return i;
                  const ni = { ...i, snapshotCost: s.snapshotCost };
                  if (s.snapshotEst !== undefined) ni.snapshotEst = s.snapshotEst;
                  return ni;
                }),
              };
            });
            return no;
          });
          setTimeout(() => {
            if (skipped.size)
              toast(`已復原，但略過 ${skipped.size} 張（這 10 秒內已重新鎖定或重匯過）`, {
                type: "warning",
                duration: 8000,
              });
          }, 0);
        },
      });
    };
    const fp = isSL || isPOS ? slFp : spFpEff;
    const curLine = `營業費 ${fp.opExpense}%・稅率 ${fp.tax}%${
      isPOS ? "（門市：稅只課有開發票的單）" : ""
    }`;
    const snapLine =
      snapParams && !snapParams.mixed
        ? `營業費 ${pct(snapParams.list[0].opExpense)}・稅率 ${pct(
            snapParams.list[0].tax
          )}`
        : snapParams
        ? "各月不同（見側欄明細）"
        : "—";
    if (fill) {
      setConfirmBox({
        title: "補鎖未填項",
        message: `只把本期「鎖定時成本未填」的品項用目前成本表補凍結；已凍結的品項與費率參數都不動。\n\n補凍後這些品項就受快照保護，之後改成本表不會再影響本期。`,
        danger: false,
        onOk: apply,
      });
      return;
    }
    const diff = frozen.nowSum - frozen.frozenSum;
    setConfirmBox({
      title: wasLocked ? "解除快照" : "鎖定快照",
      message: wasLocked
        ? `原快照參數：${snapLine}\n\n解除後，本期訂單將改回以「目前」側欄參數即時計算（${curLine}）。` +
          (frozen.n > 0
            ? `\n\n⚠ 同時會丟棄 ${frozen.n} 個品項列的凍結成本（凍結合計 ${fmt$(
                frozen.frozenSum
              )}；以目前成本表重算為 ${fmt$(frozen.nowSum)}，${
                Math.abs(diff) < 1 ? "沒有差額" : `差 ${diff > 0 ? "+" : "-"}${fmt$(Math.abs(diff))}`
              }）。重新鎖定會以現行成本表重凍${
                frozen.unfilled > 0
                  ? `——其中 ${frozen.unfilled} 列以目前成本表對不到成本，重鎖後會變成未填`
                  : ""
              }。`
            : "") +
          (snapParams?.nullCostCount > 0
            ? `\n\n只想補未填成本的品項：取消，改按側欄的「補鎖未填項」。`
            : "") +
          `\n\n10 秒內可在右下角通知按「復原」。`
        : (monthFp
            ? `本期已有 ${
                snapParams ? snapParams.list.reduce((s, p) => s + p.count, 0) : 0
              } 筆帶快照（${snapLine}）。還沒鎖的訂單會沿用同一組參數補鎖（不是目前側欄的 ${curLine}），既有快照的參數與成本不會被覆蓋。`
            : `鎖定後，本期訂單將固定採用目前參數：\n${curLine}\n\n之後修改側欄參數不會影響本期（「淨利目標」僅為對照線，不隨快照鎖定）。若本期實際營業費 % 還不確定，可先鎖定，之後「解除 → 改 % → 重新鎖定」修正（解除會連品項成本一起以現值重凍）。${
                snapParams
                  ? `\n\nℹ 本期已有 ${snapParams.list.reduce((s, p) => s + p.count, 0)} 筆帶快照（${snapLine}）——本次只補「還沒鎖」的訂單／品項，既有快照的參數與成本不會被覆蓋。`
                  : ""
              }`) +
          `${
          missCost.n > 0
            ? `\n\n⚠ 目前有 ${missCost.n} 項商品成本未填：未填項不受快照保護，之後改成本表仍會影響本期數字，建議先補成本再鎖定。`
            : ""
        }`,
      danger: wasLocked,
      onOk: apply,
    });
  };

  const expC = () => {
    /* v2 備份：手填成本＋本平台配方＋共用原料庫一起打包 */
    const pfTag = isPOS ? "pos" : isSL ? "sl" : "sp";
    const bundle = {
      __v: 2,
      platform: pfTag,
      costs,
      recipes,
      components,
      ...(isPOS ? { ratios: posRatios } : {}),
    };
    const b = new Blob([JSON.stringify(bundle, null, 2)], {
      type: "application/json",
    });
    /* 日期用台灣當天（以前用 UTC，早上 8 點前按檔名會少一天） */
    const t = new Date();
    const ymd = [t.getFullYear(), t.getMonth() + 1, t.getDate()]
      .map((n) => String(n).padStart(2, "0"))
      .join("-");
    downloadBlob(b, `${pfTag}_costs_${ymd}.json`);
    toast(
      `已備份${isPOS ? "門市" : isSL ? "官網" : "蝦皮"}成本、配方${
        isPOS ? "、成本率" : ""
      }與原料庫`,
      { type: "success" }
    );
  };
  const impC = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    /* 與報表匯入、成本編輯同一道閘門：首載四份快照到齊前不收寫入，
       否則首份 meta 快照一到就把剛還原的整張表蓋回雲端版 */
    if (!guardWrite("還原")) {
      e.target.value = "";
      return;
    }
    const r = new FileReader();
    r.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        const isPlainObj = (v) =>
          v && typeof v === "object" && !Array.isArray(v);
        if (!isPlainObj(parsed)) throw new Error("not-an-object");
        /* 版本守門：未來的 __v:3 用舊版工具還原會把 __v/platform/costs 當成商品鍵寫進成本表 */
        if (parsed.__v !== undefined && parsed.__v !== 2) {
          toast(
            `這份備份是 v${parsed.__v} 格式，這個版本的工具讀不懂，已中止（請用產生它的版本還原）`,
            { type: "error", duration: 9000 }
          );
          return;
        }
        const pfTag = isPOS ? "pos" : isSL ? "sl" : "sp";
        const pfName = (t) =>
          t === "pos" ? "門市" : t === "sl" ? "官網" : "蝦皮";
        if (parsed.__v === 2) {
          /* 形狀檢查：壞檔會產生垃圾成本鍵，或讓 compGroups 對 null 取屬性直接炸掉整頁 */
          const costsIn = isPlainObj(parsed.costs) ? parsed.costs : {};
          const recipesIn = isPlainObj(parsed.recipes) ? parsed.recipes : {};
          const compsIn = isPlainObj(parsed.components) ? parsed.components : {};
          const ratiosIn = isPlainObj(parsed.ratios) ? parsed.ratios : {};
          const comps = Object.fromEntries(
            Object.entries(compsIn).filter(
              ([, v]) => isPlainObj(v) && typeof v.name === "string"
            )
          );
          const recs = Object.fromEntries(
            Object.entries(recipesIn).filter(
              ([, v]) =>
                Array.isArray(v) && v.every((l) => isPlainObj(l) && l.compId)
            )
          );
          /* 組件是三平台共用：還原舊備份會讓另外兩個平台的配方成本一起變動。
             會變動的兩種：單價不同的、以及「本機已刪但備份裡還有、且還有配方在引用」的
             （還原會把它復活，引用它的配方成本從 0 跳回單價） */
          const refIds = new Set();
          [slRecipes, spRecipes, posRecipes].forEach((rs) =>
            Object.values(rs || {}).forEach((ls) =>
              (ls || []).forEach((l) => refIds.add(l.compId))
            )
          );
          const compChanged = Object.entries(comps).filter(([id, v]) =>
            components[id]
              ? Number(components[id].price) !== Number(v.price)
              : refIds.has(id)
          ).length;
          const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
          const doRestore = () => {
            /* 「匯入前」的值在按確定的當下、從最新 state 裡抓（functional updater），
               不是選檔那一輪 render 的閉包；而且只記「這次匯入會覆蓋的鍵」——
               復原時只退這些鍵，別的鍵（可能已被別台改過）不動 */
            const prev = { costs: {}, recipes: {}, components: {}, ratios: {} };
            const snap = (bucket, p, incoming) => {
              Object.keys(incoming).forEach((k) => {
                if (has(p, k)) bucket[k] = p[k];
              });
            };
            setCosts((p) => {
              snap(prev.costs, p, costsIn);
              return { ...p, ...costsIn };
            });
            setRecipes((p) => {
              snap(prev.recipes, p, recs);
              return { ...p, ...recs };
            });
            setComponents((p) => {
              snap(prev.components, p, comps);
              return { ...p, ...comps };
            });
            if (isPOS)
              setPosRatios((p) => {
                snap(prev.ratios, p, ratiosIn);
                return { ...p, ...ratiosIn };
              });
            const revert = (setter, incoming, before) =>
              setter((p) => {
                const n = { ...p };
                Object.keys(incoming).forEach((k) => {
                  if (has(before, k)) n[k] = before[k];
                  else delete n[k];
                });
                return n;
              });
            toast("成本＋配方＋原料庫還原成功", {
              type: "success",
              action: () => {
                revert(setCosts, costsIn, prev.costs);
                revert(setRecipes, recs, prev.recipes);
                revert(setComponents, comps, prev.components);
                if (isPOS) revert(setPosRatios, ratiosIn, prev.ratios);
                toast("已還原到匯入前的狀態（只退這次匯入的鍵）", { type: "info" });
              },
              actionLabel: "復原",
              duration: 12000,
            });
          };
          setConfirmBox({
            title: "還原成本備份",
            message:
              (parsed.platform && parsed.platform !== pfTag
                ? `⚠ 這是「${pfName(parsed.platform)}」的備份，但目前在「${pfName(
                    pfTag
                  )}」頁——還原會把別平台的商品鍵灌進這裡。\n\n`
                : "") +
              `將覆蓋：手填成本 ${Object.keys(costsIn).length} 項、配方 ${
                Object.keys(recs).length
              } 項、原料庫 ${Object.keys(comps).length} 項${
                isPOS ? `、成本率 ${Object.keys(ratiosIn).length} 項` : ""
              }。\n${
                compChanged > 0
                  ? `其中 ${compChanged} 個組件單價會變動——原料庫是三平台共用，官網／蝦皮／門市所有掛到這些組件的配方成本會一起改變。\n`
                  : ""
              }\n匯入後 12 秒內可在右下角通知按「復原」。`,
            danger: parsed.platform && parsed.platform !== pfTag,
            onOk: doRestore,
          });
        } else {
          /* 舊版備份＝純成本表：值必須全是數字，否則是誤選的無關 JSON */
          const vals = Object.values(parsed);
          if (!vals.length || !vals.every((v) => Number.isFinite(Number(v)))) {
            toast(
              "這份 JSON 不像成本備份（內容不是「商品鍵→數字」），已中止",
              { type: "error", duration: 9000 }
            );
            return;
          }
          setConfirmBox({
            title: "還原舊版成本表",
            message: `將覆蓋目前「${pfName(pfTag)}」的手填成本 ${
              vals.length
            } 項（舊版備份不含配方與原料庫）。`,
            danger: false,
            onOk: () => {
              /* 同 v2：匯入前的值從最新 state 抓、復原只退這次匯入的鍵 */
              const before = {};
              setCosts((p) => {
                Object.keys(parsed).forEach((k) => {
                  if (Object.prototype.hasOwnProperty.call(p, k)) before[k] = p[k];
                });
                return { ...p, ...parsed };
              });
              toast("成本資料匯入成功", {
                type: "success",
                action: () =>
                  setCosts((p) => {
                    const n = { ...p };
                    Object.keys(parsed).forEach((k) => {
                      if (Object.prototype.hasOwnProperty.call(before, k)) n[k] = before[k];
                      else delete n[k];
                    });
                    return n;
                  }),
                actionLabel: "復原",
                duration: 12000,
              });
            },
          });
        }
      } catch {
        toast("匯入失敗：請選擇本工具「備份」產生的 JSON 檔", {
          type: "error",
        });
      }
    };
    r.readAsText(f);
    e.target.value = "";
  };
  /* ─── 原料庫與配方操作 ────────────────────────────────────── */
  const compUsage = useMemo(() => {
    const u = {};
    /* 算「幾個配方用到」而不是「幾行用到」：同一配方重複加同一組件會有兩行，
       刪除警告若照行數會高報（「被 2 個配方使用中」但其實只有 1 個） */
    [slRecipes, spRecipes, posRecipes].forEach((rs) =>
      Object.values(rs || {}).forEach((lines) =>
        new Set((lines || []).map((l) => l.compId)).forEach((id) => {
          u[id] = (u[id] || 0) + 1;
        })
      )
    );
    return u;
  }, [slRecipes, spRecipes, posRecipes]);
  const addComponent = () => {
    if (!guardWrite()) return;
    const name = safeText(newComp.name);
    const price = Number(newComp.price);
    if (!name) {
      toast("請輸入組件名稱（例：高山茶 150g、禮盒A、提袋）", {
        type: "warning",
      });
      return;
    }
    /* 沒填單價（名稱欄習慣性按 Enter）以前會靜默建出 0 元組件，掛進配方成本就少一塊（F41） */
    if (String(newComp.price ?? "").trim() === "" || !(price > 0)) {
      toast("請輸入單價（大於 0）再新增", { type: "warning" });
      return;
    }
    setComponents((p) => ({
      ...p,
      [newCompId()]: {
        name,
        price,
        cat: safeText(newComp.cat),
      },
    }));
    setNewComp({ name: "", price: "", cat: "" });
  };
  /* 成本表的按鈕要讀的最新資料放 ref：函式不用跟著資料換新，改一格成本不會整張表重畫（C-5） */
  const costNow = useRef({});
  useEffect(() => {
    costNow.current = {
      pf: isPOS ? "pos" : isSL ? "sl" : "sp",
      costs,
      recipes,
      ratios: isPOS ? posRatios : {},
      components,
      suggest,
      costsAll: { sl: slCosts, sp: spCosts, pos: posCosts },
      recipesAll: { sl: slRecipes, sp: spRecipes, pos: posRecipes },
      orders: { sl: slOrders, sp: spOrders, pos: posOrders },
    };
  });
  const writeCompPrice = useCallback(
    (compId, was, n) => {
      const { components: cs, recipesAll, orders } = costNow.current;
      setComponents((p) =>
        p[compId] ? { ...p, [compId]: { ...p[compId], price: n } } : p
      );
      const cur = nowYM();
      const note = priceNote(openMonthsOf(compId, recipesAll, orders), `${cur.y}-${cur.m}`);
      toast(`${cs[compId]?.name || "原料"} ${was} → ${n}。${note.text}`, {
        type: note.late ? "warning" : "success",
        actionLabel: "復原",
        /* 這 10 秒內又被改過就不動，留新的 */
        action: () => {
          if (Number(costNow.current.components[compId]?.price) !== n) {
            toast("後來又改過這個單價，保留新的", { type: "info" });
            return;
          }
          setComponents((p) =>
            p[compId] ? { ...p, [compId]: { ...p[compId], price: was } } : p
          );
        },
      });
    },
    [toast]
  );
  const commitCompField = useCallback((compId, field, value) => {
    if (!guardWrite()) return false;
    if (field === "price") {
      /* 空值不寫（FpInput 已擋，這裡防別的呼叫者） */
      const t = String(value ?? "").trim();
      const n = Number(t);
      if (t === "" || !Number.isFinite(n) || n < 0) return false;
      const c = costNow.current.components?.[compId];
      if (!c) return false;
      const was = Number(c.price) || 0;
      if (n === was) return false;
      /* 差 3 倍以上多半是多打或少打一個 0：框先退回原價，按確定才寫 */
      if (was > 0 && (n > was * 3 || n < was / 3)) {
        setConfirmBox({
          title: "單價差很多，再看一次",
          message: `「${c.name}」要從 ${was} 改成 ${n}。\n沒有打錯就按「確定」。`,
          danger: false,
          /* 按著 Enter 不放會連發：焦點先放「取消」，寧可不改 */
          safe: true,
          onOk: () => writeCompPrice(compId, was, n),
        });
        return false;
      }
      writeCompPrice(compId, was, n);
      return true;
    }
    setComponents((p) => {
      const c = p[compId];
      if (!c) return p;
      /* 點進去沒改就離開：不要換新物件，不然三平台成本會整套重算一次（C-11） */
      const t = safeText(value);
      if (field === "cat")
        return t === safeText(c.cat) ? p : { ...p, [compId]: { ...c, cat: t } };
      return t && t !== c.name ? { ...p, [compId]: { ...c, name: t } } : p;
    });
  }, [guardWrite, writeCompPrice]);
  /* 原料庫分組（未分類排最後）與既有分類清單（datalist 建議用） */
  const compGroups = useMemo(() => {
    const g = {};
    Object.entries(components).forEach(([id, c]) => {
      const cat = safeText(c.cat) || "未分類";
      (g[cat] = g[cat] || []).push([id, c]);
    });
    return Object.entries(g).sort((a, b) =>
      a[0] === "未分類"
        ? 1
        : b[0] === "未分類"
        ? -1
        : a[0].localeCompare(b[0], "zh-Hant")
    );
  }, [components]);
  const compCats = useMemo(
    () =>
      [
        ...new Set(
          Object.values(components)
            .map((c) => safeText(c.cat))
            .filter(Boolean)
        ),
      ].sort((a, b) => a.localeCompare(b, "zh-Hant")),
    [components]
  );
  const deleteComponent = (compId) => {
    if (!guardWrite()) return;
    const used = compUsage[compId] || 0;
    setConfirmBox({
      title: "刪除成本組件",
      message:
        `確定刪除「${components[compId]?.name || compId}」？` +
        (used > 0
          ? `\n⚠ 它被 ${used} 個配方使用中——刪除後那些配方會少掉這個組件的成本（以 0 計），建議先到配方裡移除引用。` +
            `\n刪除後 10 秒內可按「復原」接回；之後重新新增同名組件不會自動接回配方。`
          : ""),
      danger: true,
      onOk: () => {
        /* 復原要放回同一個 id，引用它的配方才會自己接回（新增同名會拿到新 id）（F16） */
        const removed = components[compId];
        setComponents((p) => {
          const n = { ...p };
          delete n[compId];
          return n;
        });
        if (removed)
          toast(`已刪除組件「${removed.name}」`, {
            type: "info",
            actionLabel: "復原",
            action: () =>
              setComponents((p) => (p[compId] ? p : { ...p, [compId]: removed })),
          });
      },
    });
  };
  const setRecipeLine = useCallback(
    (key, idx, patch) =>
      guardWrite() &&
      setRecipes((p) => {
        const lines = [...(p[key] || [])];
        if (patch === null) lines.splice(idx, 1);
        else lines[idx] = { ...lines[idx], ...patch };
        const n = { ...p };
        if (lines.length) n[key] = lines;
        else delete n[key];
        return n;
      }),
    [guardWrite, setRecipes]
  );
  const addRecipeLine = useCallback(
    (key, compId) => {
      if (!compId || !guardWrite()) return;
      setRecipes((p) => ({
        ...p,
        [key]: [...(p[key] || []), { compId, qty: 1 }],
      }));
    },
    [guardWrite, setRecipes]
  );
  /* 刪掉後會怎樣：有幾張還沒鎖定的單用到它 */
  const afterRemove = useCallback((key) => {
    const { pf, ratios, orders } = costNow.current;
    const n = openCostOrders(pf, orders[pf]).filter((o) => o.keys.includes(key)).length;
    if (!n) return "";
    return `\n⚠ 還沒鎖定的 ${n} 張訂單用到它，之後會${
      Number(ratios[key]) > 0 ? "改用成本率估算" : "變成未填成本"
    }。`;
  }, []);
  const removeRecipe = useCallback(
    (p) => {
      if (!guardWrite()) return;
      const hand = Number(costNow.current.costs[p.key]) || 0;
      const rate = Number(costNow.current.ratios[p.key]) || 0;
      setConfirmBox({
        title: "移除配方",
        message:
          (hand > 0
            ? `移除後改用之前手填的單位成本 ${fmt$d(hand)}。`
            : rate > 0
            ? `這一項沒有手填成本，移除後改用成本率 ${rate}% 估算。`
            : `這一項沒有手填成本，移除後要重新填。${afterRemove(p.key)}`) +
          "\n10 秒內可在右下角通知按「復原」。",
        danger: false,
        onOk: () => removeCostKeys([p.key], "已移除配方", true),
      });
    },
    [guardWrite, afterRemove, removeCostKeys]
  );
  /* 列尾垃圾桶：手填成本和配方一起刪。以前只刪手填，掛配方的商品（官網 1,380 列全部都有）
     按了確定畫面完全不變（C-4／E-10） */
  const askDeleteCost = useCallback(
    (p) => {
      if (!guardWrite()) return;
      const { costs: cs, recipes: rs } = costNow.current;
      const lines = (rs[p.key] || []).length;
      const what = [
        lines ? `配方 ${lines} 行` : "",
        cs[p.key] !== undefined ? `手填成本 ${fmt$d(cs[p.key])}` : "",
      ].filter(Boolean);
      if (!what.length) return;
      const nm = `${stripShop(p.name)}${
        p.option && p.option !== "標準規格" ? `（${p.option}）` : ""
      }`;
      setConfirmBox({
        title: "刪除成本設定",
        message: `「${nm}」會刪掉：${what.join("、")}。${afterRemove(
          p.key
        )}\n訂單和已鎖定的月份不變。10 秒內可在右下角通知按「復原」。`,
        danger: true,
        onOk: () => {
          setRecipeEditKey((k) => (k === p.key ? null : k));
          removeCostKeys([p.key], "已刪除成本設定");
        },
      });
    },
    [guardWrite, afterRemove, removeCostKeys]
  );
  /* 套用建議配方：只寫現在還沒填的；復原只拿掉這次加、後來沒再改過的（G-1） */
  const applySuggest = useCallback(
    (items) => {
      if (!guardWrite()) return;
      const add = {};
      items.forEach((p) => {
        const s = costNow.current.suggest?.get(p.key);
        if (s) add[p.key] = s.lines.map((l) => ({ ...l }));
      });
      const keys = Object.keys(add);
      if (!keys.length) return;
      setRecipes((p) => {
        const n = { ...p };
        keys.forEach((k) => {
          if (!(n[k] || []).length) n[k] = add[k];
        });
        return n;
      });
      toast(keys.length > 1 ? `已套用 ${keys.length} 項配方` : "已套用配方", {
        type: "success",
        actionLabel: "復原",
        action: () =>
          setRecipes((p) => {
            const n = { ...p };
            keys.forEach((k) => {
              if (JSON.stringify(n[k]) === JSON.stringify(add[k])) delete n[k];
            });
            return n;
          }),
      });
    },
    [guardWrite, setRecipes, toast]
  );
  const askApplySure = () =>
    guardWrite() &&
    setConfirmBox({
      title: `套用可靠的 ${sureItems.length} 項`,
      message: (
        <>
          照現有的配方推出來的，看過沒問題再按「確定」。10 秒內可以復原。
          <div
            style={{
              maxHeight: "min(46vh, 380px)",
              overflowY: "auto",
              border: "1px solid var(--s3)",
              borderRadius: 10,
              marginTop: 10,
              whiteSpace: "normal",
            }}
          >
            {sureItems.map((p) => {
              const s = suggest.get(p.key);
              return (
                <div
                  key={p.key}
                  style={{ padding: "8px 12px", borderBottom: "1px solid var(--s3)" }}
                >
                  <div style={{ display: "flex", gap: 10, color: "var(--t1)", fontWeight: 700 }}>
                    <span style={{ flex: "1 1 auto", minWidth: 0 }}>
                      {stripShop(p.name)}
                      {p.option && p.option !== "標準規格" ? `（${p.option}）` : ""}
                    </span>
                    <span style={{ fontFamily: mono, whiteSpace: "nowrap" }}>
                      {fmt$d(s.cost)}
                    </span>
                  </div>
                  <div>{recipeText(s.lines, components)}</div>
                </div>
              );
            })}
          </div>
        </>
      ),
      danger: false,
      onOk: () => applySuggest(sureItems),
    });
  const editRecipe = useCallback(
    (key) => setRecipeEditKey((k) => (k === key ? null : key)),
    []
  );
  const sortCost = useCallback(
    (key) =>
      setCostSort((p) => ({
        key,
        dir: p.key === key && p.dir === "desc" ? "asc" : "desc",
      })),
    []
  );
  const clearCostFilters = useCallback(() => {
    setMSearch("");
    setSoldOnly(false);
    setCleanupOnly(false);
    setMissKeys(null);
  }, []);

  /* ─── 匯出本期損益報表（CSV，含 BOM 供 Excel 直開） ──────── */
  const expReport = () => {
    if (!currentData) return;
    const slD0 = slData?.summary;
    const spS0 = spData?.s;
    const pl =
      sY === "Custom"
        ? `${range.from || "起"}~${range.to || "迄"}`
        : sY === "All"
        ? "歷年"
        : effM === "All"
        ? `${sY}年`
        : `${sY}-${effM}`;
    const r0 = Math.round;
    const rows = [];
    /* 有缺成本的單時，彙總的淨利會比明細加總高：寫明幾筆，才不會以為算錯 */
    const missRow = (list) => {
      const n = list.filter((o) => o.missCost).length;
      return n ? [["缺成本訂單", `${n} 筆（彙總裡成本以 0 計，淨利偏高；明細的淨利留空）`]] : [];
    };
    /* 明細列跟畫面同步套用「虧損篩選／搜尋」；彙總列維持全期間口徑並明確標註 */
    const filterBits = [];
    if (lossOnly) filterBits.push("僅虧損單");
    if (dSearch) filterBits.push(`搜尋「${dSearch}」`);
    const detailNote = filterBits.length
      ? `${filterBits.join("、")}，共 ${filteredOrders.length} 筆（上方彙總仍為全期間）`
      : `全期間共 ${filteredOrders.length} 筆`;
    if (isSL && slD0) {
      rows.push(
        ["平台", "官網"],
        ["期間", pl],
        ["訂單數", slD0.valid],
        ["營收", r0(slD0.rev)],
        ["商品成本", r0(slD0.cost)],
        ["通路費用（金流+物流）", r0(slD0.pFee + slD0.sCost)],
        ["營業費（含廣告）", r0(slD0.opExpTotal)],
        ["稅賦", r0(slD0.taxTotal)],
        ["最終淨利", r0(slD0.net)],
        ["淨利率", (slD0.trueNetMargin * 100).toFixed(2) + "%"],
        ...missRow(slData.orderList),
        ["客單價", r0(slD0.rev / (slD0.valid || 1))],
        ["加購品營收（含於營收）", r0(slD0.addOnRev)],
        [
          "加購滲透率",
          ((slD0.valid > 0 ? slD0.addOnOrders / slD0.valid : 0) * 100).toFixed(
            2
          ) + "%",
        ],
        []
      );
      rows.push(["明細範圍", detailNote]);
      rows.push([
        "日期",
        "單號",
        "狀態",
        "營收",
        "通路費用",
        "商品成本",
        "通路後毛利",
        "營業費",
        "稅賦",
        "最終淨利",
        /* 新欄位都加在最後面，前面的欄序不動（舊的 Excel 公式不會跑掉） */
        "付款方式",
        "配送方式",
        "商品",
        "折扣額",
        "贈品成本",
        "運費淨額（物流成本−客人付運費）",
      ]);
      filteredOrders.forEach((o) => {
        const x = orderExtras("shopline", o, slEffCosts);
        rows.push([
          o.date,
          o.orderId,
          o.status,
          r0(o.revenue),
          r0(o.channelFee),
          /* 缺成本的單寫「缺」、毛利淨利留空，跟門市匯出一樣 */
          o.missCost ? "缺" : r0(o.oCost),
          o.missCost ? "" : r0(o.currentOrderContribution),
          r0(o.opx),
          r0(o.taxAmt),
          o.missCost ? "" : r0(o.net),
          o.paymentMethod,
          o.deliveryMethod,
          orderItemsText(o.items),
          r0(x.disc),
          r0(x.gift),
          r0(x.ship),
        ]);
      });
    } else if (spS0) {
      rows.push(
        ["平台", "蝦皮"],
        ["期間", pl],
        ["訂單數", spS0.validN],
        ["營收（含補貼還原）", r0(spS0.tG)],
        ["商品成本", r0(spS0.tC)],
        ["通路費用（手續費+金流+蝦幣回饋）", r0(spS0.tF)],
        ["賣場優惠券（營收已是扣券後）", r0(spS0.tV)],
        ["營業費（含廣告）", r0(spS0.tOp)],
        ["稅賦", r0(spS0.tTx)],
        ["分潤", r0(spS0.comm)],
        ["分潤後淨利", r0(spS0.afterComm)],
        ["淨利率", (spS0.netMargin * 100).toFixed(2) + "%"],
        ...missRow(spData.orderList),
        ["客單價", r0(spS0.avgAOV)],
        ["單筆平均淨利", r0(spS0.avgNetPer)],
        []
      );
      rows.push(["明細範圍", detailNote]);
      rows.push([
        "日期",
        "單號",
        "狀態",
        "營收",
        "通路費用",
        "商品成本",
        "通路後毛利",
        "營業費",
        "稅賦",
        "分潤前淨利",
        "商品",
        "折扣額（賣場券）",
        "贈品成本",
      ]);
      filteredOrders.forEach((o) => {
        const x = orderExtras("shopee", o, spEffCosts);
        rows.push([
          o.date,
          o.orderId,
          o.status,
          r0(o.localGross),
          r0(o.channelFee),
          o.missCost ? "缺" : r0(o.orderCost),
          o.missCost ? "" : r0(o.grossProfit),
          r0(o.orderOpExpense),
          r0(o.orderTax),
          o.missCost ? "" : r0(o.finalNetProfit),
          orderItemsText(o.items),
          r0(x.disc),
          r0(x.gift),
        ]);
      });
    }
    if (!rows.length) return;
    downloadCsv(rows, `${isSL ? "官網" : "蝦皮"}損益報表_${pl}.csv`);
    toast("報表已匯出", { type: "success" });
  };

  /* 被擋下時回 false，輸入框才知道要退回原本的數字 */
  const handleComm = useCallback(
    (key, value) => {
      if (!guardWrite("改分潤")) return false;
      monthlyUpd(setCommissions, key, value);
    },
    [guardWrite]
  );
  const commNeg = useCallback(
    () => toast("分潤請填 0 以上的數字，已退回原本的", { type: "warning" }),
    [toast]
  );
  const commCleared = useCallback(
    (key, old) =>
      toast(`已清除 ${String(key).replace("-", "/")} 的分潤`, {
        /* 這 10 秒內又填了新數字就不蓋掉 */
        action: () => setCommissions((p) => (key in p ? p : { ...p, [key]: old })),
      }),
    [toast]
  );
  const commitCost = useCallback(
    (key, n) => {
      if (!guardWrite("填成本")) return false;
      if (n < 0) return false;
      /* 門市要寫 posCosts——原本只分 isSL/否，門市手填會寫進蝦皮成本表（打完就不見） */
      const setter = isPOS ? setPosCosts : isSL ? setSlCosts : setSpCosts;
      setter((pr) => ({ ...pr, [key]: n }));
    },
    [isSL, isPOS, guardWrite]
  );
  /* 門市發票判定手動覆寫（逐單；reset＝恢復自動判定）。稅是即時算的，不受快照凍結 */
  const togglePosInvoice = useCallback((orderId, mode) => {
    if (!guardWrite()) return;
    setPosOrders((p) => {
      const o = p[orderId];
      if (!o) return p;
      if (mode === "reset") {
        const inv = posInvoiceOf({
          invoiceNo: o.invoiceNo,
          taxId: o.taxId,
          remark: o.remark,
          channel: o.channel,
        });
        const n = { ...o, hasInvoice: inv.has, invoiceSrc: inv.src };
        delete n.invoiceOverride;
        return { ...p, [orderId]: n };
      }
      const v = !o.hasInvoice;
      return {
        ...p,
        [orderId]: { ...o, hasInvoice: v, invoiceOverride: v, invoiceSrc: "手動設定" },
      };
    });
  }, [guardWrite]);

  const commitFp = useCallback(
    (field, v) => {
      if (!guardWrite("改參數")) return false;
      /* 費率／目標一律要是 0 以上的數字：空值或負數寫進去，未鎖月份的淨利會整批失真（F07） */
      const t = String(v ?? "").trim();
      if (t === "" || !Number.isFinite(Number(t)) || Number(t) < 0) {
        toast("請輸入 0 以上的數字", { type: "warning" });
        return false;
      }
      v = t;
      /* 門市沿用官網那組參數（營業費／稅率是全公司共用口徑） */
      const setter = isSL || isPOS ? setSlFp : setSpFp;
      setter((p) => ({ ...p, [field]: v }));
      /* 內部營業費／預估稅率全通路一致（老闆 2026-08-31 明示）：唯一來源是 slFp，
         只有官網頁能改；這裡把值鏡射進 spFp，讓備份檔／舊版讀到的仍是同一組數字。
         已鎖定期間不受影響（吃快照）。 */
      if ((field === "opExpense" || field === "tax") && (isSL || isPOS)) {
        setSpFp((p) => (p[field] === v ? p : { ...p, [field]: v }));
      }
    },
    [isSL, isPOS, guardWrite, toast]
  );

  /* ── 未填成本跳轉 helper ── */
  const showMissOnly = () => {
    /* 清掉搜尋與另外兩個勾選，不然會濾成 0 項 */
    setMSearch("");
    setSoldOnly(false);
    setCleanupOnly(false);
    missView.current = costView;
    setMissKeys(missCost.n > 0 && !isLocked ? new Set(missCost.keys) : null);
  };
  const jumpToFirstMissCost = () => {
    /* 直接打開「只看未填」再捲過去，缺哪幾項一次看完；以前只捲到第一項，下一項要回最上面再點一次 */
    openFold("cost");
    showMissOnly();
    setCompPanelOpen(false);
    scrollToSec("sec-cost");
  };

  /* 跳轉：goTo("shopee","loss")＝切到蝦皮、只看虧損、虧最多的在前、捲到訂單表 */
  const goTo = useCallback((id, to = "top", opt = {}) => {
    if (id) setPlatform(id);
    setJump({ to, opt });
  }, []);
  const showLoss = useCallback((q = "") => {
    setSearch(q);
    setLossOnly(true);
    setOrderSort({ key: "net", dir: "asc" });
    scrollToSec("sec-orders");
  }, []);
  const pickMonth = useCallback((ym) => {
    setSY(String(ym).slice(0, 4));
    setSM(String(ym).slice(5));
    window.scrollTo(0, 0);
  }, []);
  /* 換平台：清掉上一頁的搜尋與篩選、回到頁首；有指定落點（jump）就照落點走 */
  const prevPlatform = useRef(platform);
  useEffect(() => {
    if (prevPlatform.current !== platform) {
      prevPlatform.current = platform;
      setSearch("");
      setMSearch("");
      setLossOnly(false);
      setSoldOnly(false);
      setCleanupOnly(false);
      setMissKeys(null);
      setOrderSort({ key: "date", dir: "desc" });
      setPosFocus(null);
      if (!jump) window.scrollTo(0, 0);
    }
    if (!jump) return;
    const { to, opt } = jump;
    setJump(null);
    if (to === "miss") jumpToFirstMissCost();
    else if (platform === "pos" && (to === "loss" || to === "channels"))
      setPosFocus({ view: to, q: opt.q || "" });
    else if (to === "loss") showLoss(opt.q || "");
    else window.scrollTo(0, 0);
    // eslint-disable-next-line
  }, [platform, jump]);

  /* 只看虧損：勾起來先看虧最多的，取消就回到日期新到舊（跟門市那張表同一套） */
  const setLoss = (on) => {
    setLossOnly(on);
    setOrderSort(on ? { key: "net", dir: "asc" } : { key: "date", dir: "desc" });
  };
  /* 官網、蝦皮 Hero 的「虧損 N 筆」 */
  const showLossOrders = () => {
    openFold("ord");
    showLoss();
  };
  /* 從總覽跳過來看虧損單時，手機上收起來的訂單明細要先打開 */
  useEffect(() => {
    if (lossOnly) openFold("ord");
  }, [lossOnly]);
  /* 訂單表的捲動框：換頁、換排序、搜尋後回到第一筆；點開的明細捲進看得到的地方 */
  const ordBox = useRef(null);
  useEffect(() => {
    if (ordBox.current) ordBox.current.scrollTop = 0;
  }, [page, pageSize, dSearch, lossOnly, orderSort, sY, sM, platform]);
  useEffect(() => {
    if (expandedId) revealOpenRow(ordBox.current);
  }, [expandedId]);
  /* 自訂區間上次自動帶入的那一組；使用者改過日期就不是同一組了 */
  const autoRange = useRef(null);

  /* 畫面上「載入中」的地方：離線、連不上時改講原因，不要一直叫人等 */
  const noCloudMsg = !online
    ? "目前離線，連上網路後才載得到資料"
    : sync === "error"
    ? "連不上雲端，請重新整理；還是不行請過一陣子再開"
    : "";
  const slD = slData?.summary;
  const spS = spData?.s;
  const noCostOrders = isPOS
    ? 0
    : (currentData?.orderList || []).filter((o) => o.missCost).length;
  /* 選了某個月、這個平台那個月沒有資料時會改看全年（effM）：要寫出來，
     不然看起來像那個月賣了一整年的金額。樣式跟「本期沒有門市訂單」那條一樣 */
  const noMonthNote =
    sY !== "All" && sY !== "Custom" && sM !== "All" && effM === "All" ? (
      <div
        className="f0"
        style={{
          background: "var(--wn-dim)",
          border: "1px solid var(--wn-bdr)",
          borderRadius: 12,
          padding: "10px 14px",
          fontSize: 12,
          color: "var(--t2)",
          lineHeight: 1.6,
        }}
      >
        <b style={{ color: "var(--wn)" }}>
          {sY}/{sM} {isPOS ? "門市" : isSL ? "官網" : "蝦皮"}沒有資料
        </b>
        ，改顯示 {sY} 全年
      </div>
    ) : null;

  const accentColor = isPOS
    ? "var(--pos-accent)"
    : isSL
    ? "var(--accent)"
    : "var(--sp-accent)";
  const accentDim = isPOS
    ? "var(--pos-accent-dim)"
    : isSL
    ? "var(--accent-dim)"
    : "var(--sp-accent-dim)";
  const accentBdr = isPOS
    ? "var(--pos-accent-bdr)"
    : isSL
    ? "var(--accent-bdr)"
    : "var(--sp-accent-bdr)";

  /* ─── 泛稱品項成本率卡（門市專用）─────────────────────────────
     8/18 商品目錄上線前員工只點得到「茶葉」這種泛稱，回推不出單位成本，
     改用「成本率」估：成本＝該列營收×率。建議值＝本期成本齊全訂單的實測平均。 */
  const posRatioSuggest = useMemo(() => {
    if (!isPOS || !posData) return null;
    /* 只用「成本全部來自配方／手填」的訂單當基準——把估算單算進來會自我循環：
       套了率的單變成 covered，下次算出來的「實測平均」就含自己的估算值。
       同理只取現場零售（經銷成本率天生高很多，混進來會拉高估算）。 */
    const agg = { retail: { rev: 0, cost: 0, n: 0 }, all: { rev: 0, cost: 0, n: 0 } };
    (posData.orderList || []).forEach((o) => {
      if (o.missCost || o.hasEst || !(o.revenue > 0)) return;
      const add = (a) => {
        a.rev += o.revenue;
        a.cost += o.oCost;
        a.n++;
      };
      add(agg.all);
      if (o.channel === "retail") add(agg.retail);
    });
    const pick =
      agg.retail.n >= 5 ? { ...agg.retail, scope: "現場零售" } : { ...agg.all, scope: "全部通路" };
    if (!(pick.rev > 0)) return null;
    const rate = (pick.cost / pick.rev) * 100;
    if (!(rate > 0 && rate < 100)) return null;
    /* 對照組：經銷單的實測成本率（頁尾說明用，不寫死數字） */
    const d = { rev: 0, cost: 0, n: 0 };
    (posData.orderList || []).forEach((o) => {
      if (o.missCost || o.hasEst || o.channel !== "dealer" || !(o.revenue > 0)) return;
      d.rev += o.revenue;
      d.cost += o.oCost;
      d.n++;
    });
    return {
      rate: Math.round(rate * 10) / 10,
      scope: pick.scope,
      n: pick.n,
      dealer: d.rev > 0 ? Math.round((d.cost / d.rev) * 1000) / 10 : null,
      dealerN: d.n,
    };
  }, [isPOS, posData]);
  const posRatioRows = useMemo(() => {
    if (!isPOS) return [];
    /* 從未篩選的 matrixAll 取：以前取自成本表篩選後的清單，在下方成本表搜尋字或勾篩選，
       整張成本率卡就消失、「空白處填入」也只填得到看得見的列（F40） */
    return matrixAll
      .filter((p) => (p.soldQty || 0) > 0 && !p.excludedOnly)
      .filter(
        (p) =>
          Number(posRatios[p.key]) > 0 ||
          (!(posRecipes[p.key] || []).length && !(Number(posCosts[p.key]) > 0))
      )
      .sort((a, b) => (b.totalRevenue || 0) - (a.totalRevenue || 0));
  }, [isPOS, matrixAll, posRatios, posRecipes, posCosts]);
  const commitRatio = useCallback(
    (key, v) => {
      if (!guardWrite("設定成本率")) return false;
      if (v < 0) return false;
      setPosRatios((p) => {
        const n = { ...p };
        if (!(v > 0)) delete n[key];
        else n[key] = v;
        return n;
      });
    },
    [guardWrite]
  );
  const posRatioCard =
    isPOS && posRatioRows.length > 0 ? (
      <div
        className="f4"
        style={{
          background: "var(--s1)",
          border: "1px solid var(--s3)",
          borderRadius: 16,
          padding: 24,
        }}
      >
        <Fold id="ratio" title="泛稱品項成本率" sub={`${posRatioRows.length} 項`}>
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            marginBottom: 12,
          }}
        >
          <div>
            <div className="mf-dup" style={{ fontSize: 14, fontWeight: 700, color: "var(--t1)" }}>
              泛稱品項・成本率估算
            </div>
            <div
              style={{
                fontSize: 11,
                color: "var(--t3)",
                marginTop: 4,
                lineHeight: 1.7,
              }}
            >
              無規格品項以成本率估算，填了率即不算未填
            </div>
          </div>
          {posRatioSuggest && (
            <Btn
              v="primary"
              onClick={() => {
                if (!guardWrite()) return;
                /* 只填「還沒有率」的列——不覆蓋老闆手調過的數字。
                   要填哪些鍵先在外面算好：toast 不能放在 updater 裡（StrictMode 會跑兩次） */
                const blanks = posRatioRows
                  .filter((r) => !(Number(posRatios[r.key]) > 0))
                  .map((r) => r.key);
                if (!blanks.length) {
                  toast("每一項都已經有率了，未變更", { type: "info" });
                  return;
                }
                setPosRatios((p) => {
                  const n = { ...p };
                  blanks.forEach((k) => {
                    if (!(Number(n[k]) > 0)) n[k] = posRatioSuggest.rate;
                  });
                  return n;
                });
                toast(`已填入 ${blanks.length} 項（已手調的不動）`, { type: "success" });
              }}
              title={`基準＝本期「成本全部來自配方／手填」的${posRatioSuggest.scope}訂單 ${posRatioSuggest.n} 筆，不含任何估算值`}
            >
              空白處填入實測平均 {posRatioSuggest.rate}%
            </Btn>
          )}
        </div>
        <div style={{ overflowX: "auto" }}>
          {/* tb-ratio：手機收掉「估算成本」欄、內距縮小（以前手機要右滑 89px 才看得到估算毛利率） */}
          <table className="tb-ratio" style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={{ ...th, textAlign: "left" }}>商品（本期無成本來源）</th>
                {/* 靠左：下面的格子都靠左，表頭以前置中、對不齊 */}
                <th style={{ ...th, textAlign: "left" }}>本期營收</th>
                <th style={{ ...th, textAlign: "left" }}>成本率 %</th>
                <th style={{ ...th, textAlign: "left" }}>估算成本</th>
                <th style={{ ...th, textAlign: "left" }}>估算毛利率</th>
              </tr>
            </thead>
            <tbody>
              {posRatioRows.map((p) => {
                const rate = Number(posRatios[p.key]) || 0;
                const rev = p.totalRevenue || 0;
                return (
                  <tr key={p.key} style={{ borderTop: "1px solid var(--s3)" }}>
                    <td style={{ ...td2, textAlign: "left" }}>
                      <div style={{ fontWeight: 600, color: "var(--t1)" }}>
                        {p.name}
                      </div>
                      <div style={{ fontSize: 10, color: "var(--t3)" }}>
                        {p.option || "標準規格"}　{p.soldQty || 0} 件
                      </div>
                    </td>
                    <td style={{ ...td2, fontFamily: mono }}>{fmt$(rev)}</td>
                    <td style={td2}>
                      <CostInput
                        costKey={p.key}
                        label={`${p.name} 成本率（%）`}
                        value={posRatios[p.key]}
                        miss={!(rate > 0)}
                        onCommit={commitRatio}
                      />
                    </td>
                    {/* 估算成本／毛利率直接取引擎算出來的值（p.totalCost 已含折扣攤分口徑），
                        不在卡片裡另算一次，避免同一頁出現兩個不一樣的毛利率 */}
                    <td style={{ ...td2, fontFamily: mono }}>
                      {rate > 0 ? fmt$(p.totalCost || 0) : "—"}
                    </td>
                    <td
                      style={{
                        ...td2,
                        fontFamily: mono,
                        fontWeight: 700,
                        color:
                          rate > 0 && rev > 0
                            ? posGmColor((rev - (p.totalCost || 0)) / rev)
                            : "var(--t4)",
                      }}
                    >
                      {rate > 0 && rev > 0
                        ? fmtP((rev - (p.totalCost || 0)) / rev)
                        : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div
          style={{
            fontSize: 10,
            color: "var(--t3)",
            marginTop: 10,
            lineHeight: 1.7,
          }}
        >
          {/* 建議值基準跟按鈕 title 一字不差，拿掉；四句縮成兩句（2026-11-03 稽核） */}
          率只在沒有配方、也沒有手填成本時生效（估算成本會跟著快照凍結）；有正規品名＋規格的品項請掛配方，率只給泛稱鍵用。
          {posRatioSuggest && posRatioSuggest.dealer !== null &&
            `　對照：經銷單實測成本率 ${posRatioSuggest.dealer}%（${posRatioSuggest.dealerN} 筆），泛稱鍵混了經銷單會估得偏樂觀。`}
        </div>
        </Fold>
      </div>
    ) : null;

  const compPanelOpen = compOpenSet ?? (cReady && !Object.keys(components).length);
  /* 手機收合那一列：先講本期賣的成本齊不齊 */
  const costSub =
    missCost.total === 0
      ? `${matrixList.length} 項`
      : missCost.n === 0
      ? `✓ 本期 ${missCost.total} 項成本都齊`
      : isLocked
      ? `${matrixList.length} 項`
      : `缺 ${missCost.n} 項`;
  /* ─── 商品成本資料庫卡（官網／蝦皮／門市三處共用：手填成本＋配方編輯器＋原料庫＋備份還原） ── */
  const costMatrixCard = (
                <div
                  id="sec-cost"
                  className="f4"
                  style={{
                    background: "var(--s1)",
                    border: "1px solid var(--s3)",
                    borderRadius: 16,
                    padding: 24,
                  }}
                >
                  <Fold id="cost" title="商品成本資料庫" sub={costSub}>
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      justifyContent: "space-between",
                      gap: 12,
                      alignItems: "center",
                      marginBottom: 14,
                    }}
                  >
                    <div
                      className="mf-dup"
                      style={{ display: "flex", alignItems: "center", gap: 8 }}
                    >
                      <Package size={16} color="var(--t3)" />
                      <span style={{ fontSize: 14, fontWeight: 700 }}>
                        商品成本資料庫
                      </span>
                      <span style={{ fontSize: 11, color: "var(--t3)" }}>
                        顯示 {matrixList.length} 項
                      </span>
                      {missCost.total > 0 && missCost.n === 0 && (
                        <span style={{ fontSize: 11, fontWeight: 600, color: "var(--up)" }}>
                          ✓ 本期賣的 {missCost.total} 項都有成本
                        </span>
                      )}
                    </div>
                    <div
                      style={{ display: "flex", gap: 6, alignItems: "center" }}
                    >
                      <Btn onClick={expC}>
                        <Download size={12} /> 備份
                      </Btn>
                      <Btn onClick={() => cRef.current?.click()}>
                        <UploadCloud size={12} /> 還原
                      </Btn>
                      <input
                        ref={cRef}
                        type="file"
                        accept=".json"
                        onChange={impC}
                        style={{ display: "none" }}
                      />
                    </div>
                  </div>
                  {/* ── 成本組件（原料庫）：兩平台共用單價 ── */}
                  <div
                    className="cp-box"
                    style={{
                      border: "1px solid var(--s3)",
                      borderRadius: 12,
                      padding: "12px 14px",
                      background: "var(--s2)",
                      marginBottom: 14,
                    }}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={compPanelOpen}
                      onClick={() => setCompPanelOpen(!compPanelOpen)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setCompPanelOpen(!compPanelOpen);
                        }
                      }}
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        color: "var(--t2)",
                        display: "flex",
                        /* 手機寬度放不下一行時整段換行，不要把「132 顆・9 分類」「點擊展開管理」
                           各自擠成兩行（2026-11-12 掃描） */
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: "2px 6px",
                        minHeight: 24,
                        cursor: "pointer",
                        userSelect: "none",
                      }}
                    >
                      {compPanelOpen ? (
                        <ChevronUp size={13} color="var(--t3)" />
                      ) : (
                        <ChevronDown size={13} color="var(--t3)" />
                      )}
                      <Layers size={13} color="var(--accent-text)" />
                      <span
                        style={{ whiteSpace: "nowrap" }}
                        title="改一顆單價＝所有掛配方的商品自動重算（已鎖定月份不受影響）。商品掛配方：點商品列尾的配方圖示。"
                      >
                        原料庫（三平台共用）
                      </span>
                      <span
                        style={{
                          fontFamily: mono,
                          color: "var(--t3)",
                          fontWeight: 600,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {Object.keys(components).length} 項・
                        {compGroups.length} 分類
                      </span>
                      {!compPanelOpen && (
                        <span
                          style={{
                            fontSize: 10,
                            color: "var(--t3)",
                            fontWeight: 500,
                            marginLeft: "auto",
                            whiteSpace: "nowrap",
                          }}
                        >
                          點擊展開管理
                        </span>
                      )}
                    </div>
                    {compPanelOpen && (
                      <>
                        <SearchBox
                          value={compSearch}
                          onChange={setCompSearch}
                          placeholder="搜尋原料名稱或分類"
                          label="搜尋成本組件"
                          wrapStyle={{ maxWidth: 360, marginBottom: 8, marginTop: 8 }}
                          inputStyle={{ fontSize: 12 }}
                        />
                    <datalist id="comp-cats">
                      {compCats.map((c) => (
                        <option key={c} value={c} />
                      ))}
                    </datalist>
                    <div className="cp-cats">
                    {compGroups
                      .map(([cat, list]) => [
                        cat,
                        list.filter(([, c]) => matchWords(dCompSearch, c.name, c.cat)),
                      ])
                      .filter(([, shown]) => shown.length > 0)
                      .map(([cat, list]) => {
                        const catOpen =
                          !!compCatOpen[cat] || !!dCompSearch.trim();
                        return (
                      <div
                        key={cat}
                        className={catOpen ? "on" : ""}
                        style={{
                          border: "1px solid var(--s3)",
                          borderRadius: 10,
                          marginBottom: 6,
                          background: "var(--s1)",
                          overflow: "hidden",
                        }}
                      >
                        <div
                          role="button"
                          tabIndex={0}
                          aria-expanded={catOpen}
                          onClick={() =>
                            setCompCatOpen((p) => ({ ...p, [cat]: !p[cat] }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setCompCatOpen((p) => ({
                                ...p,
                                [cat]: !p[cat],
                              }));
                            }
                          }}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "8px 10px",
                            cursor: "pointer",
                            fontSize: 11,
                            fontWeight: 800,
                            userSelect: "none",
                          }}
                        >
                          {catOpen ? (
                            <ChevronUp size={12} color="var(--t3)" />
                          ) : (
                            <ChevronDown size={12} color="var(--t3)" />
                          )}
                          <span style={{ color: "var(--accent-text)" }}>
                            {cat}
                          </span>
                          <span
                            style={{
                              color: "var(--t3)",
                              fontWeight: 600,
                              fontFamily: mono,
                            }}
                          >
                            {list.length}
                          </span>
                        </div>
                        {catOpen && (
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: 8,
                            alignItems: "center",
                            padding: "0 10px 10px",
                          }}
                        >
                          {list.map(([id, c]) => (
                            <div
                              key={id}
                              className="cp-item"
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 4,
                                background: "var(--s1)",
                                border: "1px solid var(--s3)",
                                borderRadius: 8,
                                padding: "4px 6px",
                              }}
                            >
                              <input
                                key={id + "_" + c.name}
                                defaultValue={c.name}
                                aria-label="組件名稱"
                                onBlur={(e) => {
                                  /* 名稱清空＝不改：把輸入框還原成原名，免得畫面一直空白（F42） */
                                  if (!safeText(e.target.value)) {
                                    e.target.value = c.name;
                                    return;
                                  }
                                  /* 被拒（雲端未就緒等）＝框內還原原名，不留沒存進去的字（2026-11-03 稽核） */
                                  if (commitCompField(id, "name", e.target.value) === false)
                                    e.target.value = c.name;
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter")
                                    e.currentTarget.blur();
                                }}
                                style={{
                                  ...inp,
                                  width: 110,
                                  textAlign: "left",
                                  fontSize: 11,
                                  padding: "4px 6px",
                                  fontFamily:
                                    "'Inter','Noto Sans TC',sans-serif",
                                }}
                              />
                              <FpInput
                                field={id}
                                label={`${c.name} 單價`}
                                value={c.price}
                                onCommit={(cid, v) =>
                                  commitCompField(cid, "price", v)
                                }
                              />
                              <input
                                key={id + "_c_" + (c.cat || "")}
                                defaultValue={c.cat || ""}
                                list="comp-cats"
                                placeholder="分類"
                                aria-label={`${c.name} 分類`}
                                onBlur={(e) => {
                                  if (commitCompField(id, "cat", e.target.value) === false)
                                    e.target.value = c.cat || "";
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter")
                                    e.currentTarget.blur();
                                }}
                                style={{
                                  ...inp,
                                  width: 76,
                                  textAlign: "left",
                                  fontSize: 10,
                                  padding: "4px 6px",
                                  fontFamily:
                                    "'Inter','Noto Sans TC',sans-serif",
                                }}
                              />
                              {(compUsage[id] || 0) > 0 && (
                                <span
                                  style={{
                                    fontSize: 10,
                                    fontFamily: mono,
                                    color: "var(--t3)",
                                    fontWeight: 700,
                                  }}
                                  title="被幾個配方使用"
                                >
                                  ×{compUsage[id]}
                                </span>
                              )}
                              <Btn
                                v="ghost"
                                aria-label={`刪除組件 ${c.name}`}
                                onClick={() => deleteComponent(id)}
                                style={iconBtn}
                              >
                                <Trash2 size={12} color="var(--t3)" />
                              </Btn>
                            </div>
                          ))}
                        </div>
                        )}
                      </div>
                        );
                      })}
                    </div>
                    {/* 搜不到時以前九個分類全部消失、沒有任何字，像壞掉（E-6） */}
                    {dCompSearch.trim() &&
                      !Object.values(components).some((c) =>
                        matchWords(dCompSearch, c.name, c.cat)
                      ) && (
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            alignItems: "center",
                            gap: 10,
                            padding: "4px 0 12px",
                            fontSize: 12,
                            color: "var(--t3)",
                          }}
                        >
                          沒有符合「{dCompSearch.trim()}」的原料
                          <Btn onClick={() => setCompSearch("")}>清除搜尋</Btn>
                        </div>
                      )}
                    <div
                      className="cp-new"
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 4,
                        marginTop: compGroups.length ? 4 : 0,
                      }}
                    >
                      <input
                        value={newComp.name}
                        placeholder="新原料名稱（例：高山茶 150g）"
                        aria-label="新組件名稱"
                        onChange={(e) =>
                          setNewComp((p) => ({ ...p, name: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") addComponent();
                        }}
                        style={{
                          ...inp,
                          width: 170,
                          textAlign: "left",
                          fontSize: 11,
                          padding: "4px 6px",
                          fontFamily: "'Inter','Noto Sans TC',sans-serif",
                        }}
                      />
                      <input
                        type="number"
                        step="0.01"
                        value={newComp.price}
                        placeholder="單價"
                        aria-label="新組件單價"
                        onWheel={(e) => e.currentTarget.blur()}
                        onChange={(e) =>
                          setNewComp((p) => ({
                            ...p,
                            price: e.target.value,
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") addComponent();
                        }}
                        style={{ ...inp, width: 72, fontSize: 11 }}
                      />
                      <input
                        value={newComp.cat}
                        list="comp-cats"
                        placeholder="分類"
                        aria-label="新組件分類"
                        onChange={(e) =>
                          setNewComp((p) => ({ ...p, cat: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") addComponent();
                        }}
                        style={{
                          ...inp,
                          width: 110,
                          textAlign: "left",
                          fontSize: 11,
                          padding: "4px 6px",
                          fontFamily: "'Inter','Noto Sans TC',sans-serif",
                        }}
                      />
                      <Btn v="primary" onClick={addComponent}>
                        新增
                      </Btn>
                    </div>
                      </>
                    )}
                  </div>
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 10,
                      marginBottom: 14,
                    }}
                  >
                    <SearchBox
                      value={mSearch}
                      onChange={setMSearch}
                      placeholder="搜尋品名或規格，例：大禹嶺 半斤"
                      label="搜尋商品名稱或規格"
                      wrapStyle={{ flex: "1 1 240px", maxWidth: 360 }}
                    />
                    {((missCost.n > 0 && !isLocked) || missKeys) && (
                      <label
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: 11,
                          fontWeight: 600,
                          color: "var(--wn)",
                          cursor: "pointer",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={!!missKeys}
                          onChange={(e) =>
                            e.target.checked ? showMissOnly() : setMissKeys(null)
                          }
                          style={{ accentColor: "var(--wn)" }}
                        />{" "}
                        {missCost.n > 0
                          ? `只看未填 ${missCost.n} 項${
                              missCost.share >= 0.0005
                                ? `（佔營收 ${(missCost.share * 100).toFixed(1)}%）`
                                : ""
                            }`
                          : "只看剛填好的"}
                      </label>
                    )}
                    {sureItems.length > 1 && (
                      <Btn v="primary" onClick={askApplySure}>
                        套用可靠的 {sureItems.length} 項
                      </Btn>
                    )}
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 11,
                        fontWeight: 600,
                        color: "var(--t3)",
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={cleanupOnly}
                        onChange={(e) => {
                          setCleanupOnly(e.target.checked);
                          /* 跟「只看未填」沒有交集，兩個一起勾會是空的 */
                          setMissKeys(null);
                        }}
                        style={{ accentColor: "var(--wn)" }}
                      />{" "}
                      只看可清理（180 天未售／無紀錄）
                    </label>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 11,
                        fontWeight: 600,
                        color: "var(--t3)",
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={soldOnly}
                        onChange={(e) => setSoldOnly(e.target.checked)}
                        style={{ accentColor }}
                      />{" "}
                      只顯示本期有銷售
                    </label>
                    {cleanupOnly && cleanKeys.length > 0 && (
                      <Btn v="danger" onClick={bulkCleanStale}>
                        <Trash2 size={11} /> 清除 180 天未售 {cleanKeys.length} 項
                      </Btn>
                    )}
                  </div>
                  <CostTable
                    rows={matrixList}
                    viewKey={[
                      costView, dMSearch, costSort.key, costSort.dir, cleanupOnly, soldOnly, !!missKeys,
                    ].join("|")}
                    noData={!matrixAll.length}
                    query={dMSearch.trim()}
                    onClear={clearCostFilters}
                    sort={costSort}
                    onSort={sortCost}
                    missSet={missCost.keys}
                    locked={isLocked}
                    costs={costs}
                    costsEff={costsEff}
                    recipes={recipes}
                    components={components}
                    compGroups={compGroups}
                    ratios={isPOS ? posRatios : null}
                    suggest={suggest}
                    editKey={recipeEditKey}
                    onEdit={editRecipe}
                    onCost={commitCost}
                    onLine={setRecipeLine}
                    onAddLine={addRecipeLine}
                    onRemoveRecipe={removeRecipe}
                    onDelete={askDeleteCost}
                    onApply={applySuggest}
                  />
                  </Fold>
                </div>
  );

  return (
    <div
      data-theme={theme}
      style={{
        minHeight: "100vh",
        background: "var(--bg)",
        color: "var(--t1)",
        fontFamily: "'Inter','Noto Sans TC',sans-serif",
        transition: "background .3s,color .3s",
      }}
    >
      <style>{CSS}</style>

      {/* Header */}
      <header
        className="app-header"
        style={{
          position: "sticky",
          top: 0,
          zIndex: 50,
          background: "var(--header-bg)",
          backdropFilter: "blur(24px)",
          borderBottom: "1px solid var(--s3)",
        }}
      >
        <div
          className="hd-wrap"
          style={{
            maxWidth: 1560,
            margin: "0 auto",
            padding: "10px 24px",
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <div className="hd-l" style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              className="hd-logo"
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                background: accentDim,
                border: `1px solid ${accentBdr}`,
                color: accentColor,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Layers size={18} />
            </div>
            <div>
              <h1
                style={{
                  fontSize: 15,
                  fontWeight: 800,
                  letterSpacing: "-0.01em",
                }}
              >
                {isOverview
                  ? "跨平台"
                  : isPOS
                  ? "門市"
                  : isSL
                  ? "官網"
                  : "蝦皮"}{" "}
                利潤決策中心
              </h1>
            </div>
          </div>
          <div
            className="hd-r"
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 8,
              alignItems: "center",
            }}
          >
            {/* Platform Toggle */}
            <div
              className="hd-tabs"
              style={{
                display: "flex",
                border: "1px solid var(--s3)",
                borderRadius: 10,
                overflow: "hidden",
              }}
            >
              {[
                { id: "overview", label: "總覽" },
                { id: "shopline", label: "官網" },
                { id: "shopee", label: "蝦皮" },
                { id: "pos", label: "門市" },
              ].map((p) => (
                <button
                  key={p.id}
                  /* 切換平台保留目前選擇的期間（年/月/自訂區間都不動） */
                  onClick={() => setPlatform(p.id)}
                  aria-pressed={platform === p.id}
                  style={{
                    padding: "6px 14px",
                    fontSize: 11,
                    fontWeight: 700,
                    border: "none",
                    cursor: "pointer",
                    background:
                      platform === p.id
                        ? p.id === "overview"
                          ? "var(--blue)"
                          : p.id === "pos"
                          ? "var(--pos-accent)"
                          : p.id === "shopee"
                          ? /* 蝦皮橘 #EE4D2D 配白字只有 3.66:1：分頁鈕自己用深一階的橘（淺色 4.58:1），
                               頁面其他地方的蝦皮橘不動 */
                            "var(--sp-tab)"
                          : "var(--accent)"
                        : "var(--s1)",
                    /* 深色模式的平台色是提亮過的淺色（配白字不到 2.5:1），選中的分頁改用深色字
                       （#1F1E1D＝深色頁面底，四顆都 ≥7:1） */
                    color:
                      platform === p.id
                        ? theme === "dark"
                          ? "#1F1E1D"
                          : "#fff"
                        : "var(--t2)",
                    transition: "all .15s",
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <SyncDot status={online ? sync : "idle"} last={lastSyncAt} />
            <button
              className="hd-theme"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              aria-label={
                theme === "dark" ? "切換為淺色主題" : "切換為深色主題"
              }
              style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                border: "1px solid var(--s3)",
                background: "var(--s2)",
                color: "var(--t2)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <select
              value={(() => {
                /* FY 換算成自訂區間後，選單照樣顯示選的是哪個 FY（以前只顯示「自訂區間」，2026-11-03 稽核） */
                const fy = sY === "Custom" ? fyOfRange(range) : null;
                return fy !== null &&
                  aY.some((y) => Number(y) === fy || Number(y) === fy + 1)
                  ? `FY${fy}`
                  : sY;
              })()}
              onChange={(e) => {
                const v = e.target.value;
                /* 會計年度（公司 4 月起算）：換算成自訂區間 4/1～翌年 3/31 */
                if (v.startsWith("FY")) {
                  const y = Number(v.slice(2));
                  setRange({ from: `${y}-04-01`, to: `${y + 1}-03-31` });
                  setSY("Custom");
                  setSM("All");
                  return;
                }
                /* 改選「自訂區間」先帶入正在看的期間：數字不會跳，只要改要動的那一格。
                   之前自己填過的區間照留；上次是自動帶入或用 FY 換算來的才覆蓋 */
                if (
                  v === "Custom" &&
                  sY !== "Custom" &&
                  ((!range.from && !range.to) ||
                    range === autoRange.current ||
                    fyOfRange(range) !== null)
                ) {
                  autoRange.current = rangeOfPeriod(sY, effM, aY);
                  setRange(autoRange.current);
                }
                setSY(v);
                setSM("All");
              }}
              aria-label="選擇年份"
              className="hd-sel"
              style={sel}
            >
              <option value="All">歷年數據</option>
              {aY.map((y) => (
                <option key={y} value={y}>
                  {y} 年
                </option>
              ))}
              {[...new Set(aY.flatMap((y) => [Number(y) - 1, Number(y)]))]
                .sort((a, b) => b - a)
                .map((y) => (
                  <option key={`FY${y}`} value={`FY${y}`}>
                    FY{y}（{y}/4～{y + 1}/3）
                  </option>
                ))}
              <option value="Custom">自訂區間</option>
            </select>
            {sY === "Custom" ? (
              <div className="hd-range" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <input
                  type="date"
                  value={range.from}
                  aria-label="起始日期"
                  onChange={(e) =>
                    setRange((r) => ({ ...r, from: e.target.value }))
                  }
                  style={{
                    ...sel,
                    fontFamily: mono,
                    fontSize: 11,
                    padding: "5px 8px",
                  }}
                />
                <span style={{ color: "var(--t4)", fontSize: 11 }}>～</span>
                <input
                  type="date"
                  value={range.to}
                  aria-label="結束日期"
                  onChange={(e) =>
                    setRange((r) => ({ ...r, to: e.target.value }))
                  }
                  style={{
                    ...sel,
                    fontFamily: mono,
                    fontSize: 11,
                    padding: "5px 8px",
                  }}
                />
                {/* 起訖日填反了以前沒有任何提示，畫面只會全部變 0（2026-11-12 掃描） */}
                {range.from && range.to && range.from > range.to && (
                  <span
                    role="alert"
                    style={{
                      fontSize: 10,
                      fontWeight: 700,
                      color: "var(--dn)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    起始日晚於結束日
                  </span>
                )}
              </div>
            ) : (
              <select
                value={effM}
                onChange={(e) => setSM(e.target.value)}
                aria-label="選擇月份"
                className="hd-sel"
                style={sel}
              >
                <option value="All">全月份</option>
                {/* 歷年數據一律全月份，不列單月（F06：歷年＋單月會把三平台全濾光） */}
                {(sY === "All" ? [] : aM).map((m) => (
                  <option key={m} value={m}>
                    {m} 月
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </header>

      <div
        className="page-wrap"
        style={{ maxWidth: 1560, margin: "0 auto", padding: "20px 24px 80px" }}
      >
        <div className={isOverview ? "" : "gm"}>
          {/* Sidebar（手機版靠 .side-col 移到資料下面） */}
          <aside
            className="f0 side-col"
            style={{ display: isOverview ? "none" : undefined }}
          >
            <div
              className="side-sticky"
              style={{
                background: "var(--s1)",
                border: "1px solid var(--s3)",
                borderRadius: 16,
                padding: 16,
                position: "sticky",
                top: 64,
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <Fold id="fp" title="財務參數" sub="目標、費率">
              {/* Upload（手機隱藏：報表檔在電腦上，手機不匯入） */}
              <div
                className="imp-zone"
                role="button"
                tabIndex={0}
                aria-label="匯入報表檔案（點擊或拖曳）"
                onClick={() => fRef.current._fileInput?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fRef.current._fileInput?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  processFiles(e.dataTransfer.files);
                }}
                style={{
                  border: `1.5px dashed ${
                    dragOver || posWait ? accentColor : "var(--s4)"
                  }`,
                  borderRadius: 12,
                  padding: "18px 12px",
                  textAlign: "center",
                  cursor: "pointer",
                  background: dragOver ? accentDim : "var(--s2)",
                  transition: "border-color .15s, background .15s",
                }}
              >
                <input
                  ref={(el) => {
                    if (fRef.current) fRef.current._fileInput = el;
                  }}
                  type="file"
                  accept=".csv,.xlsx,.xls"
                  multiple
                  onChange={handleFile}
                  style={{ display: "none" }}
                />
                <FileSpreadsheet size={22} color="var(--t3)" />
                <div
                  style={{
                    marginTop: 6,
                    fontWeight: 700,
                    fontSize: 12,
                    color: "var(--t2)",
                  }}
                >
                  {impBusy
                    ? "讀取中…"
                    : posWait
                    ? posWait.trans !== null && posWait.orders !== null
                      ? "門市兩份日期不同"
                      : `還差門市${POS_FILE[posWait.trans !== null ? "orders" : "trans"]}`
                    : "匯入報表"}
                </div>
                <div style={{ fontSize: 10, color: "var(--t3)", marginTop: 2 }}>
                  {posWait
                    ? ["trans", "orders"]
                        .filter((k) => posWait[k] !== null)
                        .map((k) => (
                          <div key={k}>
                            {`✓ ${POS_FILE[k]}已收到`}
                            {posWait[k] && (
                              <span style={{ display: "inline-block" }}>{`（${posWait[k]}）`}</span>
                            )}
                          </div>
                        ))
                    : "三平台報表可以一起拖進來"}
                </div>
                {isPOS && !posWait && (
                  <div style={{ fontSize: 10, color: "var(--t3)", marginTop: 2 }}>
                    要交易明細＋訂單明細
                  </div>
                )}
              </div>
              {posWait && (
                <Btn
                  className="imp-res"
                  onClick={() => holdPos([])}
                  style={{ justifyContent: "center", fontSize: 10 }}
                >
                  取消等待
                </Btn>
              )}
              <ImportResult
                res={impLast[platform]}
                filled={(k) =>
                  Number(costsEff[k]) > 0 || (isPOS && Number(posRatios[k]) > 0)
                }
                onToggle={() =>
                  setImpLast((p) => ({
                    ...p,
                    [platform]: { ...p[platform], open: !p[platform].open },
                  }))
                }
                onFix={(ym) => goFixCost(platform, ym)}
              />
              {currentData && (
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--t3)",
                    fontWeight: 600,
                    padding: "4px 2px",
                  }}
                >
                  {isPOS
                    ? posData?.summary?.valid
                    : isSL
                    ? slD?.valid
                    : spS?.validN}{" "}
                  筆 ·{" "}
                  {sY === "All" ? "歷年" : sY === "Custom" ? "自訂區間" : sY}
                  {effM !== "All" && sY !== "Custom" ? `/${effM}` : ""}
                </div>
              )}

              {/* Fee Params */}
              <div style={{ borderTop: "1px solid var(--s3)", paddingTop: 12 }}>
                <div
                  className="fp-h"
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    color: "var(--t3)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    marginBottom: 10,
                  }}
                >
                  <Settings size={12} /> 目標與費率
                  {isSL && (
                    <span
                      style={{ fontWeight: 500, color: "var(--t3)", fontSize: 10 }}
                    >
                      （營業費／稅率＝全公司共用）
                    </span>
                  )}
                </div>
                {snapParams && (
                  <div
                    style={{
                      background: "var(--wn-dim)",
                      border: "1px solid var(--wn-bdr)",
                      borderRadius: 8,
                      padding: "8px 10px",
                      marginBottom: 10,
                    }}
                  >
                    <div
                      style={{
                        fontSize: 10,
                        fontWeight: 800,
                        color: "var(--wn)",
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        marginBottom: 4,
                      }}
                    >
                      <Lock size={10} />
                      {isLocked ? "本期已鎖定" : "本期部分訂單帶快照"}
                      {snapParams.mixed ? "（各月參數不同）" : ""}
                    </div>
                    {snapParams.list.map((sp, i) => (
                      <div
                        key={i}
                        className="snap-li"
                        style={{
                          fontSize: 10,
                          color: "var(--t2)",
                          fontFamily: mono,
                          lineHeight: 1.8,
                        }}
                      >
                        營業費 {pct(sp.opExpense)}
                        <span className="snap-nb">
                          ・稅 {pct(sp.tax)}
                          {snapParams.mixed ? `（${sp.count} 筆）` : ""}
                        </span>
                      </div>
                    ))}
                    {snapParams.nullCostCount > 0 && (
                      <div
                        style={{
                          fontSize: 10,
                          color: "var(--dn)",
                          fontWeight: 700,
                          marginTop: 4,
                          lineHeight: 1.6,
                        }}
                      >
                        ⚠ {snapParams.nullCostCount}{" "}
                        個品項鎖定時成本未填、不受快照保護，仍會跟著成本表變動——補填成本後按
                        <Btn
                          onClick={() => toggleSnap("fill")}
                          style={{ fontSize: 10, padding: "1px 8px", marginLeft: 4 }}
                        >
                          補鎖未填項
                        </Btn>
                      </div>
                    )}
                    <div
                      style={{
                        fontSize: 10,
                        color: "var(--t3)",
                        marginTop: 4,
                        lineHeight: 1.6,
                      }}
                    >
                      {isLocked
                        ? "本期照這組 % 算。下面的營業費、稅率只用在還沒鎖定的月份。"
                        : "帶快照的訂單照鎖定時的 % 算。"}
                    </div>
                    {isLocked && (
                      <Btn onClick={() => toggleSnap()} style={{ marginTop: 8, width: "100%", justifyContent: "center" }}>
                        <Lock size={11} /> 解除快照
                      </Btn>
                    )}
                  </div>
                )}
                {/* 內部營業費／預估稅率＝全公司單一口徑，只在官網頁開放編輯，
                    其他兩頁顯示唯讀（老闆 2026-09-01：不用三個平台各出現一次） */}
                {(isSL
                  ? [
                      { l: "淨利目標", n: "targetNet" },
                      { l: "內部營業費", n: "opExpense" },
                      { l: "預估稅率", n: "tax" },
                    ]
                  : isPOS
                  ? /* 門市無平台抽成、無系統費；淨利目標＝六通路統一一個數字（2026-08-25 拍板 12） */
                    [{ l: "淨利目標", n: "posTargetNet" }]
                  : [{ l: "淨利目標", n: "targetNet" }]
                ).map((item) => (
                  <div
                    /* 官網跟蝦皮的欄位同名：不帶平台會沿用同一個輸入框，正在打的數字會存到另一個平台 */
                    key={`${platform}-${item.n}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "5px 0",
                      borderBottom: "1px solid var(--s3)",
                    }}
                  >
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: "var(--t2)",
                      }}
                    >
                      {item.l}
                      {isLocked && isSL && item.n !== "targetNet" && (
                        <span style={{ display: "block", fontSize: 10, fontWeight: 500, color: "var(--t3)" }}>
                          未鎖月份用
                        </span>
                      )}
                    </span>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        opacity: isLocked && isSL && item.n !== "targetNet" ? 0.6 : 1,
                      }}
                    >
                      <FpInput
                        field={item.n}
                        label={`${item.l}（%）`}
                        value={isSL || isPOS ? slFp[item.n] : spFp[item.n]}
                        onCommit={commitFp}
                      />
                      <span style={{ fontSize: 11, color: "var(--t3)" }}>
                        %
                      </span>
                    </div>
                  </div>
                ))}
                {!isSL && (
                  <div
                    style={{
                      fontSize: 11,
                      color: "var(--t3)",
                      lineHeight: 1.8,
                      padding: "7px 0 0",
                    }}
                  >
                    內部營業費{" "}
                    <b style={{ fontFamily: mono, color: "var(--t1)" }}>
                      {slFp.opExpense}%
                    </b>
                    ・預估稅率{" "}
                    <b style={{ fontFamily: mono, color: "var(--t1)" }}>
                      {slFp.tax}%
                    </b>
                    <div style={{ fontSize: 10, color: "var(--t3)" }}>
                      全公司共用，官網頁調整
                    </div>
                  </div>
                )}
              </div>

              {/* Commission Panel (Shopee only) */}
              {!isSL && !isPOS && currentData && (
                <MonthlyExpensePanel
                  title="分潤費用"
                  icon={<Users size={12} color="var(--purple)" />}
                  color="var(--purple)"
                  values={commissions}
                  onUpdate={handleComm}
                  onBad={commNeg}
                  onCleared={commCleared}
                  selYear={sY}
                  selMonth={effM}
                  range={range}
                  hint="此期間分潤費用將從最終淨利扣除"
                />
              )}

              {/* Reset（手機隱藏：清除訂單是破壞性操作，不在手機上做） */}
              <div className="reset-row" style={{ display: "flex", gap: 6 }}>
                {/* 清除訂單是破壞性操作，不用綠色主要鈕的樣式（以前跟「還原」「新增」同一款綠鈕） */}
                <Btn
                  onClick={() => {
                    if (!guardWrite()) return;
                    /* 跟鎖定鈕同一道檢查：只清單一月份。跨月會把已鎖月份的當時成本一起清掉，重匯也救不回 */
                    if (sY === "All" || sY === "Custom" || effM === "All") {
                      toast("請先切換到單一月份再重置", { type: "warning" });
                      return;
                    }
                    const src = isPOS ? posOrders : isSL ? slOrders : spOrders;
                    const toDelete = Object.keys(src).filter((k) =>
                      inPeriod(String(src[k].date || ""))
                    );
                    if (!toDelete.length) {
                      toast("本期無訂單可清除", { type: "warning" });
                      return;
                    }
                    /* 用 effM（實際生效的月份）而非 sM，否則會出現
                       「說要清 7 月、實際清全年」的誤導 */
                    const periodLabel = `${sY}/${effM}`;
                    /* 數真的鎖過的張數：以前看「整期都鎖了」才提醒，混一張沒鎖的就不提醒了 */
                    const lockedN = toDelete.filter((k) => src[k].snapshotFeeParams).length;
                    setConfirmBox({
                      title: "重置本期訂單",
                      message: `將清除「${periodLabel}」的${
                        isPOS ? "門市" : isSL ? "官網" : "蝦皮"
                      }訂單共 ${
                        toDelete.length
                      } 筆。\n清除後 10 秒內可在右下角通知按「復原」，或重新匯入該期報表。${
                        lockedN
                          ? `\n其中 ${lockedN} 筆已鎖定，當時的成本與營業費率會一起消失；超過 10 秒就算重匯報表也救不回來。`
                          : ""
                      }`,
                      danger: true,
                      onOk: () => {
                        const removed = {};
                        const setter = isPOS
                          ? setPosOrders
                          : isSL
                          ? setSlOrders
                          : setSpOrders;
                        /* functional update：以最新訂單集為基底刪除，避免過期閉包 */
                        setter((cur) => {
                          const updated = { ...cur };
                          toDelete.forEach((k) => {
                            if (updated[k] !== undefined) {
                              removed[k] = updated[k];
                              delete updated[k];
                            }
                          });
                          return updated;
                        });
                        setExpandedId(null);
                        toast(`已清除 ${toDelete.length} 筆訂單`, {
                          type: "info",
                          action: () => {
                            /* 只補回目前不存在的訂單：這 10 秒內重新匯入的新版本
                               不能被舊版本蓋回去（確認文案本來就叫人可以重匯）。
                               略過數用 Set 收、等 updater 跑完（下一個 tick）再提示 */
                            const skipped = new Set();
                            setter((p) => {
                              const n = { ...p };
                              Object.entries(removed).forEach(([k, v]) => {
                                if (n[k] === undefined) n[k] = v;
                                else skipped.add(k);
                              });
                              return n;
                            });
                            setTimeout(() => {
                              if (skipped.size > 0)
                                toast(
                                  `已復原，但略過 ${skipped.size} 筆（清除後已重新匯入，保留新版本）`,
                                  { type: "warning", duration: 8000 }
                                );
                            }, 0);
                          },
                          actionLabel: "復原",
                        });
                      },
                    });
                  }}
                  style={{
                    flex: 1,
                    justifyContent: "center",
                    fontSize: 10,
                    background: "transparent",
                    border: "1px solid transparent",
                  }}
                >
                  <Trash2 size={11} /> 清除本期訂單
                </Btn>
              </div>
              </Fold>
            </div>
          </aside>

          {/* Main */}
          <main
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 16,
              /* grid 子元素預設 min-width:auto，寬表格會撐開整頁：
                 歸零後讓內層 overflow 容器接手橫向捲動 */
              minWidth: 0,
            }}
          >
            {/* 雲端首載還沒到齊時畫的是本機暫存（只存最近幾個月），標出來免得把半套數字當正式結果（2026-11-03 稽核） */}
            {!cReady &&
              Object.keys(slOrders).length +
                Object.keys(spOrders).length +
                Object.keys(posOrders).length >
                0 && (
                <div
                  style={{
                    background: "var(--wn-dim)",
                    border: "1px solid var(--wn-bdr)",
                    borderRadius: 12,
                    padding: "10px 16px",
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--wn)",
                  }}
                >
                  {!online
                    ? "目前離線：顯示的是這台裝置的暫存（只有最近幾個月），數字可能不是最新"
                    : sync === "error"
                    ? "連不上雲端：顯示的是這台裝置的暫存（只有最近幾個月）。請重新整理；還是不行請過一陣子再開"
                    : "雲端同步中：先顯示這台裝置的暫存，數字可能還沒更新"}
                </div>
              )}
            {/* 主內容區單獨包一層邊界：切換平台時 key 變動＝自動重置錯誤狀態 */}
            <ErrorBoundary inner key={platform}>
            {isOverview ? (
              <OverviewDashboard
                syncing={!cReady}
                /* 載不到的原因（離線／連不上），空字串＝還在下載 */
                offline={noCloudMsg}
                slData={slData}
                spData={spData}
                posData={posData}
                posTarget={posTargetOf(slFp)}
                slCancel={slCancel}
                imp={{
                  last: impDays,
                  busy: impBusy,
                  pick: () => fRef.current._fileInput?.click(),
                  drop: processFiles,
                }}
                slOrders={slOrders}
                spOrders={spOrders}
                posOrders={posOrdersEff}
                slCosts={slEffCosts}
                spCosts={spEffCosts}
                allMonthly={allMonthly}
                monthlyByPlatform={monthlyByPlatform}
                theme={theme}
                sY={sY}
                sM={effM}
                range={range}
                onNavigate={goTo}
                onPickMonth={pickMonth}
              />
            ) : !currentData ? (
              <div
                className="f0"
                style={{
                  minHeight: 400,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexDirection: "column",
                  gap: 14,
                  background: "var(--s1)",
                  border: "1px solid var(--s3)",
                  borderRadius: 16,
                }}
              >
                <FileSpreadsheet size={40} color="var(--s4)" />
                <div
                  style={{ fontSize: 15, fontWeight: 700, color: "var(--t3)" }}
                >
                  {cReady
                    ? `還沒有${isPOS ? "門市" : isSL ? "官網" : "蝦皮"}訂單資料`
                    : noCloudMsg || "雲端資料載入中…"}
                </div>
                {cReady && (
                  <div style={{ fontSize: 12, color: "var(--t3)" }}>
                    {isPOS
                      ? "匯入門市 POS 的「交易明細」＋「POS訂單明細」兩份報表後開始分析"
                      : `匯入${isSL ? "官網" : "蝦皮"}訂單報表後開始分析`}
                  </div>
                )}
              </div>
            ) : isPOS ? (
              <>
                {noMonthNote}
                <POSDashboard
                  data={posData}
                  included={posIncluded}
                  onSetIncluded={(v) => guardWrite() && setPosIncluded(v)}
                  accentColor={accentColor}
                  accentDim={accentDim}
                  accentBdr={accentBdr}
                  opExpense={parseFloat(slFp.opExpense) || 0}
                  taxRate={parseFloat(slFp.tax) || 0}
                  posTarget={posTargetOf(slFp)}
                  isLocked={isLocked}
                  snapParams={snapParams}
                  onToggleSnap={toggleSnap}
                  canLock={sY !== "All" && sY !== "Custom" && effM !== "All"}
                  missN={missCost.n}
                  onJumpMiss={jumpToFirstMissCost}
                  costsEff={posEffCosts}
                  recipes={posRecipes}
                  components={components}
                  ratios={posRatios}
                  monthly={posMonthly}
                  sY={sY}
                  sM={effM}
                  onToggleInvoice={togglePosInvoice}
                  onExported={() => toast("報表已匯出", { type: "success" })}
                  focusReq={posFocus}
                  onFocusDone={() => setPosFocus(null)}
                  periodLabel={
                    sY === "Custom"
                      ? `${range.from || "起"}~${range.to || "迄"}`
                      : sY === "All"
                      ? "歷年"
                      : effM === "All"
                      ? `${sY}年`
                      : `${sY}-${effM}`
                  }
                />
                {posRatioCard}
                {costMatrixCard}
              </>
            ) : (
              <>
                {noMonthNote}
                {/* 本期零筆提示：區分「沒匯資料/期間選錯」與「業績歸零」，
                    避免全 0 的 KPI 被誤讀成真實警訊 */}
                {((isSL && slD && slD.valid === 0) ||
                  (!isSL && spS && spS.validN === 0)) && (
                  <div
                    className="f0"
                    style={{
                      background: "var(--wn-dim)",
                      border: "1px solid var(--wn-bdr)",
                      borderRadius: 14,
                      padding: "14px 20px",
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <AlertTriangle size={16} color="var(--wn)" />
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--t1)",
                        fontWeight: 600,
                        lineHeight: 1.6,
                      }}
                    >
                      此期間沒有任何有效訂單，下方數字全為
                      0——請先確認：期間選擇是否正確（含自訂區間起訖日）、該期間的
                      {isSL ? "官網" : "蝦皮"}報表是否已匯入。
                    </div>
                  </div>
                )}
                {/* ══ SHOPLINE HERO + KPI ══ */}
                {isSL && slD && (
                  <>
                    <div
                      className="f1 hx"
                      style={{
                        background: "var(--s1)",
                        border: "1px solid var(--s3)",
                        borderRadius: 16,
                        padding: "32px 36px",
                      }}
                    >
                      <div
                        className="hx-tags"
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 8,
                          alignItems: "center",
                          marginBottom: 16,
                        }}
                      >
                        <StTag
                          m={slD.trueNetMargin}
                          target={slD.targetNetRate}
                          none={slD.valid === 0}
                        />
                        {slD.returnCount > 0 && (
                          <Tag v={slD.returnRate > 0.05 ? "warn" : "default"}>
                            退貨 {slD.returnCount} 筆 ·{" "}
                            {fmtP(slD.returnRate)}
                          </Tag>
                        )}
                        {/* 已鎖定的期間成本已凍結，不再提醒補成本（老闆 2026-09-03） */}
                        {missCost.n > 0 && !isLocked && (
                          <Tag
                            v="warn"
                            style={{ cursor: "pointer" }}
                            onClick={jumpToFirstMissCost}
                          >
                            <AlertCircle size={10} /> 未填成本 {missCost.n}/
                            {missCost.total}
                          </Tag>
                        )}
                        {lockTag}
                        {liveFeeTag}
                        {/* 點了直接到訂單表看虧損的那幾筆，虧最多的在前（三頁一樣） */}
                        {slData.lossCount > 0 && (
                          <Tag v="bad" style={{ cursor: "pointer" }} onClick={showLossOrders}>
                            虧損 {slData.lossCount} 筆 →
                          </Tag>
                        )}
                      </div>
                      <div
                        className="hx-main"
                        style={{
                          display: "flex",
                          alignItems: "flex-end",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: 24,
                        }}
                      >
                        <div className="hx-l">
                          <div
                            className="hx-k"
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: "var(--t3)",
                              marginBottom: 4,
                              letterSpacing: "0.06em",
                            }}
                          >
                            最終結算淨利
                          </div>
                          <div
                            className="hero-num"
                            style={{
                              lineHeight: 1,
                              fontWeight: 700,
                              letterSpacing: "-0.04em",
                              fontFamily: mono,
                              color: slD.net >= 0 ? "var(--t1)" : "var(--dn)",
                            }}
                          >
                            {fmt$(slD.net)}
                          </div>
                          <div className="m-rev">
                            <span>本期營收</span>
                            <b>{fmt$(slD.rev)}</b>
                          </div>
                          <PeriodCompare
                            monthly={slMonthly}
                            sY={sY}
                            sM={effM}
                          />
                        </div>
                        {/* hero-side：桌機靠右，手機換行後改靠左（見 CSS 行動版區塊） */}
                        <div className="hero-side" style={{ textAlign: "right" }}>
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: "var(--t3)",
                            }}
                          >
                            淨利率
                          </div>
                          <div
                            className="hero-pct"
                            style={{
                              fontWeight: 700,
                              fontFamily: mono,
                              lineHeight: 1,
                              color:
                                slD.valid === 0
                                  ? "var(--t4)"
                                  : posNetColor(slD.trueNetMargin, slD.targetNetRate),
                            }}
                          >
                            {/* 沒訂單顯示「—」，照門市的寫法（2026-11-04 複審） */}
                            {slD.valid === 0 ? "—" : fmtP(slD.trueNetMargin)}
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              color: "var(--t3)",
                              marginTop: 4,
                            }}
                          >
                            目標 {fmtP(slD.targetNetRate)}
                            {slD.valid === 0 ? "差距 —" : <PtGap d={slD.gapVal} />}
                          </div>
                        </div>
                      </div>
                      {/* Waterfall：通路後毛利 − 營業費(含廣告) − 稅賦 = 淨利，逐項可驗算 */}
                      <div
                        className="hx-wf wf7"
                        style={{
                          marginTop: 28,
                          borderTop: "1px solid var(--s3)",
                          paddingTop: 20,
                        }}
                      >
                        <div
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            color: "var(--t3)",
                            marginBottom: 14,
                            letterSpacing: "0.06em",
                          }}
                        >
                          損益分解
                          <span style={{ fontWeight: 500, letterSpacing: 0, marginLeft: 8 }}>
                            各項四捨五入，相加可能差 1 元
                          </span>
                        </div>
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            alignItems: "flex-end",
                            gap: 0,
                          }}
                        >
                          {[
                            { l: "營收", v: slD.rev, c: "var(--t1)" },
                            { l: "成本（含贈品）", v: -slD.cost, c: "var(--t2)" },
                            { l: "通路費", v: -(slD.pFee + slD.sCost), c: "var(--t2)" },
                            {
                              l: "通路後毛利",
                              v: slD.contributionMargin,
                              c: "var(--t1)",
                            },
                            { l: "營業費", v: -slD.opExpTotal, c: "var(--t2)" },
                            { l: "稅賦（開票單）", v: -slD.taxTotal, c: "var(--t2)" },
                            {
                              l: "淨利",
                              v: slD.net,
                              /* 虧損時用紅字（以前固定綠色，負數也是綠的）（2026-11-12 掃描） */
                              c: slD.net >= 0 ? "var(--up)" : "var(--dn)",
                              bold: true,
                            },
                          ].map((item, i, arr) => (
                            <React.Fragment key={i}>
                              <div
                                className="wf-cell"
                                style={{
                                  flex: "1 1 0",
                                  minWidth: 90,
                                  textAlign: "center",
                                  padding: "0 8px",
                                }}
                              >
                                <div
                                  style={{
                                    fontSize: 11,
                                    color: "var(--t3)",
                                    fontWeight: 600,
                                    marginBottom: 4,
                                  }}
                                >
                                  {item.l}
                                </div>
                                <div
                                  className="wf-num"
                                  style={{
                                    fontSize: 20,
                                    fontWeight: item.bold ? 800 : 600,
                                    fontFamily: mono,
                                    color: item.c,
                                    letterSpacing: "-0.02em",
                                  }}
                                >
                                  {fmt$(item.v)}
                                </div>
                              </div>
                              {i < arr.length - 1 && (
                                <div
                                  className="wf-arr"
                                  style={{
                                    color: "var(--s4)",
                                    fontSize: 18,
                                    padding: "0 2px",
                                    alignSelf: "center",
                                  }}
                                >
                                  ›
                                </div>
                              )}
                            </React.Fragment>
                          ))}
                        </div>
                      </div>
                    </div>
                    {/* 指標第一排：有標準可以比的四張，沒到標準會變色 */}
                    <div className="g4 f2">
                      {[
                        {
                          l: "商品毛利率",
                          v: fmtP(slD.grossMargin),
                          c:
                            roundRate(slD.grossMargin) >= 0.62
                              ? "var(--up)"
                              : roundRate(slD.grossMargin) >= 0.58
                              ? "var(--up)"
                              : "var(--wn)",
                          h:
                            roundRate(slD.grossMargin) >= 0.62
                              ? "✓ 高於 62%，表現優異"
                              : roundRate(slD.grossMargin) >= 0.58
                              ? "✓ 達標，目標帶 58–60%"
                              : "⚠ 低於標準 58%，檢視成本與定價",
                        },
                        {
                          l: "通路後毛利率",
                          v: fmtP(
                            slD.rev > 0 ? slD.contributionMargin / slD.rev : 0
                          ),
                          /* 實收口徑（2026-07-08 基準）：
                             54 優異／52~54 目標帶／50 調整／介入線 */
                          c: (() => {
                            const r = roundRate(
                              slD.rev > 0 ? slD.contributionMargin / slD.rev : 0
                            );
                            return r >= 0.52
                              ? "var(--up)"
                              : "var(--wn)";
                          })(),
                          /* 「理論天花板 ≈54.5%」是含 1% 系統費的舊口徑，11-02 不逐單扣後 1／3／4 月都超過它，刪掉（2026-11-03 稽核） */
                          h: (() => {
                            const r = roundRate(
                              slD.rev > 0 ? slD.contributionMargin / slD.rev : 0
                            );
                            return r >= 0.54
                              ? "✓ 表現優異"
                              : r >= 0.52
                              ? "✓ 達標，目標帶 52–54%"
                              : r >= 0.5
                              ? "⚠ 低於 52%：先調商品結構與曝光，收斂折讓贈品"
                              : "⚠ 低於標準 50%：檢視折讓、贈品、通路費";
                          })(),
                        },
                        {
                          l: "營收折讓率",
                          v: fmtP(slD.voucherRate),
                          c:
                            roundRate(slD.voucherRate) > 0.055
                              ? "var(--wn)"
                              : roundRate(slD.voucherRate) < 0.04
                              ? "var(--t3)"
                              : roundRate(slD.voucherRate) <= 0.045
                              ? "var(--up)"
                              : "var(--t1)",
                          h:
                            roundRate(slD.voucherRate) > 0.065
                              ? "⚠ 超過單月上限 6.5%，折扣要減少"
                              : roundRate(slD.voucherRate) > 0.055
                              ? "⚠ 超出警戒線 5.5%，啟動檢討"
                              : roundRate(slD.voucherRate) < 0.04
                              ? "低於目標下限 4%，折讓／贈品力度偏低"
                              : roundRate(slD.voucherRate) <= 0.045
                              ? "✓ 在目標範圍 4–4.5% 內"
                              : "注意：接近警戒線 5.5%",
                        },
                        {
                          l: "贈品成本佔比",
                          v: fmtP(slD.giftCostRate || 0),
                          c:
                            roundRate(slD.giftCostRate) > 0.035
                              ? "var(--wn)"
                              : roundRate(slD.giftCostRate) >= 0.018
                              ? "var(--up)"
                              : "var(--t3)",
                          h:
                            roundRate(slD.giftCostRate) > 0.045
                              ? `⚠ 超上限 4.5%！成本 ${fmt$(slD.giftCost)}`
                              : roundRate(slD.giftCostRate) > 0.035
                              ? `⚠ 超警戒 3.5%，共 ${slD.giftQty} 件`
                              : roundRate(slD.giftCostRate) >= 0.018
                              ? `✓ 在 1.8–3.5% 內，共 ${slD.giftQty} 件`
                              : `低於正常值，共 ${slD.giftQty} 件`,
                        },
                      ].map((k, i) => (
                        <div
                          key={i}
                          className={k.m}
                          title={k.tip}
                          style={{
                            background: "var(--s1)",
                            border: "1px solid var(--s3)",
                            borderRadius: 14,
                            padding: "22px 24px",
                          }}
                        >
                          <Lbl>{k.l}</Lbl>
                          <div
                            className="kpi-num"
                            style={{
                              fontSize: 30,
                              fontWeight: 700,
                              fontFamily: mono,
                              letterSpacing: "-0.03em",
                              color: slD.valid > 0 ? k.c : "var(--t3)",
                              marginTop: 6,
                            }}
                          >
                            {k.v}
                          </div>
                          {k.h && slD.valid > 0 && (
                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--t3)",
                                marginTop: 8,
                              }}
                            >
                              {k.h}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                    {/* 指標第二排：訂單數、客單價、單筆淨利、取消 */}
                    <div className="g4 f3">
                      {[
                        {
                          l: "訂單數",
                          m: "m-hide", // 手機看「淨利 ÷ N 筆」那一行
                          v: `${slD.valid} 筆`,
                          c: "var(--t1)",
                          h: slData.lossCount > 0 ? `其中虧損 ${slData.lossCount} 筆` : "沒有虧損的單",
                        },
                        {
                          l: "客單價",
                          v: fmt$(slD.rev / (slD.valid || 1)),
                          c: "var(--t1)",
                          h: `營收 ÷ ${slD.valid} 筆`,
                          tip: "營收 ÷ 訂單數（含運費收入）",
                        },
                        {
                          l: "單筆平均淨利",
                          v: fmt$(slD.net / (slD.valid || 1)),
                          c: slD.net >= 0 ? "var(--up)" : "var(--dn)",
                          h: `淨利 ÷ ${slD.valid} 筆`,
                          tip: "淨利 ÷ 訂單數：平均每筆訂單實際貢獻盈餘",
                        },
                        {
                          l: "取消訂單",
                          v: fmt$(slD.cancelledTotal),
                          c: "var(--t1)",
                          h: (
                            <>
                              <div className={slD.cancelledN > 0 ? "m-hide" : undefined}>
                                {slD.cancelledN} 筆
                                {slCancel.now.again > 0 && `，${slCancel.now.again} 筆是重下的`}
                                {slD.returnRev > 0 && `・部分退款 ${fmt$(slD.returnRev)}`}
                              </div>
                              {slD.cancelledN > 0 && (
                                <div
                                  style={
                                    slCancelUp(slCancel.now, slCancel.prev)
                                      ? { color: "var(--wn)", fontWeight: 600 }
                                      : undefined
                                  }
                                >
                                  {slCancel.now.again > 0 ? "扣掉重下的剩" : "沒成交"}{" "}
                                  {slCancel.now.n} 筆，佔 {fmtP(slCancel.now.r)}
                                  {slCancel.prev && (
                                    <span style={{ display: "inline-block" }}>
                                      （{slCancel.prev.m} 月 {fmtP(slCancel.prev.r)}）
                                    </span>
                                  )}
                                </div>
                              )}
                            </>
                          ),
                          tip: `原始營收 ${fmt$(slD.rawTotal)}，扣掉取消、刪除、全額退款與部分退款才是本期營收。刷卡沒過又重下的單，同一天同金額只算一筆；當天或隔天有成立就不算沒成交。沒成交共 ${fmt$(slCancel.now.amt)}`,
                        },
                      ].map((k, i) => (
                        <div
                          key={i}
                          className={k.m}
                          title={k.tip}
                          style={{
                            background: "var(--s1)",
                            border: "1px solid var(--s3)",
                            borderRadius: 14,
                            padding: "20px 22px",
                          }}
                        >
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: "var(--t3)",
                              display: "flex",
                              alignItems: "center",
                              gap: 6,
                              marginBottom: 8,
                            }}
                          >
                            {k.l}
                          </div>
                          <div
                            className="kpi-num-md"
                            style={{
                              fontSize: 26,
                              fontWeight: 700,
                              fontFamily: mono,
                              letterSpacing: "-0.03em",
                              color: slD.valid > 0 ? k.c : "var(--t3)",
                            }}
                          >
                            {k.v}
                          </div>
                          {k.h && slD.valid > 0 && (
                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--t3)",
                                marginTop: 8,
                              }}
                            >
                              {k.h}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                    {/* 指標第三排：入帳、通路費、加購 */}
                    <Fold id="kpi-more" title="其他指標" sub="入帳、通路費、加購">
                    <div className="g4 f3">
                      {[
                        {
                          l: "預估總入帳",
                          v: fmt$(slD.inbound),
                          c: "var(--t1)",
                          h: "營收扣掉金流、物流費",
                          tip: "扣除金流、物流後的入帳金額（系統服務費另外月扣，含在營業費）",
                        },
                        {
                          l: "通路費佔比",
                          v: fmtP(slD.realCommissionRate),
                          c: "var(--t1)",
                          h: "金流＋物流 ÷ 營收",
                          tip: "金流＋物流 ÷ 營收（系統服務費含在營業費）",
                        },
                        {
                          l: "加購品營收",
                          v: fmt$(slD.addOnRev),
                          c: slD.addOnRev > 0 ? "var(--t1)" : "var(--t3)",
                          h: `${slD.addOnQty} 件・佔營收 ${fmtP(
                            slD.rev > 0 ? slD.addOnRev / slD.rev : 0
                          )}`,
                        },
                        {
                          l: "有加購的訂單",
                          v: fmtP(
                            slD.valid > 0 ? slD.addOnOrders / slD.valid : 0
                          ),
                          c: "var(--t1)",
                          h: `${slD.valid} 筆裡有 ${slD.addOnOrders} 筆加購`,
                          tip: "每月加價購檔期成效：有加購的訂單 ÷ 訂單數",
                        },
                      ].map((k, i) => (
                        <div
                          key={i}
                          title={k.tip}
                          style={{
                            background: "var(--s1)",
                            border: "1px solid var(--s3)",
                            borderRadius: 14,
                            padding: "20px 22px",
                          }}
                        >
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: "var(--t3)",
                              marginBottom: 8,
                            }}
                          >
                            {k.l}
                          </div>
                          <div
                            className="kpi-num-md"
                            style={{
                              fontSize: 26,
                              fontWeight: 700,
                              fontFamily: mono,
                              letterSpacing: "-0.03em",
                              color: slD.valid > 0 ? k.c : "var(--t3)",
                            }}
                          >
                            {k.v}
                          </div>
                          {k.h && slD.valid > 0 && (
                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--t3)",
                                marginTop: 8,
                              }}
                            >
                              {k.h}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                    </Fold>
                  </>
                )}

                {/* ══ SHOPEE HERO + KPI ══ */}
                {!isSL && spS && (
                  <>
                    <div
                      className="f1 hx"
                      style={{
                        background: "var(--s1)",
                        border: "1px solid var(--s3)",
                        borderRadius: 16,
                        padding: "32px 36px",
                      }}
                    >
                      <div
                        className="hx-tags"
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 8,
                          alignItems: "center",
                          marginBottom: 16,
                        }}
                      >
                        <StTag m={spS.netMargin} target={spS.targetNet} none={spS.validN === 0} />
                        {/* 已鎖定的期間成本已凍結，不再提醒補成本（老闆 2026-09-03） */}
                        {missCost.n > 0 && !isLocked && (
                          <Tag
                            v="warn"
                            style={{ cursor: "pointer" }}
                            onClick={jumpToFirstMissCost}
                          >
                            <AlertCircle size={10} /> 未填成本 {missCost.n}/
                            {missCost.total}
                          </Tag>
                        )}
                        {lockTag}
                        {liveFeeTag}
                        {/* 點了直接到訂單表看虧損的那幾筆，虧最多的在前（三頁一樣） */}
                        {spS.lossN > 0 && (
                          <Tag v="bad" style={{ cursor: "pointer" }} onClick={showLossOrders}>
                            虧損 {spS.lossN} 筆 →
                          </Tag>
                        )}
                        {spS.comm > 0 && (
                          <Tag v="warn">
                            <Users size={10} /> 已扣分潤 {fmt$(spS.comm)}
                          </Tag>
                        )}
                        {/* 退貨／退款筆數只留第三排 KPI「退貨／退款排除」（同一件事講兩次，2026-11-03 稽核） */}
                      </div>
                      <div
                        className="hx-main"
                        style={{
                          display: "flex",
                          alignItems: "flex-end",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: 24,
                        }}
                      >
                        <div className="hx-l">
                          <div
                            className="hx-k"
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: "var(--t3)",
                              marginBottom: 4,
                              letterSpacing: "0.06em",
                            }}
                          >
                            最終結算淨利
                          </div>
                          <div
                            className="hero-num"
                            style={{
                              lineHeight: 1,
                              fontWeight: 700,
                              letterSpacing: "-0.04em",
                              fontFamily: mono,
                              color:
                                spS.afterComm >= 0 ? "var(--t1)" : "var(--dn)",
                            }}
                          >
                            {fmt$(spS.afterComm)}
                          </div>
                          <div className="m-rev">
                            <span>本期營收</span>
                            <b>{fmt$(spS.tG)}</b>
                          </div>
                          {spS.comm > 0 && (
                            <div
                              className="hx-t"
                              style={{
                                fontSize: 12,
                                color: "var(--t3)",
                                marginTop: 6,
                              }}
                            >
                              分潤前 {fmt$(spS.tNetPro)}
                            </div>
                          )}
                          <PeriodCompare
                            monthly={spMonthly}
                            sY={sY}
                            sM={effM}
                          />
                        </div>
                        {/* hero-side：桌機靠右，手機換行後改靠左（見 CSS 行動版區塊） */}
                        <div className="hero-side" style={{ textAlign: "right" }}>
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: "var(--t3)",
                            }}
                          >
                            淨利率
                          </div>
                          <div
                            className="hero-pct"
                            style={{
                              fontWeight: 700,
                              fontFamily: mono,
                              lineHeight: 1,
                              color:
                                spS.validN === 0
                                  ? "var(--t4)"
                                  : posNetColor(spS.netMargin, spS.targetNet),
                            }}
                          >
                            {spS.validN === 0 ? "—" : fmtP(spS.netMargin)}
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              color: "var(--t3)",
                              marginTop: 4,
                            }}
                          >
                            目標 {fmtP(spS.targetNet)}
                            {spS.validN > 0 && (
                              <>
                                <PtGap d={(roundRate(spS.netMargin) - spS.targetNet) * 100} />
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                      {/* Waterfall：通路後毛利 − 營業費(含廣告) − 稅賦 −（分潤）= 淨利，逐項可驗算 */}
                      <div
                        className="hx-wf wf7"
                        style={{
                          marginTop: 28,
                          borderTop: "1px solid var(--s3)",
                          paddingTop: 20,
                        }}
                      >
                        <div
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            color: "var(--t3)",
                            marginBottom: 14,
                            letterSpacing: "0.06em",
                          }}
                        >
                          損益分解
                          <span style={{ fontWeight: 500, letterSpacing: 0, marginLeft: 8 }}>
                            各項四捨五入，相加可能差 1 元
                          </span>
                        </div>
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            alignItems: "flex-end",
                            gap: 0,
                          }}
                        >
                          {[
                            { l: "營收", v: spS.tG },
                            { l: "商品成本", v: -spS.tC, neg: true },
                            { l: "手續費", v: -spS.tF, neg: true },
                            {
                              l: "通路後毛利",
                              v: spS.tG - spS.tF - spS.tC,
                            },
                            { l: "營業費", v: -spS.tOp, neg: true },
                            { l: "稅賦", v: -spS.tTx, neg: true },
                            ...(spS.comm > 0
                              ? [{ l: "分潤", v: -spS.comm, neg: true }]
                              : []),
                            { l: "淨利", v: spS.afterComm, bold: true },
                          ].map((item, i, arr) => (
                            <React.Fragment key={i}>
                              <div
                                className="wf-cell"
                                /* 字級、格寬、箭頭跟官網／門市的損益分解同一組數字（以前蝦皮小一號） */
                                style={{
                                  flex: "1 1 0",
                                  minWidth: 90,
                                  textAlign: "center",
                                  padding: "0 8px",
                                }}
                              >
                                <div
                                  style={{
                                    fontSize: 11,
                                    color: "var(--t3)",
                                    fontWeight: 600,
                                    marginBottom: 4,
                                  }}
                                >
                                  {item.l}
                                </div>
                                <div
                                  className="wf-num"
                                  style={{
                                    fontSize: 20,
                                    fontWeight: item.bold ? 800 : 600,
                                    fontFamily: mono,
                                    letterSpacing: "-0.02em",
                                    color: item.bold
                                      ? spS.afterComm >= 0
                                        ? "var(--up)"
                                        : "var(--dn)"
                                      : item.neg
                                      ? "var(--t2)"
                                      : "var(--t1)",
                                  }}
                                >
                                  {fmt$(item.v)}
                                </div>
                              </div>
                              {i < arr.length - 1 && (
                                <div
                                  className="wf-arr"
                                  style={{
                                    color: "var(--s4)",
                                    fontSize: 18,
                                    padding: "0 2px",
                                    alignSelf: "center",
                                  }}
                                >
                                  ›
                                </div>
                              )}
                            </React.Fragment>
                          ))}
                        </div>
                      </div>
                    </div>
                    {/* 指標第一排：有標準可以比的在前，沒到標準會變色 */}
                    <div className="g4 g5 f2">
                      {[
                        {
                          l: "商品毛利率",
                          v: fmtP(spS.tG > 0 ? (spS.tG - spS.tC) / spS.tG : 0),
                          c: (() => {
                            const r = roundRate(
                              spS.tG > 0 ? (spS.tG - spS.tC) / spS.tG : 0
                            );
                            /* 63–65% 是 ⚠ 正常帶下緣：顏色跟判定句一致用警示色，不是綠（F45） */
                            return r >= 0.65
                              ? "var(--up)"
                              : "var(--wn)";
                          })(),
                          note: (() => {
                            const r = roundRate(
                              spS.tG > 0 ? (spS.tG - spS.tC) / spS.tG : 0
                            );
                            return r >= 0.68
                              ? "✓ 超越目標 68%，表現優異"
                              : r >= 0.65
                              ? "✓ 達標，目標 65–68%"
                              : r >= 0.63
                              ? "⚠ 正常帶下緣，目標 65–68%"
                              : "⚠ 低於標準 63%，檢視定價";
                          })(),
                        },
                        {
                          /* 2026-10-08 老闆選 B：由商品毛利帶 65–68（警戒 63）減實測通路費 17.5% 推導——
                             50.5 優異／47.5 達標線／45.5–47.5 觀察／45.5 介入線（原 07-08 的 50／49.2／48／47
                             是從規劃口徑稅後 13% 倒推，商品毛利在 65–68 帶內也到不了，1–9 月 0/9 達標）。
                             比較前先四捨五入到畫面精度（roundRate），避免 47.50% 顯示卻判未達標 */
                          l: "通路後毛利率",
                          v: fmtP(spS.grossMargin),
                          tip: "達標線 47.5%＝商品毛利 65% − 通路費 17.5%",
                          c:
                            roundRate(spS.grossMargin) >= 0.475
                              ? "var(--up)"
                              : "var(--wn)",
                          note:
                            roundRate(spS.grossMargin) >= 0.505
                              ? "✓ 超越 50.5%，表現優異"
                              : roundRate(spS.grossMargin) >= 0.475
                              ? "✓ 達標，達標線 47.5%"
                              : roundRate(spS.grossMargin) >= 0.455
                              ? "⚠ 觀察帶 45.5–47.5%：連 2 個月啟動檢討，先調商品結構、原則不漲價"
                              : "⚠ 低於標準 45.5%：檢視平台費用與優惠券",
                        },
                        {
                          l: "優惠券發放率",
                          more: `（共 ${fmt$(spS.tV)}）`,
                          v: fmtP(spS.voucherRate),
                          c:
                            roundRate(spS.voucherRate) > 0.025
                              ? "var(--wn)"
                              : roundRate(spS.voucherRate) < 0.008
                              ? "var(--t3)"
                              : roundRate(spS.voucherRate) <= 0.015
                              ? "var(--up)"
                              : "var(--t1)",
                          note:
                            roundRate(spS.voucherRate) > 0.03
                              ? "⚠ 超過單月上限 3%，折扣要減少"
                              : roundRate(spS.voucherRate) > 0.025
                              ? "⚠ 超出警戒線 2.5%，啟動檢討"
                              : roundRate(spS.voucherRate) < 0.008
                              ? "低於下限 0.8%，本期幾乎未配券（確認檔期是否漏配）"
                              : roundRate(spS.voucherRate) <= 0.015
                              ? "✓ 在目標範圍 0.8–1.5% 內"
                              : /* 2% 以上才算接近警戒線；1.64% 離 2.5% 還遠 */
                              roundRate(spS.voucherRate) >= 0.02
                              ? "注意：接近警戒線 2.5%"
                              : "略高於目標 0.8–1.5%，還沒到警戒線 2.5%",
                        },
                        {
                          l: "手續費佔比",
                          v: fmtP(spS.feeRate),
                          c: "var(--t1)",
                          note: "實際手續費＋蝦幣回饋 ÷ 營收",
                          hm: "m-hide",
                          tip: "結算檔實際手續費＋蝦幣回饋 ÷ 營收（實測值，非固定費率）",
                        },
                        {
                          l: "退貨／退款排除",
                          v: `${spS.refundN} 筆`,
                          c: spS.refundN > 0 ? "var(--t1)" : "var(--t3)",
                          note: `${fmt$(spS.refundG)} 未計入營收`,
                          /* 退款排除是事實不是門檻判定：期間只有退款單時也要顯示（2026-11-04 複審） */
                          fact: true,
                        },
                      ].map((k, i) => (
                        <div
                          key={i}
                          title={k.tip}
                          style={{
                            background: "var(--s1)",
                            border: "1px solid var(--s3)",
                            borderRadius: 14,
                            padding: "22px 24px",
                          }}
                        >
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: "var(--t3)",
                              marginBottom: 8,
                            }}
                          >
                            {k.l}
                          </div>
                          <div
                            className="kpi-num"
                            style={{
                              fontSize: 30,
                              fontWeight: 700,
                              fontFamily: mono,
                              letterSpacing: "-0.03em",
                              color: spS.validN > 0 || k.fact ? k.c : "var(--t3)",
                            }}
                          >
                            {k.v}
                          </div>
                          {/* 判定句的樣式跟官網同一款（以前蝦皮多一顆 5px 色點，數字本身已經有顏色） */}
                          {k.note && (spS.validN > 0 || k.fact) && (
                            <div
                              className={k.hm}
                              style={{
                                fontSize: 11,
                                color: "var(--t3)",
                                marginTop: 8,
                              }}
                            >
                              {k.note}
                              {k.more && <span className="m-hide">{k.more}</span>}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                    {/* 指標第二排：訂單數與金額 */}
                    <div className="g4 g5 f3">
                      {[
                        {
                          l: "訂單數",
                          m: "m-hide",
                          v: `${spS.validN} 筆`,
                          c: "var(--t1)",
                          h: spS.lossN > 0 ? `其中虧損 ${spS.lossN} 筆` : "沒有虧損的單",
                        },
                        {
                          l: "客單價",
                          v: fmt$(spS.avgAOV),
                          c: "var(--t1)",
                          h: `營收 ÷ ${spS.validN} 筆`,
                          hm: "m-hide",
                          tip: "優惠券門檻設計的錨點指標（含補貼還原）",
                        },
                        {
                          l: "單筆平均淨利",
                          v: fmt$(spS.avgNetPer),
                          c: spS.avgNetPer >= 0 ? "var(--up)" : "var(--dn)",
                          h: `淨利 ÷ ${spS.validN} 筆`,
                          hm: "m-hide",
                          tip: "已扣分潤後平均每單實際貢獻",
                        },
                        {
                          l: "預估總入帳",
                          v: fmt$(spS.tG - spS.tF),
                          c: "var(--t1)",
                          h: `營收扣掉手續費 ${fmt$(spS.tF)}`,
                          tip: "營收扣除手續費（賣場券已在營收扣過，不重複扣）",
                        },
                        {
                          l: "商品毛利",
                          v: fmt$(spS.tG - spS.tC),
                          c: "var(--t1)",
                          h: `營收扣掉商品成本 ${fmt$(spS.tC)}`,
                          hm: "m-hide",
                          /* 毛利率只留下排「商品毛利率」那張卡（2026-11-03 稽核） */
                        },
                      ].map((k, i) => (
                        <div
                          key={i}
                          className={k.m}
                          title={k.tip}
                          style={{
                            background: "var(--s1)",
                            border: "1px solid var(--s3)",
                            borderRadius: 14,
                            padding: "20px 22px",
                          }}
                        >
                          <Lbl>{k.l}</Lbl>
                          <div
                            className="kpi-num-md"
                            style={{
                              fontSize: 26,
                              fontWeight: 700,
                              fontFamily: mono,
                              letterSpacing: "-0.03em",
                              color: spS.validN > 0 ? k.c : "var(--t3)",
                              marginTop: 6,
                            }}
                          >
                            {k.v}
                          </div>
                          {k.h && spS.validN > 0 && (
                            <div
                              className={k.hm}
                              style={{
                                fontSize: 11,
                                color: k.hc || "var(--t3)",
                                marginTop: 8,
                              }}
                            >
                              {k.h}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {/* ── Cost Matrix（共用卡） ── */}
                {costMatrixCard}

                {/* ── Order Table ── */}
                <div
                  id="sec-orders"
                  className="f5"
                  style={{
                    background: "var(--s1)",
                    border: "1px solid var(--s3)",
                    borderRadius: 16,
                    padding: 24,
                  }}
                >
                  <Fold
                    id="ord"
                    title="單筆訂單明細"
                    sub={
                      <span
                        style={{
                          color:
                            (isSL ? slData?.lossCount : spS?.lossN) > 0
                              ? "var(--dn)"
                              : "var(--t3)",
                        }}
                      >
                        虧損 {isSL ? slData?.lossCount : spS?.lossN} 筆
                      </span>
                    }
                  >
                  <div
                    className="tool-row"
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      justifyContent: "space-between",
                      gap: 12,
                      alignItems: "center",
                      marginBottom: 14,
                    }}
                  >
                    <div
                      className="mf-dup"
                      style={{ display: "flex", alignItems: "center", gap: 8 }}
                    >
                      <BarChart3 size={16} color="var(--t3)" />
                      <span style={{ fontSize: 14, fontWeight: 700 }}>
                        單筆訂單決策明細
                      </span>
                      {/* 0 筆不用紅字 */}
                      <span
                        style={{
                          fontSize: 11,
                          color:
                            (isSL ? slData?.lossCount : spS?.lossN) > 0
                              ? "var(--dn)"
                              : "var(--t3)",
                        }}
                      >
                        虧損 {isSL ? slData?.lossCount : spS?.lossN} 筆
                      </span>
                      {/* 缺成本的單算不出賺賠，另外寫筆數（跟門市一樣） */}
                      {noCostOrders > 0 && (
                        <span style={{ fontSize: 11, color: "var(--wn)" }}>
                          缺成本 {noCostOrders} 筆
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        gap: 6,
                        alignItems: "center",
                        flexWrap: "wrap",
                      }}
                    >
                      <Btn onClick={expReport}>
                        <Download size={12} /> 匯出報表
                      </Btn>
                      <div className="m-full" style={{ width: 260 }}>
                        <SearchBox
                          value={search}
                          onChange={setSearch}
                          placeholder="搜尋單號／商品／規格..."
                          label="搜尋訂單"
                        />
                      </div>
                      <label
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: 11,
                          fontWeight: 600,
                          color: "var(--t3)",
                          cursor: "pointer",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={lossOnly}
                          onChange={(e) => setLoss(e.target.checked)}
                          style={{ accentColor: "var(--dn)" }}
                        />{" "}
                        只看虧損（本期）
                      </label>
                    </div>
                  </div>
                  <div
                    ref={ordBox}
                    style={{
                      overflowX: "auto",
                      overflowY: "auto",
                      maxHeight: 500,
                      border: "1px solid var(--s3)",
                      borderRadius: 12,
                    }}
                  >
                    {/* 官網、蝦皮同樣 7 欄。手機只留日期／營收／淨利，其餘點開看 */}
                    <table
                      className={isSL ? "tb-ord-sl" : "tb-ord-sp"}
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        minWidth: 820,
                      }}
                    >
                      <thead>
                        <tr>
                          <SortTh
                            sortKey="date"
                            currentSort={orderSort}
                            onSort={(k) =>
                              setOrderSort((p) => ({
                                key: k,
                                dir:
                                  p.key === k
                                    ? p.dir === "desc"
                                      ? "asc"
                                      : "desc"
                                    : "desc",
                              }))
                            }
                          >
                            {/* 按這裡是照日期排，欄名兩個都寫 */}
                            <span className="m-hide">日期／單號</span>
                            <span className="m-inl">日期／商品</span>
                          </SortTh>
                          <th scope="col" style={{ ...th, textAlign: "left" }}>
                            商品
                          </th>
                          <SortTh
                            sortKey="revenue"
                            currentSort={orderSort}
                            onSort={(k) =>
                              setOrderSort((p) => ({
                                key: k,
                                dir:
                                  p.key === k
                                    ? p.dir === "desc"
                                      ? "asc"
                                      : "desc"
                                    : "desc",
                              }))
                            }
                            align="right"
                          >
                            營收
                          </SortTh>
                          <SortTh
                            sortKey="fee"
                            currentSort={orderSort}
                            onSort={(k) =>
                              setOrderSort((p) => ({
                                key: k,
                                dir:
                                  p.key === k
                                    ? p.dir === "desc"
                                      ? "asc"
                                      : "desc"
                                    : "desc",
                              }))
                            }
                            align="right"
                          >
                            通路費用
                          </SortTh>
                          <SortTh
                            sortKey="cost"
                            currentSort={orderSort}
                            onSort={(k) =>
                              setOrderSort((p) => ({
                                key: k,
                                dir:
                                  p.key === k
                                    ? p.dir === "desc"
                                      ? "asc"
                                      : "desc"
                                    : "desc",
                              }))
                            }
                            align="right"
                          >
                            成本
                          </SortTh>
                          <SortTh
                            sortKey="profit"
                            currentSort={orderSort}
                            onSort={(k) =>
                              setOrderSort((p) => ({
                                key: k,
                                dir:
                                  p.key === k
                                    ? p.dir === "desc"
                                      ? "asc"
                                      : "desc"
                                    : "desc",
                              }))
                            }
                            align="right"
                          >
                            通路後毛利
                          </SortTh>
                          <SortTh
                            sortKey="net"
                            currentSort={orderSort}
                            onSort={(k) =>
                              setOrderSort((p) => ({
                                key: k,
                                dir:
                                  p.key === k
                                    ? p.dir === "desc"
                                      ? "asc"
                                      : "desc"
                                    : "desc",
                              }))
                            }
                            align="right"
                          >
                            {/* 蝦皮逐單淨利還沒扣分潤（分潤是整期一筆），跟 Hero 的分潤後淨利分開叫（2026-11-03 稽核） */}
                            {isSL ? "最終淨利" : "分潤前淨利"}
                          </SortTh>
                        </tr>
                      </thead>
                      <tbody>
                        {pagedOrders.length > 0 ? (
                          pagedOrders.map((o) => {
                            const isLoss =
                              !o.missCost &&
                              (isSL ? o.net < 0 : o.finalNetProfit < 0);
                            const rev = isSL ? o.revenue : o.localGross;
                            const fee = o.channelFee;
                            const cost = isSL ? o.oCost : o.orderCost;
                            const gross = isSL
                              ? o.currentOrderContribution
                              : o.grossProfit;
                            const net = isSL ? o.net : o.finalNetProfit;
                            /* 只看虧損時，淨利下面多一行小字寫虧在哪 */
                            const facts =
                              lossOnly && isLoss
                                ? lossFacts({
                                    rev,
                                    cost,
                                    fee: isSL ? o.pFee : fee,
                                    opx: isSL ? o.opx : o.orderOpExpense,
                                    tax: isSL ? o.taxAmt : o.orderTax,
                                    ...orderExtras(platform, o, costsEff),
                                  })
                                : null;
                            const isOpen = expandedId === o.orderId;
                            return (
                              <React.Fragment key={o.orderId}>
                              <tr
                                className={isLoss ? "rl" : ""}
                                tabIndex={0}
                                aria-expanded={isOpen}
                                onClick={() =>
                                  setExpandedId(isOpen ? null : o.orderId)
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    setExpandedId(isOpen ? null : o.orderId);
                                  }
                                }}
                                style={{ cursor: "pointer" }}
                              >
                                <td style={{ ...td2 }}>
                                  <div
                                    className="ord-d"
                                    style={{
                                      fontWeight: 600,
                                      fontSize: 12,
                                      display: "flex",
                                      alignItems: "center",
                                      gap: 4,
                                    }}
                                  >
                                    {isOpen ? (
                                      <ChevronUp
                                        size={11}
                                        color="var(--t3)"
                                      />
                                    ) : (
                                      <ChevronDown
                                        size={11}
                                        color="var(--t3)"
                                      />
                                    )}
                                    {o.date}
                                  </div>
                                  <div
                                    className="ord-id m-hide"
                                    style={{
                                      fontSize: 10,
                                      color: "var(--t3)",
                                      marginTop: 2,
                                      fontFamily: mono,
                                    }}
                                  >
                                    {o.orderId}
                                  </div>
                                  <div className="m-only ord-nm">
                                    {o.items?.length
                                      ? stripShop(o.items[0].name) +
                                        (o.items.length > 1 ? ` 等 ${o.items.length} 項` : "")
                                      : "（無明細）"}
                                  </div>
                                </td>
                                <td style={{ ...td2 }} title={orderItemsText(o.items)}>
                                  <OrderItemsCell items={o.items} />
                                </td>
                                <td
                                  style={{
                                    ...td2,
                                    textAlign: "right",
                                    fontFamily: mono,
                                    fontWeight: 600,
                                  }}
                                >
                                  {fmt$(rev)}
                                </td>
                                <td
                                  style={{
                                    ...td2,
                                    textAlign: "right",
                                    fontFamily: mono,
                                    color: "var(--t2)",
                                  }}
                                >
                                  -{fmt$(fee)}
                                </td>
                                <td
                                  style={{
                                    ...td2,
                                    textAlign: "right",
                                    fontFamily: mono,
                                    color: "var(--t2)",
                                  }}
                                >
                                  {/* 有品項沒填成本：寫「未填」，毛利、淨利寫「—」，不要印出偏高的綠字 */}
                                  {o.missCost ? (
                                    <span
                                      style={{ color: "var(--wn)", fontSize: 10, fontWeight: 700 }}
                                    >
                                      未填
                                    </span>
                                  ) : (
                                    `-${fmt$(cost)}`
                                  )}
                                </td>
                                <td
                                  style={{
                                    ...td2,
                                    textAlign: "right",
                                    fontFamily: mono,
                                    fontWeight: 600,
                                  }}
                                >
                                  {o.missCost ? (
                                    <span style={{ color: "var(--t4)" }}>—</span>
                                  ) : (
                                    <>
                                      {fmt$(gross)}
                                      {rev > 0 && (
                                        <span
                                          style={{
                                            display: "block",
                                            fontSize: 10,
                                            fontWeight: 500,
                                            color: "var(--t3)",
                                            marginTop: 2,
                                          }}
                                        >
                                          {fmtP(gross / rev)}
                                        </span>
                                      )}
                                    </>
                                  )}
                                </td>
                                <td
                                  style={{
                                    ...td2,
                                    textAlign: "right",
                                    fontFamily: mono,
                                    fontWeight: 800,
                                    color: o.missCost
                                      ? "var(--t4)"
                                      : isLoss
                                      ? "var(--dn)"
                                      : "var(--accent)",
                                  }}
                                >
                                  {o.missCost ? "—" : fmt$(net)}
                                  {facts && <LossFacts facts={facts} />}
                                </td>
                              </tr>
                              {isOpen && (
                                <tr>
                                  <td
                                    colSpan={7}
                                    style={{
                                      ...td2,
                                      background: "var(--s2)",
                                      padding: "16px 20px",
                                    }}
                                  >
                                    <OrderDetail
                                      order={o}
                                      isSL={isSL}
                                      slFp={slFp}
                                      slCosts={slEffCosts}
                                      spCosts={spEffCosts}
                                      recipes={recipes}
                                      components={components}
                                    />
                                  </td>
                                </tr>
                              )}
                              </React.Fragment>
                            );
                          })
                        ) : (
                          <tr>
                            <td
                              colSpan={7}
                              style={{
                                ...td2,
                                textAlign: "center",
                                color: "var(--t3)",
                                padding: 40,
                              }}
                            >
                              <NoOrders
                                hasOrders={currentData?.orderList?.length > 0}
                                single={sY !== "All" && sY !== "Custom" && effM !== "All"}
                                query={dSearch}
                                lossOnly={lossOnly}
                                onClear={() => {
                                  setSearch("");
                                  if (lossOnly) setLoss(false);
                                }}
                              />
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  {/* Pagination：超過最小的每頁筆數（20）就顯示，理由同門市那張表 */}
                  {filteredOrders.length > 20 && (
                    <div
                      style={{
                        padding: "12px 4px 0",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                        }}
                      >
                        <span
                          style={{
                            fontSize: 11,
                            color: "var(--t3)",
                            fontFamily: mono,
                          }}
                        >
                          {curPage * pageSize + 1}–
                          {Math.min(
                            (curPage + 1) * pageSize,
                            filteredOrders.length
                          )}{" "}
                          / {filteredOrders.length} 筆
                        </span>
                        <span style={{ fontSize: 10, color: "var(--t3)" }}>
                          每頁
                        </span>
                        <select
                          value={pageSize}
                          aria-label="每頁筆數"
                          onChange={(e) => {
                            setPageSize(Number(e.target.value));
                            setPage(0);
                          }}
                          style={{
                            ...sel,
                            padding: "3px 8px",
                            fontSize: 11,
                            fontFamily: mono,
                          }}
                        >
                          {[20, 30, 50, 100].map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 4,
                        }}
                      >
                        {[
                          {
                            label: "«",
                            aria: "第一頁",
                            action: () => setPage(0),
                          },
                          {
                            label: "‹",
                            aria: "上一頁",
                            action: () =>
                              setPage(Math.max(0, curPage - 1)),
                          },
                          null,
                          {
                            label: "›",
                            aria: "下一頁",
                            action: () =>
                              setPage(Math.min(totalPages - 1, curPage + 1)),
                          },
                          {
                            label: "»",
                            aria: "最後一頁",
                            action: () => setPage(totalPages - 1),
                          },
                        ].map((btn, i) =>
                          btn === null ? (
                            <span
                              key={i}
                              style={{
                                fontSize: 12,
                                fontWeight: 800,
                                color: "var(--t1)",
                                fontFamily: mono,
                                padding: "0 10px",
                              }}
                            >
                              {curPage + 1} / {totalPages}
                            </span>
                          ) : (
                            <Btn
                              key={i}
                              v="ghost"
                              aria-label={btn.aria}
                              onClick={btn.action}
                              style={{
                                padding: "4px 8px",
                                fontSize: 12,
                                minWidth: 32,
                                justifyContent: "center",
                              }}
                            >
                              {btn.label}
                            </Btn>
                          )
                        )}
                      </div>
                    </div>
                  )}
                  </Fold>
                </div>
              </>
            )}
            </ErrorBoundary>
          </main>
        </div>
      </div>

      {/* Confirm Dialog */}
      {confirmBox && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={confirmBox.title}
          onClick={() => setConfirmBox(null)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 300,
            background: "rgba(0,0,0,0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <div
            className="dlg"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") setConfirmBox(null);
            }}
            style={{
              background: "var(--s1)",
              border: "1px solid var(--s3)",
              borderRadius: 14,
              padding: "22px 24px",
              maxWidth: 400,
              width: "100%",
              /* 解除快照那種長訊息在矮視窗（手機橫放、小筆電）不會超出畫面、按鈕按得到 */
              maxHeight: "calc(100vh - 40px)",
              overflowY: "auto",
              boxShadow: "0 24px 80px rgba(0,0,0,.35)",
              animation: "dlgIn .18s ease both",
            }}
          >
            <div
              style={{
                fontSize: 14,
                fontWeight: 800,
                marginBottom: 8,
                color: "var(--t1)",
              }}
            >
              {confirmBox.title}
            </div>
            <div
              style={{
                fontSize: 12,
                color: "var(--t2)",
                lineHeight: 1.7,
                whiteSpace: "pre-wrap",
                marginBottom: 18,
              }}
            >
              {confirmBox.message}
            </div>
            <div
              style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}
            >
              {/* 破壞性操作預設焦點給「取消」，避免殘留 Enter 誤觸清資料 */}
              <Btn
                autoFocus={!!(confirmBox.danger || confirmBox.safe)}
                onClick={() => setConfirmBox(null)}
              >
                取消
              </Btn>
              <Btn
                v={confirmBox.danger ? "danger" : "primary"}
                autoFocus={!(confirmBox.danger || confirmBox.safe)}
                onClick={() => {
                  const fn = confirmBox.onOk;
                  setConfirmBox(null);
                  fn?.();
                }}
              >
                確定
              </Btn>
            </div>
          </div>
        </div>
      )}

      {/* Toast Container */}
      <div
        style={{
          position: "fixed",
          bottom: 20,
          right: 20,
          zIndex: 9999,
          display: "flex",
          flexDirection: "column",
          gap: 8,
          maxWidth: 360,
          pointerEvents: "none",
        }}
      >
        {toasts.map((t) => {
          const borderCol =
            t.type === "success"
              ? "var(--up)"
              : t.type === "error"
              ? "var(--dn)"
              : t.type === "warning"
              ? "var(--wn)"
              : /* 一般通知（已解除快照、已清除…）用藍色：以前是橘色，跟警告幾乎分不出來 */
                "var(--blue)";
          return (
            <div
              key={t.id}
              role="status"
              aria-live="polite"
              style={{
                pointerEvents: "auto",
                background: "var(--s1)",
                border: "1px solid var(--s3)",
                borderLeft: `3px solid ${borderCol}`,
                borderRadius: 10,
                padding: "12px 16px",
                boxShadow: "0 8px 30px rgba(0,0,0,.15)",
                display: "flex",
                alignItems: "center",
                gap: 10,
                animation: t.removing
                  ? "toastOut .3s ease forwards"
                  : "toastIn .3s ease",
                overflow: "hidden",
                position: "relative",
              }}
            >
              {t.type === "success" ? (
                <CheckCircle2 size={14} color="var(--up)" />
              ) : t.type === "error" ? (
                <AlertTriangle size={14} color="var(--dn)" />
              ) : t.type === "warning" ? (
                <AlertCircle size={14} color="var(--wn)" />
              ) : (
                <Info size={14} color="var(--blue)" />
              )}
              <span
                style={{
                  fontSize: 12,
                  fontWeight: 700,
                  color: "var(--t1)",
                  flex: 1,
                }}
              >
                {t.msg}
              </span>
              {t.action && (
                <button
                  onClick={() => {
                    t.action();
                    removeToast(t.id);
                  }}
                  style={{
                    border: `1px solid ${borderCol}`,
                    background: "var(--s2)",
                    color: borderCol,
                    borderRadius: 6,
                    padding: "4px 10px",
                    fontSize: 10,
                    fontWeight: 800,
                    cursor: "pointer",
                  }}
                >
                  {t.actionLabel || "復原"}
                </button>
              )}
              <button
                onClick={() => removeToast(t.id)}
                aria-label="關閉通知"
                style={{
                  border: "none",
                  background: "none",
                  color: "var(--t3)",
                  cursor: "pointer",
                  padding: 0,
                  width: 24,
                  height: 24,
                  flex: "0 0 auto",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ─── Error Boundary：單筆資料異常不至於整頁白屏 ────────────── */
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { err: null };
  }
  static getDerivedStateFromError(err) {
    return { err };
  }
  componentDidCatch(err, info) {
    console.error("[ErrorBoundary]", err, info);
  }
  render() {
    if (this.state.err) {
      /* inner＝只包主內容區：側欄（匯入／重置本期／備份）保持可用，
         使用者才有自救路徑，不會被一筆壞資料鎖死整頁 */
      if (this.props.inner) {
        return (
          <div
            style={{
              border: "1px solid #E4B8B8",
              background: "rgba(200,64,64,0.05)",
              borderRadius: 12,
              padding: 20,
              display: "flex",
              flexDirection: "column",
              gap: 10,
              color: "var(--t1)",
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 800 }}>
              ⚠️ 這個平台的畫面算不出來
            </div>
            <div style={{ fontSize: 12, color: "var(--t3)", lineHeight: 1.7 }}>
              資料仍在雲端與本機，沒有遺失。多半是某一筆訂單的欄位壞掉。
              可以先切到別的平台；要修這一期，到官網／蝦皮／門市頁用「重置本期」清掉再重新匯入（手機沒有這顆鈕，要用電腦）。
            </div>
            <div
              style={{
                fontSize: 11,
                color: "var(--t3)",
                fontFamily: "monospace",
                wordBreak: "break-all",
              }}
            >
              {String(this.state.err?.message || this.state.err)}
            </div>
            <div>
              <Btn onClick={() => this.setState({ err: null })}>重試</Btn>
            </div>
          </div>
        );
      }
      return (
        <div
          style={{
            minHeight: "100vh",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 14,
            background: "#F8F8F6",
            color: "#1A1A18",
            fontFamily: "'Inter','Noto Sans TC',sans-serif",
            padding: 24,
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 40 }}>⚠️</div>
          <div style={{ fontSize: 16, fontWeight: 800 }}>
            畫面發生錯誤，資料不受影響
          </div>
          <div
            style={{
              fontSize: 12,
              color: "#8E8E84",
              maxWidth: 480,
              lineHeight: 1.7,
              fontFamily: "monospace",
              wordBreak: "break-all",
            }}
          >
            {String(this.state.err?.message || this.state.err)}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => this.setState({ err: null })}
              style={{
                border: "1px solid #D8D8D2",
                background: "#FFFFFF",
                borderRadius: 8,
                padding: "8px 18px",
                fontSize: 12,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              重試
            </button>
            <button
              onClick={() => window.location.reload()}
              style={{
                border: "1px solid rgba(26,107,60,0.18)",
                background: "rgba(26,107,60,0.06)",
                color: "#1A6B3C",
                borderRadius: 8,
                padding: "8px 18px",
                fontSize: 12,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              重新整理頁面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <ProfitCenter />
    </ErrorBoundary>
  );
}
