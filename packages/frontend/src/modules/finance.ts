/**
 * 财务票据：进项发票归集 + 银行流水台账。
 *
 * 数据只在打开页面时按需拉取，缓存放在模块内局部变量里，不进 AppState。
 * 渲染与加载分离：renderFinance() 只画 + 绑事件，loadFinanceData() 拉数据后回调渲染。
 */
import { closeModal, confirmAction, openModal, state } from "../prototype-api";
import { badge, cookieValue, currencyAmount, escapeHtml, qs, qsa } from "./shared";
import { api, setButtonPending, toast } from "./ui";

// ---------------------------------------------------------------------------
// 前端类型（与后端 finance-repository.ts 对齐，金额一律为「分」）
// ---------------------------------------------------------------------------

interface FinanceInvoice {
  id: string;
  invoiceNo: string;
  invoiceCode: string;
  invoiceType: string;
  sellerName: string;
  sellerTaxNo: string;
  buyerName: string;
  buyerTaxNo: string;
  amountCents: number;
  taxCents: number;
  totalCents: number;
  taxRate: number | null;
  currency: string;
  issueDate: string;
  fileName: string;
  sourceType: "manual" | "upload";
  parseStatus: "manual" | "parsed" | "partial";
  rawText: string;
  note: string;
  createdAt: string;
}

interface BankTransaction {
  id: string;
  accountName: string;
  transactionDate: string;
  direction: "in" | "out";
  amountCents: number;
  counterparty: string;
  summary: string;
  balanceCents: number | null;
  invoiceId: string;
  matchStatus: "matched" | "suggested" | "unmatched" | "ignored";
  note: string;
}

interface BankMatchSuggestion {
  transactionId: string;
  invoiceId: string;
  score: number;
  reasons: string[];
}

interface FinanceSummary {
  invoiceCount: number;
  invoiceAmountCents: number;
  invoiceTaxCents: number;
  invoiceTotalCents: number;
  byTaxRate: Record<
    "13%" | "6%" | "unknown",
    { count: number; totalCents: number; taxCents: number }
  >;
  transactionCount: number;
  incomeCents: number;
  expenseCents: number;
  matchedCount: number;
  unmatchedCount: number;
  suggestedCount: number;
}

const parseStatusMeta: Record<string, { label: string; tone: "green" | "amber" | "gray" }> = {
  parsed: { label: "已解析", tone: "green" },
  partial: { label: "待核对", tone: "amber" },
  manual: { label: "手工录入", tone: "gray" },
};

const matchStatusMeta: Record<
  string,
  { label: string; tone: "green" | "amber" | "blue" | "gray" }
> = {
  matched: { label: "已关联", tone: "green" },
  suggested: { label: "待确认", tone: "amber" },
  unmatched: { label: "未关联", tone: "gray" },
  ignored: { label: "已忽略", tone: "blue" },
};

// ---------------------------------------------------------------------------
// 局部状态
// ---------------------------------------------------------------------------

let financeMonth = new Date().toISOString().slice(0, 7);
let financeKeyword = "";
let financeInvoices: FinanceInvoice[] = [];
let financeTransactions: BankTransaction[] = [];
let financeSummary: FinanceSummary | null = null;
/** invoiceId → 可关联的流水候选 */
let financeInvoiceMatches: Record<string, BankMatchSuggestion[]> = {};
let financeLoading = false;

/** 默认月份跟随当前自然月；切到该页面时才把旧数据清掉重拉 */
export function resetFinanceMonthIfNeeded() {
  if (!financeMonth) financeMonth = new Date().toISOString().slice(0, 7);
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 分 → 元文本（千分位 + 两位小数） */
function yuanText(cents: number | null, currency = "CNY") {
  return currencyAmount((cents ?? 0) / 100, currency);
}

function rateText(rate: number | null) {
  if (rate === null || rate === undefined) return "—";
  return `${Math.round(rate * 10000) / 100}%`;
}

function inputValue(value: string | number | null | undefined) {
  return value === null || value === undefined ? "" : escapeHtml(String(value));
}

/** 元字符串 → 分，非数字返回 null */
function centsFromInput(value: string | null | undefined) {
  const text = String(value ?? "").replace(/[¥￥,\s]/gu, "");
  if (!text) return null;
  const num = Number(text);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

/** 分 → 元字符串，用于回填输入框 */
function yuanInput(cents: number | null) {
  return cents === null ? "" : (cents / 100).toFixed(2);
}

function currentUserName() {
  return state.user?.name || "我";
}

// ---------------------------------------------------------------------------
// 渲染骨架（首次进入时整体写入容器，之后只更新分区）
// ---------------------------------------------------------------------------

function ensureFinanceShell() {
  const root = qs<HTMLElement>("#finance");
  if (!root || root.dataset.ready === "1") return root;
  root.innerHTML = `
    <div class="page-head">
      <div><h1>财务票据</h1></div>
      <div class="head-actions">
        <input id="financeMonthInput" type="month" aria-label="对账月份">
        <input id="financeKeywordInput" type="search" placeholder="发票号 / 公司名 / 备注" aria-label="关键字">
        <button class="btn" id="financeImportButton" data-permission="finance.manage">上传发票 PDF</button>
        <button class="btn" id="financeManualButton" data-permission="finance.manage">手工补录发票</button>
        <button class="btn primary" id="financeExportButton">导出月度票据包</button>
      </div>
    </div>
    <div id="financeSummaryCards" class="stat-grid"></div>
    <section class="panel">
      <div class="commission-section-head">
        <div><h2>进项发票</h2></div>
        <div class="head-actions">
          <button class="btn" id="financeTransactionImportButton" data-permission="finance.manage">导入银行流水</button>
          <button class="btn" id="financeTransactionManualButton" data-permission="finance.manage">手工新增流水</button>
        </div>
      </div>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead><tr><th>开票日期</th><th>发票号码</th><th>销方 / 购方</th><th>金额 / 税额 / 价税合计</th><th>税率</th><th>状态</th><th class="col-actions">操作</th></tr></thead>
          <tbody id="financeInvoiceRows"></tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="commission-section-head"><div><h2>银行流水</h2></div></div>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead><tr><th>交易日期</th><th>账户</th><th>收 / 支</th><th>金额</th><th>对方户名</th><th>摘要</th><th>匹配</th><th class="col-actions">操作</th></tr></thead>
          <tbody id="financeTransactionRows"></tbody>
        </table>
      </div>
    </section>
    <input id="financePdfInput" type="file" accept="application/pdf,.pdf" hidden>
  `;
  root.dataset.ready = "1";
  return root;
}

export function renderFinance() {
  resetFinanceMonthIfNeeded();
  const root = ensureFinanceShell();
  if (!root) return;

  const monthInput = qs<HTMLInputElement>("#financeMonthInput");
  if (monthInput) {
    monthInput.value = financeMonth;
    monthInput.onchange = () => {
      financeMonth = monthInput.value || new Date().toISOString().slice(0, 7);
      void loadFinanceData().then(() => renderFinance());
    };
  }
  const keywordInput = qs<HTMLInputElement>("#financeKeywordInput");
  if (keywordInput) {
    keywordInput.value = financeKeyword;
    keywordInput.onchange = () => {
      financeKeyword = keywordInput.value.trim();
      void loadFinanceData().then(() => renderFinance());
    };
  }

  const pdfInput = qs<HTMLInputElement>("#financePdfInput");
  qs<HTMLButtonElement>("#financeImportButton")?.addEventListener("click", () => pdfInput?.click());
  if (pdfInput) pdfInput.onchange = () => void uploadInvoicePdf(pdfInput);
  qs<HTMLButtonElement>("#financeManualButton")?.addEventListener("click", () =>
    openInvoiceModal(),
  );
  qs<HTMLButtonElement>("#financeExportButton")?.addEventListener(
    "click",
    () => void exportPackage(),
  );
  qs<HTMLButtonElement>("#financeTransactionImportButton")?.addEventListener("click", () =>
    openTransactionImportModal(),
  );
  qs<HTMLButtonElement>("#financeTransactionManualButton")?.addEventListener("click", () =>
    openTransactionModal(),
  );

  renderSummary();
  renderInvoices();
  renderTransactions();
}

function renderSummary() {
  const host = qs<HTMLElement>("#financeSummaryCards");
  if (!host) return;
  const summary = financeSummary;
  if (!summary) {
    host.innerHTML = `<div class="stat-card"><div class="stat-body"><b>—</b><span>汇总加载中</span></div></div>`;
    return;
  }
  const rateCards = (["13%", "6%", "unknown"] as const)
    .map((key) => {
      const item = summary.byTaxRate[key];
      const label = key === "unknown" ? "其他税率" : `${key} 税率`;
      return `<div class="stat-card"><div class="stat-body"><b>${yuanText(item.totalCents)}</b><span>${label} · ${item.count} 张</span></div></div>`;
    })
    .join("");
  host.innerHTML = [
    `<div class="stat-card"><div class="stat-body"><b>${summary.invoiceCount}</b><span>本月发票张数</span></div></div>`,
    `<div class="stat-card"><div class="stat-body"><b>${yuanText(summary.invoiceTotalCents)}</b><span>价税合计</span></div></div>`,
    `<div class="stat-card"><div class="stat-body"><b>${yuanText(summary.invoiceTaxCents)}</b><span>可抵扣税额</span></div></div>`,
    `<div class="stat-card"><div class="stat-body"><b>${yuanText(summary.incomeCents)} / ${yuanText(summary.expenseCents)}</b><span>流水 收入 / 支出</span></div></div>`,
    `<div class="stat-card"><div class="stat-body"><b>${summary.matchedCount} / ${summary.unmatchedCount}</b><span>流水 已匹配 / 未匹配</span></div></div>`,
    rateCards,
  ].join("");
}

function renderInvoices() {
  const tbody = qs<HTMLElement>("#financeInvoiceRows");
  if (!tbody) return;
  if (!financeInvoices.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">${financeLoading ? "加载中…" : "本月还没有发票，上传 PDF 或手工补录"}</td></tr>`;
    return;
  }
  tbody.innerHTML = financeInvoices
    .map((invoice) => {
      const status = parseStatusMeta[invoice.parseStatus] || parseStatusMeta.manual;
      const candidates = financeInvoiceMatches[invoice.id] || [];
      const suggestion = candidates.length
        ? `<div style="margin-top:4px;font-size:12px;color:var(--muted)">可关联流水 ${candidates.length} 笔：「${escapeHtml(candidates[0].reasons.join("、"))}」</div>`
        : "";
      return `
        <tr>
          <td>${inputValue(invoice.issueDate) || "—"}</td>
          <td>${inputValue(invoice.invoiceNo) || `<span style="color:var(--muted)">未识别</span>`}${invoice.invoiceCode ? `<div style="font-size:12px;color:var(--muted)">代码 ${inputValue(invoice.invoiceCode)}</div>` : ""}</td>
          <td>${inputValue(invoice.sellerName) || "—"}<div style="font-size:12px;color:var(--muted)">购方 ${inputValue(invoice.buyerName) || "—"}</div></td>
          <td>${yuanText(invoice.totalCents, invoice.currency)}<div style="font-size:12px;color:var(--muted)">${yuanText(invoice.amountCents, invoice.currency)} + 税 ${yuanText(invoice.taxCents, invoice.currency)}</div></td>
          <td>${rateText(invoice.taxRate)}</td>
          <td>${badge(status.label, status.tone)}${suggestion}</td>
          <td class="col-actions">
            <button class="btn ghost" data-invoice-edit="${escapeHtml(invoice.id)}">编辑</button>
            ${invoice.sourceType === "upload" ? `<button class="btn ghost" data-invoice-reparse="${escapeHtml(invoice.id)}">重新解析</button>` : ""}
            <button class="btn ghost danger" data-invoice-delete="${escapeHtml(invoice.id)}">删除</button>
          </td>
        </tr>`;
    })
    .join("");

  qsa<HTMLButtonElement>("[data-invoice-edit]", tbody).forEach((button) => {
    button.onclick = () => {
      const invoice = financeInvoices.find((row) => row.id === button.dataset.invoiceEdit);
      if (invoice) openInvoiceModal(invoice);
    };
  });
  qsa<HTMLButtonElement>("[data-invoice-reparse]", tbody).forEach((button) => {
    button.onclick = () => void reparseInvoice(button);
  });
  qsa<HTMLButtonElement>("[data-invoice-delete]", tbody).forEach((button) => {
    button.onclick = () => void deleteInvoice(button);
  });
}

/** 发票下拉选项，供流水关联用 */
function invoiceOptions(selectedId: string, monthOnly: boolean) {
  const list = monthOnly
    ? financeInvoices.filter((invoice) => invoice.issueDate.startsWith(financeMonth))
    : financeInvoices;
  const options = [`<option value="">不关联</option>`];
  for (const invoice of list) {
    const label = [
      invoice.issueDate,
      invoice.invoiceNo || "无票号",
      invoice.sellerName || "未识别销方",
      yuanText(invoice.totalCents),
    ]
      .filter(Boolean)
      .join(" · ");
    options.push(
      `<option value="${escapeHtml(invoice.id)}"${invoice.id === selectedId ? " selected" : ""}>${escapeHtml(label)}</option>`,
    );
  }
  return options.join("");
}

function renderTransactions() {
  const tbody = qs<HTMLElement>("#financeTransactionRows");
  if (!tbody) return;
  if (!financeTransactions.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">${financeLoading ? "加载中…" : "本月还没有流水，可从银行导出 CSV 后粘贴导入"}</td></tr>`;
    return;
  }
  tbody.innerHTML = financeTransactions
    .map((transaction) => {
      const status = matchStatusMeta[transaction.matchStatus] || matchStatusMeta.unmatched;
      const amount = yuanText(transaction.amountCents);
      const suggestion =
        transaction.matchStatus === "suggested"
          ? `<div style="font-size:12px;color:var(--muted)">建议关联：${escapeHtml(transaction.note || "见右列候选项")}</div>`
          : "";
      return `
        <tr>
          <td>${inputValue(transaction.transactionDate) || "—"}</td>
          <td>${inputValue(transaction.accountName) || "—"}</td>
          <td>${transaction.direction === "in" ? badge("收", "green") : badge("支", "red")}</td>
          <td style="color:${transaction.direction === "in" ? "var(--green)" : "var(--rose)"}">${transaction.direction === "in" ? "+" : "-"}${amount}</td>
          <td>${inputValue(transaction.counterparty) || "—"}</td>
          <td>${inputValue(transaction.summary)}${suggestion}</td>
          <td>${renderMatchCell(transaction, status)}</td>
          <td class="col-actions">
            <button class="btn ghost" data-transaction-link="${escapeHtml(transaction.id)}">关联</button>
            ${transaction.matchStatus !== "ignored" ? `<button class="btn ghost" data-transaction-ignore="${escapeHtml(transaction.id)}">忽略</button>` : ""}
            <button class="btn ghost" data-transaction-edit="${escapeHtml(transaction.id)}">编辑</button>
            <button class="btn ghost danger" data-transaction-delete="${escapeHtml(transaction.id)}">删除</button>
          </td>
        </tr>`;
    })
    .join("");

  qsa<HTMLButtonElement>("[data-transaction-link]", tbody).forEach((button) => {
    button.onclick = () => {
      const transaction = financeTransactions.find(
        (row) => row.id === button.dataset.transactionLink,
      );
      if (transaction) openLinkModal(transaction);
    };
  });
  qsa<HTMLButtonElement>("[data-transaction-ignore]", tbody).forEach((button) => {
    button.onclick = () => void ignoreTransaction(button);
  });
  qsa<HTMLButtonElement>("[data-transaction-edit]", tbody).forEach((button) => {
    button.onclick = () => {
      const transaction = financeTransactions.find(
        (row) => row.id === button.dataset.transactionEdit,
      );
      if (transaction) openTransactionModal(transaction);
    };
  });
  qsa<HTMLButtonElement>("[data-transaction-delete]", tbody).forEach((button) => {
    button.onclick = () => void deleteTransaction(button);
  });
}

function renderMatchCell(
  transaction: BankTransaction,
  status: { label: string; tone: "green" | "amber" | "blue" | "gray" },
) {
  if (transaction.matchStatus === "matched" && transaction.invoiceId) {
    const invoice = financeInvoices.find((row) => row.id === transaction.invoiceId);
    const label = invoice
      ? `${invoice.invoiceNo || "无票号"} · ${yuanText(invoice.totalCents)}`
      : "已关联";
    return `${badge(status.label, status.tone)}<div style="font-size:12px;color:var(--muted)">${escapeHtml(label)}</div>`;
  }
  return badge(status.label, status.tone);
}

// ---------------------------------------------------------------------------
// 数据加载
// ---------------------------------------------------------------------------

interface InvoiceListResponse {
  invoices: FinanceInvoice[];
}
interface TransactionListResponse {
  transactions: BankTransaction[];
}
interface SummaryResponse {
  summary: FinanceSummary;
  invoiceMatches: Record<string, BankMatchSuggestion[]>;
}

export async function loadFinanceData() {
  if (financeLoading) return;
  financeLoading = true;
  try {
    const monthQuery = `month=${encodeURIComponent(financeMonth)}`;
    const keywordQuery = financeKeyword ? `&keyword=${encodeURIComponent(financeKeyword)}` : "";
    const [invoiceData, transactionData, summaryData] = await Promise.all([
      api<InvoiceListResponse>(`/api/tools/finance/invoices?${monthQuery}${keywordQuery}`),
      api<TransactionListResponse>(`/api/tools/finance/transactions?${monthQuery}`),
      api<SummaryResponse>(`/api/tools/finance/summary?${monthQuery}`),
    ]);
    financeInvoices = invoiceData.invoices || [];
    financeTransactions = transactionData.transactions || [];
    financeSummary = summaryData.summary || null;
    financeInvoiceMatches = summaryData.invoiceMatches || {};
  } catch (error) {
    toast(error instanceof Error ? error.message : "财务数据加载失败", "error");
  } finally {
    financeLoading = false;
  }
}

/** 单条操作后重新拉数据并重绘 */
async function refreshAll() {
  await loadFinanceData();
  renderFinance();
}

// ---------------------------------------------------------------------------
// 发票操作
// ---------------------------------------------------------------------------

async function uploadInvoicePdf(input: HTMLInputElement) {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (!/\.pdf$/iu.test(file.name) && file.type !== "application/pdf") {
    toast("只支持 PDF 发票文件", "error");
    return;
  }
  const button = qs<HTMLButtonElement>("#financeImportButton");
  setButtonPending(button, true, "上传发票 PDF", "解析中…");
  try {
    // api() 默认带 content-type: application/json，二进制上传必须自己拼 fetch
    const csrfToken = cookieValue("gj_csrf");
    const response = await fetch("/api/tools/finance/invoices/import", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(file.name),
        ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
      },
      body: await file.arrayBuffer(),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({ message: "上传失败" }));
      throw new Error(body.message || "上传失败");
    }
    const result = (await response.json()) as { invoice: FinanceInvoice };
    toast(
      result.invoice.parseStatus === "parsed" ? "发票已识别" : "发票已上传，请核对识别结果",
      "ok",
    );
    await refreshAll();
    if (result.invoice.parseStatus !== "parsed") openInvoiceModal(result.invoice);
  } catch (error) {
    toast(error instanceof Error ? error.message : "上传失败", "error");
  } finally {
    setButtonPending(button, false, "上传发票 PDF", "解析中…");
  }
}

function openInvoiceModal(invoice?: FinanceInvoice) {
  const isEdit = Boolean(invoice);
  const body = `
    <div class="form-grid">
      <label class="form-field"><span>发票号码</span><input name="invoiceNo" value="${inputValue(invoice?.invoiceNo)}" maxlength="40"></label>
      <label class="form-field"><span>发票代码</span><input name="invoiceCode" value="${inputValue(invoice?.invoiceCode)}" maxlength="40"></label>
      <label class="form-field"><span>发票类型</span><input name="invoiceType" value="${inputValue(invoice?.invoiceType)}" maxlength="40"></label>
      <label class="form-field"><span>开票日期</span><input name="issueDate" type="date" value="${inputValue(invoice?.issueDate)}"></label>
      <label class="form-field"><span>销方名称</span><input name="sellerName" value="${inputValue(invoice?.sellerName)}" maxlength="200"></label>
      <label class="form-field"><span>销方税号</span><input name="sellerTaxNo" value="${inputValue(invoice?.sellerTaxNo)}" maxlength="40"></label>
      <label class="form-field"><span>购方名称</span><input name="buyerName" value="${inputValue(invoice?.buyerName)}" maxlength="200"></label>
      <label class="form-field"><span>购方税号</span><input name="buyerTaxNo" value="${inputValue(invoice?.buyerTaxNo)}" maxlength="40"></label>
      <label class="form-field"><span>不含税金额（元）</span><input name="amount" inputmode="decimal" value="${yuanInput(invoice?.amountCents ?? null)}"></label>
      <label class="form-field"><span>税额（元）</span><input name="tax" inputmode="decimal" value="${yuanInput(invoice?.taxCents ?? null)}"></label>
      <label class="form-field"><span>价税合计（元）</span><input name="total" inputmode="decimal" value="${yuanInput(invoice?.totalCents ?? null)}"></label>
      <label class="form-field"><span>税率（%，如 13）</span><input name="taxRate" inputmode="decimal" value="${invoice?.taxRate === null || invoice?.taxRate === undefined ? "" : (invoice.taxRate * 100).toString()}"></label>
      <label class="form-field full"><span>备注</span><textarea name="note" rows="2" maxlength="1000">${inputValue(invoice?.note)}</textarea></label>
      ${invoice?.rawText ? `<label class="form-field full"><span>解析原文（只读）</span><textarea rows="4" readonly>${escapeHtml(invoice.rawText.slice(0, 2000))}</textarea></label>` : ""}
    </div>`;
  const foot = `
    <button class="btn" type="button" data-modal-cancel>取消</button>
    <button class="btn primary" type="button" id="financeInvoiceSave">${isEdit ? "保存" : "补录"}</button>`;
  openModal(isEdit ? "编辑发票" : "手工补录发票", body, foot, { modalClass: "modal-wide" });

  const saveButton = qs<HTMLButtonElement>("#financeInvoiceSave");
  if (!saveButton) return;
  saveButton.onclick = async () => {
    const field = (name: string) =>
      qs<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)?.value.trim() || "";
    const totalCents = centsFromInput(field("total"));
    const amountCents = centsFromInput(field("amount"));
    const taxInput = centsFromInput(field("tax"));
    const taxRateText = field("taxRate");
    const taxRate = taxRateText ? Number(taxRateText) / 100 : null;
    if (!isEdit && !field("invoiceNo") && totalCents === null) {
      toast("发票号码和价税合计至少填一项", "error");
      return;
    }
    if (!isEdit && totalCents === null) {
      toast("请填写价税合计", "error");
      return;
    }
    if (taxRate !== null && (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1)) {
      toast("税率应在 0–100 之间", "error");
      return;
    }
    const taxCents =
      taxInput !== null
        ? taxInput
        : totalCents !== null && amountCents !== null
          ? totalCents - amountCents
          : null;
    const payload = {
      invoiceNo: field("invoiceNo"),
      invoiceCode: field("invoiceCode"),
      invoiceType: field("invoiceType"),
      issueDate: field("issueDate"),
      sellerName: field("sellerName"),
      sellerTaxNo: field("sellerTaxNo"),
      buyerName: field("buyerName"),
      buyerTaxNo: field("buyerTaxNo"),
      amountCents: amountCents ?? 0,
      taxCents: taxCents ?? 0,
      totalCents: totalCents ?? 0,
      taxRate,
      note: field("note"),
    };
    setButtonPending(saveButton, true, isEdit ? "保存" : "补录", "保存中…");
    try {
      if (isEdit && invoice) {
        await api(`/api/tools/finance/invoices/${encodeURIComponent(invoice.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
      } else {
        await api("/api/tools/finance/invoices", { method: "POST", body: JSON.stringify(payload) });
      }
      closeModal();
      toast(isEdit ? "发票已保存" : "发票已补录", "ok");
      await refreshAll();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存失败", "error");
      setButtonPending(saveButton, false, isEdit ? "保存" : "补录", "保存中…");
    }
  };
}

async function reparseInvoice(button: HTMLButtonElement) {
  const id = button.dataset.invoiceReparse;
  if (!id) return;
  setButtonPending(button, true, "重新解析", "解析中…");
  try {
    await api(`/api/tools/finance/invoices/${encodeURIComponent(id)}/reparse`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    toast("已重新解析", "ok");
    await refreshAll();
  } catch (error) {
    toast(error instanceof Error ? error.message : "重新解析失败", "error");
    setButtonPending(button, false, "重新解析", "解析中…");
  }
}

async function deleteInvoice(button: HTMLButtonElement) {
  const id = button.dataset.invoiceDelete;
  if (!id) return;
  const ok = await confirmAction({
    title: "删除发票",
    message: "删除后该发票及其解析结果不可恢复，已关联的流水会自动解除关联。",
    confirmLabel: "删除",
    tone: "danger",
  });
  if (!ok) return;
  try {
    await api(`/api/tools/finance/invoices/${encodeURIComponent(id)}`, { method: "DELETE" });
    toast("发票已删除", "ok");
    await refreshAll();
  } catch (error) {
    toast(error instanceof Error ? error.message : "删除失败", "error");
  }
}

// ---------------------------------------------------------------------------
// 流水操作
// ---------------------------------------------------------------------------

function openLinkModal(transaction: BankTransaction) {
  const candidates = financeInvoiceMatches[transaction.id] || [];
  const candidateHtml = candidates.length
    ? `<div class="form-field full"><span>系统建议</span><div>${candidates
        .map((item) => {
          const invoice = financeInvoices.find((row) => row.id === item.invoiceId);
          if (!invoice) return "";
          return `<div style="margin-bottom:6px"><button class="btn ghost" type="button" data-link-suggest="${escapeHtml(item.invoiceId)}">${escapeHtml(`${invoice.issueDate} · ${invoice.invoiceNo || "无票号"} · ${yuanText(invoice.totalCents)}`)}</button><div style="font-size:12px;color:var(--muted)">${escapeHtml(item.reasons.join("、"))}</div></div>`;
        })
        .join("")}</div></div>`
    : "";
  const body = `
    <div class="form-grid">
      <label class="form-field full"><span>关联发票</span><select name="invoiceId">${invoiceOptions(transaction.invoiceId, false)}</select></label>
      ${candidateHtml}
    </div>`;
  const foot = `<button class="btn" type="button" data-modal-cancel>取消</button><button class="btn primary" type="button" id="financeLinkSave">关联</button>`;
  openModal("关联发票", body, foot, { description: "系统建议只是粗匹配结果，请核对后再确认。" });

  qsa<HTMLButtonElement>("[data-link-suggest]").forEach((button) => {
    button.onclick = () => {
      const select = qs<HTMLSelectElement>('[name="invoiceId"]');
      if (select) select.value = button.dataset.linkSuggest || "";
    };
  });
  const saveButton = qs<HTMLButtonElement>("#financeLinkSave");
  if (!saveButton) return;
  saveButton.onclick = async () => {
    const invoiceId = qs<HTMLSelectElement>('[name="invoiceId"]')?.value || "";
    setButtonPending(saveButton, true, "关联", "保存中…");
    try {
      await api(`/api/tools/finance/transactions/${encodeURIComponent(transaction.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ invoiceId }),
      });
      closeModal();
      toast(invoiceId ? "已关联发票" : "已解除关联", "ok");
      await refreshAll();
    } catch (error) {
      toast(error instanceof Error ? error.message : "操作失败", "error");
      setButtonPending(saveButton, false, "关联", "保存中…");
    }
  };
}

async function ignoreTransaction(button: HTMLButtonElement) {
  const id = button.dataset.transactionIgnore;
  if (!id) return;
  try {
    await api(`/api/tools/finance/transactions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ invoiceId: "", matchStatus: "ignored" }),
    });
    toast("已忽略该流水", "ok");
    await refreshAll();
  } catch (error) {
    toast(error instanceof Error ? error.message : "操作失败", "error");
  }
}

async function deleteTransaction(button: HTMLButtonElement) {
  const id = button.dataset.transactionDelete;
  if (!id) return;
  const ok = await confirmAction({
    title: "删除流水",
    message: "删除后不可恢复。",
    confirmLabel: "删除",
    tone: "danger",
  });
  if (!ok) return;
  try {
    await api(`/api/tools/finance/transactions/${encodeURIComponent(id)}`, { method: "DELETE" });
    toast("流水已删除", "ok");
    await refreshAll();
  } catch (error) {
    toast(error instanceof Error ? error.message : "删除失败", "error");
  }
}

function transactionFormFields(transaction?: BankTransaction) {
  return `
    <div class="form-grid">
      <label class="form-field"><span>交易日期</span><input name="transactionDate" type="date" value="${inputValue(transaction?.transactionDate) || `${financeMonth}-01`}"></label>
      <label class="form-field"><span>账户名称</span><input name="accountName" value="${inputValue(transaction?.accountName)}"></label>
      <label class="form-field"><span>收 / 支</span><select name="direction"><option value="out"${transaction?.direction !== "in" ? " selected" : ""}>支出</option><option value="in"${transaction?.direction === "in" ? " selected" : ""}>收入</option></select></label>
      <label class="form-field"><span>金额（元）</span><input name="amount" inputmode="decimal" value="${yuanInput(transaction?.amountCents ?? null)}"></label>
      <label class="form-field"><span>对方户名</span><input name="counterparty" value="${inputValue(transaction?.counterparty)}"></label>
      <label class="form-field"><span>摘要</span><input name="summary" value="${inputValue(transaction?.summary)}" maxlength="500"></label>
      <label class="form-field"><span>余额（元，可空）</span><input name="balance" inputmode="decimal" value="${yuanInput(transaction?.balanceCents ?? null)}"></label>
      <label class="form-field full"><span>备注</span><input name="note" value="${inputValue(transaction?.note)}" maxlength="1000"></label>
    </div>`;
}

function readTransactionForm() {
  const field = (name: string) =>
    qs<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)?.value.trim() || "";
  const amountCents = centsFromInput(field("amount"));
  if (amountCents === null || amountCents <= 0) {
    toast("请填写正确的金额", "error");
    return null;
  }
  const direction = field("direction") === "in" ? "in" : "out";
  return {
    transactionDate: field("transactionDate") || `${financeMonth}-01`,
    accountName: field("accountName"),
    direction,
    amountCents,
    counterparty: field("counterparty"),
    summary: field("summary"),
    balanceCents: centsFromInput(field("balance")),
    note: field("note"),
  };
}

function openTransactionModal(transaction?: BankTransaction) {
  const isEdit = Boolean(transaction);
  const foot = `<button class="btn" type="button" data-modal-cancel>取消</button><button class="btn primary" type="button" id="financeTransactionSave">${isEdit ? "保存" : "新增"}</button>`;
  openModal(
    isEdit ? "编辑流水" : `手工新增流水 · ${currentUserName()}`,
    transactionFormFields(transaction),
    foot,
    { modalClass: "modal-wide" },
  );
  const saveButton = qs<HTMLButtonElement>("#financeTransactionSave");
  if (!saveButton) return;
  saveButton.onclick = async () => {
    const payload = readTransactionForm();
    if (!payload) return;
    setButtonPending(saveButton, true, isEdit ? "保存" : "新增", "保存中…");
    try {
      if (isEdit && transaction) {
        await api(`/api/tools/finance/transactions/${encodeURIComponent(transaction.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
      } else {
        await api("/api/tools/finance/transactions", {
          method: "POST",
          body: JSON.stringify(payload),
        });
      }
      closeModal();
      toast(isEdit ? "流水已保存" : "流水已新增", "ok");
      await refreshAll();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存失败", "error");
      setButtonPending(saveButton, false, isEdit ? "保存" : "新增", "保存中…");
    }
  };
}

function openTransactionImportModal() {
  const body = `
    <div class="form-grid">
      <label class="form-field"><span>账户名称</span><input name="accountName" placeholder="如：招商银行 6225*1234"></label>
      <label class="form-field"><span>自动匹配</span><select name="autoSuggest"><option value="1" selected>是（只给建议，不自动绑定）</option><option value="0">否</option></select></label>
      <label class="form-field full"><span>CSV 内容</span><textarea name="csv" rows="10" placeholder="交易日期,收支,金额,对方户名,摘要,余额&#10;2026-12-01,支出,1130.00,深圳市税务局,增值税,100000.00"></textarea></label>
    </div>
    <p style="font-size:12px;color:var(--muted);margin:0">支持表头包含「交易日期 / 日期」「收入 / 支出 / 收支」「金额 / 发生额」「对方户名 / 对方户名」「摘要 / 用途」「余额」等常见列名，按主体文字自动匹配列。</p>`;
  const foot = `<button class="btn" type="button" data-modal-cancel>取消</button><button class="btn primary" type="button" id="financeTransactionImport">导入</button>`;
  openModal("导入银行流水", body, foot, {
    modalClass: "modal-wide",
    description: "从网银导出 CSV 后，把内容整段粘贴进来。",
  });
  const saveButton = qs<HTMLButtonElement>("#financeTransactionImport");
  if (!saveButton) return;
  saveButton.onclick = async () => {
    const csv = qs<HTMLTextAreaElement>('[name="csv"]')?.value.trim() || "";
    if (!csv) {
      toast("请先粘贴 CSV 内容", "error");
      return;
    }
    const accountName = qs<HTMLInputElement>('[name="accountName"]')?.value.trim() || "";
    const autoSuggest = qs<HTMLSelectElement>('[name="autoSuggest"]')?.value !== "0";
    setButtonPending(saveButton, true, "导入", "导入中…");
    try {
      const result = await api<{ imported: number; skipped: number; suggested: number }>(
        "/api/tools/finance/transactions/import",
        {
          method: "POST",
          body: JSON.stringify({ csv, accountName, autoSuggest }),
        },
      );
      closeModal();
      toast(
        `已导入 ${result.imported} 笔，跳过 ${result.skipped} 笔，${result.suggested} 笔有待确认的关联建议`,
        "ok",
      );
      await refreshAll();
    } catch (error) {
      toast(error instanceof Error ? error.message : "导入失败", "error");
      setButtonPending(saveButton, false, "导入", "导入中…");
    }
  };
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

async function exportPackage() {
  const button = qs<HTMLButtonElement>("#financeExportButton");
  setButtonPending(button, true, "导出月度票据包", "导出中…");
  try {
    const response = await fetch(
      `/api/tools/finance/export?month=${encodeURIComponent(financeMonth)}&format=csv`,
      {
        credentials: "same-origin",
      },
    );
    if (!response.ok) throw new Error("导出失败");
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `财务票据包-${financeMonth}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(`已导出 ${financeMonth} 票据包`, "ok");
  } catch (error) {
    toast(error instanceof Error ? error.message : "导出失败", "error");
  } finally {
    setButtonPending(button, false, "导出月度票据包", "导出中…");
  }
}
