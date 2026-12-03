/**
 * V2 财务第一档：进项票据归集 + 银行流水台账。
 *
 * 两条主线：
 * - 发票：上传 PDF → 落盘存证 → 纯文本抽取 + 正则启发式 → 人工核对补录
 * - 流水：手工 / CSV 粘贴导入 → 与发票按金额/日期/对手方粗匹配，只给建议不自动绑
 *
 * `/api/tools/finance` 前缀的权限闸门（finance.read / finance.manage）统一挂在
 * server-core.ts，这里不再逐个挂 enforceIamTenantPermission。
 */
import type { Express } from "express";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { canSeeOwner, requireAuth } from "../auth.js";
import {
  createFinanceInvoice,
  createBankTransaction,
  detachBankTransactionsFromInvoice,
  findBankTransaction,
  findFinanceInvoice,
  findFinanceInvoiceByNo,
  listBankTransactions,
  listFinanceInvoices,
  removeBankTransaction,
  removeFinanceInvoice,
  suggestInvoicesForTransaction,
  suggestTransactionsForInvoice,
  updateBankTransaction,
  updateFinanceInvoice,
  type BankTransactionRecord,
  type FinanceInvoiceRecord,
} from "../finance-repository.js";
import {
  FILE_MAX_BYTES,
  getFileRepository,
  LocalStorageDriver,
  sanitizeOriginalName,
  sniffFileType,
} from "../file-storage.js";
import { extractPdfText } from "../pdf-text.js";
import { asyncRoute } from "../server-core.js";
import type { SessionUser } from "../types.js";

const fileDriver = new LocalStorageDriver();

function newStorageKey(ext: string) {
  const now = new Date();
  return `files/default/${String(now.getFullYear()).slice(2)}/${String(now.getMonth() + 1).padStart(2, "0")}/${randomUUID()}.${ext}`;
}

// ---------------------------------------------------------------------------
// 可见性
// ---------------------------------------------------------------------------

/**
 * 列表查询不能直接按 ownerId 过滤（主管要看下属的），只能拉团队数据再逐条过 canSeeOwner。
 * 不给 teamId 时拿到的是全库数据，super_admin 才有意义，这里用 user.teamId 兜底。
 */
function visibleInvoices(user: SessionUser, rows: FinanceInvoiceRecord[]) {
  return rows.filter((row) => canSeeOwner(user, row.ownerId, row.teamId));
}

function visibleTransactions(user: SessionUser, rows: BankTransactionRecord[]) {
  return rows.filter((row) => canSeeOwner(user, row.ownerId, row.teamId));
}

async function loadVisibleInvoice(user: SessionUser, id: string) {
  const invoice = await findFinanceInvoice(id);
  if (!invoice || !canSeeOwner(user, invoice.ownerId, invoice.teamId)) return null;
  return invoice;
}

async function loadVisibleTransaction(user: SessionUser, id: string) {
  const transaction = await findBankTransaction(id);
  if (!transaction || !canSeeOwner(user, transaction.ownerId, transaction.teamId)) return null;
  return transaction;
}

// ---------------------------------------------------------------------------
// 金额 / 日期解析
// ---------------------------------------------------------------------------

/** 元 → 分。允许 "1,234.56"、"¥1234.56"、"1234.5" */
function centsOf(value: unknown): number | null {
  const text = String(value ?? "").replace(/[¥￥,\s]/gu, "");
  if (!text) return null;
  const num = Number(text);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

/** 各种日期写法收敛成 YYYY-MM-DD；认不出来就返回空串 */
function normalizeDate(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/u.exec(text);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const cn = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/u.exec(text);
  if (cn) return `${cn[1]}-${cn[2].padStart(2, "0")}-${cn[3].padStart(2, "0")}`;
  const slash = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})/u.exec(text);
  if (slash) return `${slash[1]}-${slash[2].padStart(2, "0")}-${slash[3].padStart(2, "0")}`;
  const compact = /^(\d{4})(\d{2})(\d{2})$/u.exec(text);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  return "";
}

function monthOf(value: unknown): string {
  const text = String(value ?? "").trim();
  return /^\d{4}-\d{2}$/u.test(text) ? text : "";
}

function currentMonth() {
  return new Date().toISOString().slice(0, 7);
}

// ---------------------------------------------------------------------------
// 发票文本启发式解析
//
// 电子发票的抽取文本没有固定版式，只能按标签近邻取。规则保守：宁可留空让人补，
// 也不要写错——发票号错一位比空着更难发现。
// ---------------------------------------------------------------------------

interface ParsedInvoice {
  invoiceNo: string;
  invoiceCode: string;
  invoiceType: string;
  sellerName: string;
  sellerTaxNo: string;
  buyerName: string;
  buyerTaxNo: string;
  amountCents: number | null;
  taxCents: number | null;
  totalCents: number | null;
  taxRate: number | null;
  currency: string;
  issueDate: string;
}

/** 标签后面紧跟的「值」：同一行剩余部分，最多取 60 字 */
function afterLabel(line: string, label: RegExp): string {
  const matched = label.exec(line);
  if (!matched) return "";
  const rest = line.slice(matched.index + matched[0].length).replace(/^[：:\s]+/u, "");
  return rest
    .split(/\s{2,}/u)[0]
    .trim()
    .slice(0, 60);
}

/** 名称类标签：取到下一个标签或行尾 */
function nameAfterLabel(line: string, label: RegExp): string {
  const matched = label.exec(line);
  if (!matched) return "";
  const rest = line.slice(matched.index + matched[0].length).replace(/^[：:\s]+/u, "");
  const cut = rest.split(/(?:纳税人识别号|统一社会信用代码|税号|地址|电话|开户行|账号|名称)/u)[0];
  return cut.trim().slice(0, 120);
}

const TAX_NO = /[0-9A-Z]{15,20}/u;

function parseInvoiceText(lines: string[]): ParsedInvoice {
  const joined = lines.join("\n");
  const result: ParsedInvoice = {
    invoiceNo: "",
    invoiceCode: "",
    invoiceType: "",
    sellerName: "",
    sellerTaxNo: "",
    buyerName: "",
    buyerTaxNo: "",
    amountCents: null,
    taxCents: null,
    totalCents: null,
    taxRate: null,
    currency: "CNY",
    issueDate: "",
  };

  // 发票代码 / 号码
  for (const line of lines) {
    if (!result.invoiceCode) {
      const code = afterLabel(line, /发票代码/u);
      if (/^\d{10,12}$/u.test(code)) result.invoiceCode = code;
    }
    if (!result.invoiceNo) {
      const no = afterLabel(line, /发票号码/u);
      if (/^\d{8,20}$/u.test(no)) result.invoiceNo = no;
    }
  }
  // 版式差异兜底：合并行里「发票代码：xxx 发票号码：yyy」
  if (!result.invoiceNo) {
    const matched = /发票号码[：:\s]*(\d{8,20})/u.exec(joined);
    if (matched) result.invoiceNo = matched[1];
  }
  if (!result.invoiceCode) {
    const matched = /发票代码[：:\s]*(\d{10,12})/u.exec(joined);
    if (matched) result.invoiceCode = matched[1];
  }

  // 发票类型：「电子发票（增值税专用发票）」「增值税普通发票」等
  const typeMatched =
    /(电子发票[（(][^）)]{0,20}[）)]|增值税[^，,\n]{0,10}发票|数电票|电子普通发票|电子专用发票)/u.exec(
      joined,
    );
  if (typeMatched) result.invoiceType = typeMatched[1].slice(0, 40);

  // 购销方：购买方段与销售方段各自取名称 + 税号
  const buyerIndex = lines.findIndex((line) => /购\s*买\s*方|购买方信息|购方名称/u.test(line));
  const sellerIndex = lines.findIndex((line) => /销\s*售\s*方|销售方信息|销方名称/u.test(line));
  const pickParty = (start: number, end: number) => {
    if (start < 0) return { name: "", taxNo: "" };
    const slice = lines.slice(start, end > start ? Math.min(end, start + 8) : start + 8);
    let name = "";
    let taxNo = "";
    for (const line of slice) {
      if (!name) name = nameAfterLabel(line, /名\s*称/u);
      if (!name) {
        const bare = afterLabel(line, /购\s*买\s*方|销\s*售\s*方/u);
        if (bare && !/名称|识别号|代码|地址|电话|开户/u.test(bare) && bare.length >= 2) name = bare;
      }
      if (!taxNo) {
        const explicit = afterLabel(line, /(?:纳税人识别号|统一社会信用代码|税号)/u);
        if (TAX_NO.test(explicit)) taxNo = TAX_NO.exec(explicit)![0];
        else if (TAX_NO.test(line)) taxNo = TAX_NO.exec(line)![0];
      }
    }
    return { name, taxNo };
  };
  const buyer = pickParty(buyerIndex, sellerIndex);
  const seller = pickParty(sellerIndex, -1);
  result.buyerName = buyer.name;
  result.buyerTaxNo = buyer.taxNo;
  result.sellerName = seller.name;
  result.sellerTaxNo = seller.taxNo;

  // 税率：13% / 6% / 3% / 1% / 0%
  const rateMatched = /(\d{1,2}(?:\.\d+)?)\s*%/u.exec(joined);
  if (rateMatched) {
    const rate = Number(rateMatched[1]) / 100;
    if (rate >= 0 && rate <= 1) result.taxRate = rate;
  }

  // 金额：价税合计 → 合计 → 不含税金额；标签后面第一个金额数字
  const moneyAfter = (label: RegExp) => {
    for (let i = 0; i < lines.length; i += 1) {
      if (!label.test(lines[i])) continue;
      for (let j = i; j < Math.min(i + 3, lines.length); j += 1) {
        const numbers = lines[j].match(/[¥￥]?\s*\d[\d,]*\.\d{2}|\d[\d,]{2,}/gu);
        if (!numbers) continue;
        for (const candidate of numbers) {
          const cents = centsOf(candidate);
          // 发票金额不会小到几毛钱，过滤掉税率、行号之类的噪声
          if (cents !== null && cents >= 100) return cents;
        }
      }
    }
    return null;
  };
  result.totalCents = moneyAfter(/价税合计|小写/u);
  result.amountCents = moneyAfter(/(?:合\s*计|金额)/u);
  result.taxCents = moneyAfter(/(?:税\s*额|税额)/u);
  if (result.taxCents === null && result.totalCents !== null && result.amountCents !== null) {
    result.taxCents = result.totalCents - result.amountCents;
  }
  if (result.amountCents === null && result.totalCents !== null && result.taxCents !== null) {
    result.amountCents = result.totalCents - result.taxCents;
  }

  // 开票日期
  const dateMatched = /开票日期[：:\s]*([0-9]{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2})/u.exec(
    joined,
  );
  if (dateMatched) result.issueDate = normalizeDate(dateMatched[1]);
  if (!result.issueDate) {
    const anyDate =
      /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/u.exec(joined) ||
      /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/u.exec(joined);
    if (anyDate) result.issueDate = normalizeDate(anyDate[0]);
  }

  return result;
}

/** 解析结果完整度：号码 + 价税合计 + 开票日期齐了才算完全解析成功 */
export function parseStatusOf(parsed: ParsedInvoice): "parsed" | "partial" {
  return parsed.invoiceNo && parsed.totalCents !== null && parsed.issueDate ? "parsed" : "partial";
}

// ---------------------------------------------------------------------------
// 入参 Schema
// ---------------------------------------------------------------------------

const centsSchema = z.number().int().min(0).max(1_000_000_000_000).optional();
const dateSchema = z.string().max(20).optional();
const textSchema = (max: number) => z.string().max(max).optional();

const invoiceBodySchema = z.object({
  invoiceNo: textSchema(40),
  invoiceCode: textSchema(40),
  invoiceType: textSchema(40),
  sellerName: textSchema(200),
  sellerTaxNo: textSchema(40),
  buyerName: textSchema(200),
  buyerTaxNo: textSchema(40),
  amountCents: centsSchema,
  taxCents: centsSchema,
  totalCents: centsSchema,
  taxRate: z.number().min(0).max(1).nullable().optional(),
  currency: textSchema(8),
  issueDate: dateSchema,
  note: textSchema(1000),
});

const invoicePatchSchema = invoiceBodySchema.partial().extend({
  parseStatus: z.enum(["parsed", "partial", "failed", "manual"]).optional(),
});

const transactionBodySchema = z.object({
  accountName: textSchema(200),
  transactionDate: dateSchema,
  direction: z.enum(["in", "out"]).optional(),
  amountCents: centsSchema,
  counterparty: textSchema(200),
  summary: textSchema(500),
  balanceCents: z.number().int().nullable().optional(),
  invoiceId: textSchema(64),
  matchStatus: z.enum(["matched", "suggested", "unmatched", "ignored"]).optional(),
  note: textSchema(1000),
});

const transactionPatchSchema = transactionBodySchema.partial();

/** 只把请求里真的出现的字段传给仓库，避免把没填的字段覆盖成空串 */
function definedOnly<T extends Record<string, unknown>>(input: T): Partial<T> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) output[key] = value;
  }
  return output as Partial<T>;
}

// ---------------------------------------------------------------------------
// CSV 解析（银行流水）
// ---------------------------------------------------------------------------

function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += char;
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === delimiter) {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

/** 表头别名：银行导出的列名千奇百怪，只认常见几种 */
const CSV_COLUMNS: Record<string, string[]> = {
  transactionDate: ["交易日期", "日期", "交易时间", "记账日期"],
  direction: ["收/支", "收支", "借贷标记", "方向", "交易方向"],
  amount: ["交易金额", "金额", "发生额"],
  income: ["收入", "收入金额", "贷方发生额"],
  expense: ["支出", "支出金额", "借方发生额"],
  counterparty: ["对方户名", "对方账户名", "交易对方", "对方名称", "付款方", "收款方"],
  summary: ["摘要", "备注", "交易备注", "用途"],
  balance: ["余额", "账户余额"],
  accountName: ["本方账号", "账号", "账户名称", "本方账户"],
};

/** 解析出来的流水行：字段全部必填（CSV 里已经兜底过），可直接喂给匹配函数 */
interface ParsedCsvRow {
  transactionDate: string;
  direction: "in" | "out";
  amountCents: number;
  counterparty: string;
  summary: string;
  balanceCents: number | null;
  accountName: string;
}

function parseBankCsv(text: string): { rows: ParsedCsvRow[]; skipped: number } {
  const lines = String(text || "")
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .filter((line) => line.trim());
  if (lines.length < 2) return { rows: [], skipped: 0 };
  const delimiter =
    (lines[0].match(/\t/gu)?.length || 0) > (lines[0].match(/,/gu)?.length || 0) ? "\t" : ",";
  const header = splitCsvLine(lines[0], delimiter).map((cell) => cell.replace(/["\s]/gu, ""));
  const indexOf = (field: string) => {
    for (const alias of CSV_COLUMNS[field] || []) {
      const index = header.findIndex((cell) => cell === alias.replace(/\s/gu, ""));
      if (index >= 0) return index;
    }
    return -1;
  };
  const indexes = {
    transactionDate: indexOf("transactionDate"),
    direction: indexOf("direction"),
    amount: indexOf("amount"),
    income: indexOf("income"),
    expense: indexOf("expense"),
    counterparty: indexOf("counterparty"),
    summary: indexOf("summary"),
    balance: indexOf("balance"),
    accountName: indexOf("accountName"),
  };
  const rows: ParsedCsvRow[] = [];
  let skipped = 0;
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line, delimiter);
    const pick = (index: number) => (index >= 0 ? String(cells[index] ?? "").trim() : "");
    const date = normalizeDate(pick(indexes.transactionDate));
    let direction: "in" | "out" = "in";
    let cents: number | null = null;
    const directionText = pick(indexes.direction);
    if (directionText) {
      if (/支|出|借/u.test(directionText)) direction = "out";
      else if (/收|入|贷/u.test(directionText)) direction = "in";
    }
    const signed = centsOf(pick(indexes.amount));
    if (signed !== null) {
      cents = Math.abs(signed);
      if (signed < 0) direction = "out";
    } else if (indexes.income >= 0 && pick(indexes.income)) {
      cents = centsOf(pick(indexes.income));
      direction = "in";
    } else if (indexes.expense >= 0 && pick(indexes.expense)) {
      cents = centsOf(pick(indexes.expense));
      direction = "out";
    }
    if (!date || cents === null || cents === 0) {
      skipped += 1;
      continue;
    }
    rows.push({
      transactionDate: date,
      direction,
      amountCents: cents,
      counterparty: pick(indexes.counterparty).slice(0, 200),
      summary: pick(indexes.summary).slice(0, 500),
      balanceCents: indexes.balance >= 0 ? centsOf(pick(indexes.balance)) : null,
      accountName: pick(indexes.accountName).slice(0, 200),
    });
  }
  return { rows, skipped };
}

// ---------------------------------------------------------------------------
// CSV 导出（月度票据包）
// ---------------------------------------------------------------------------

function csvCell(value: unknown) {
  const text = String(value ?? "");
  return /[",\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
}

function csvOf(header: string[], rows: unknown[][]) {
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n");
}

function yuan(cents: number) {
  return (Number(cents || 0) / 100).toFixed(2);
}

export function monthlySummary(
  invoices: FinanceInvoiceRecord[],
  transactions: BankTransactionRecord[],
) {
  const byRate: Record<string, { count: number; totalCents: number; taxCents: number }> = {};
  let totalCents = 0;
  let taxCents = 0;
  let amountCents = 0;
  for (const invoice of invoices) {
    totalCents += invoice.totalCents;
    taxCents += invoice.taxCents;
    amountCents += invoice.amountCents;
    const key = invoice.taxRate === null ? "unknown" : `${Math.round(invoice.taxRate * 100)}%`;
    const bucket = byRate[key] || { count: 0, totalCents: 0, taxCents: 0 };
    bucket.count += 1;
    bucket.totalCents += invoice.totalCents;
    bucket.taxCents += invoice.taxCents;
    byRate[key] = bucket;
  }
  let incomeCents = 0;
  let expenseCents = 0;
  for (const transaction of transactions) {
    if (transaction.direction === "in") incomeCents += transaction.amountCents;
    else expenseCents += transaction.amountCents;
  }
  const matched = transactions.filter((item) => item.matchStatus === "matched").length;
  return {
    invoiceCount: invoices.length,
    invoiceAmountCents: amountCents,
    invoiceTaxCents: taxCents,
    invoiceTotalCents: totalCents,
    byTaxRate: byRate,
    transactionCount: transactions.length,
    incomeCents,
    expenseCents,
    matchedCount: matched,
    unmatchedCount: transactions.length - matched,
    suggestedCount: transactions.filter((item) => item.matchStatus === "suggested").length,
  };
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

export function registerFinanceRoutes(app: Express) {
  // ---------------------------- 进项发票 ----------------------------

  app.get(
    "/api/tools/finance/invoices",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const month = monthOf(req.query.month);
      const keyword = String(req.query.keyword || "")
        .trim()
        .toLowerCase();
      const rows = visibleInvoices(
        user,
        await listFinanceInvoices({ teamId: user.teamId, month: month || undefined }),
      );
      const filtered = keyword
        ? rows.filter((row) =>
            [row.invoiceNo, row.invoiceCode, row.sellerName, row.buyerName, row.note].some(
              (field) =>
                String(field || "")
                  .toLowerCase()
                  .includes(keyword),
            ),
          )
        : rows;
      res.json({ invoices: filtered });
    }),
  );

  app.post(
    "/api/tools/finance/invoices",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const body = invoiceBodySchema.safeParse(req.body || {});
      if (!body.success) {
        res.status(400).json({ message: body.error.issues[0]?.message || "参数格式错误" });
        return;
      }
      const input = body.data;
      if (!input.invoiceNo && !input.totalCents) {
        res.status(400).json({ message: "发票号码和价税合计至少填一项" });
        return;
      }
      if (input.invoiceNo) {
        const existing = await findFinanceInvoiceByNo(user.id, input.invoiceNo);
        if (existing) {
          res.status(409).json({
            message: `该发票号已录入（${existing.issueDate || "无日期"}）`,
            invoice: existing,
          });
          return;
        }
      }
      const invoice = await createFinanceInvoice({
        ...definedOnly(input),
        issueDate: input.issueDate ? normalizeDate(input.issueDate) : "",
        teamId: user.teamId,
        ownerId: user.id,
        sourceType: "manual",
        parseStatus: "manual",
      });
      res.status(201).json({ invoice });
    }),
  );

  // PDF 上传：原始字节 + x-file-name 头，与 /api/files 一致的协议。
  // 顺序固定为「落盘 → 建文件行 → 建关联 → 解析 → 建票据」，任何一步失败都要回滚已落盘字节与已建行。
  app.post(
    "/api/tools/finance/invoices/import",
    requireAuth,
    express.raw({ type: "application/octet-stream", limit: FILE_MAX_BYTES }),
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!buffer.length) {
        res.status(400).json({ message: "文件内容为空，请重新选择" });
        return;
      }
      if (buffer.length > FILE_MAX_BYTES) {
        res.status(413).json({ message: "单个文件不能超过 100MB" });
        return;
      }
      let rawName = "";
      try {
        rawName = decodeURIComponent(String(req.headers["x-file-name"] || ""));
      } catch {
        res.status(400).json({ message: "文件名格式不正确" });
        return;
      }
      const originalName = sanitizeOriginalName(rawName);
      const sniffed = sniffFileType(buffer, originalName);
      if (!sniffed || sniffed.mime !== "application/pdf") {
        res.status(415).json({ message: "只支持 PDF 格式的进项发票" });
        return;
      }
      const repository = getFileRepository();
      if (!repository) {
        res.status(503).json({ message: "文件存储不可用" });
        return;
      }

      const key = newStorageKey(sniffed.ext);
      const sha256 = createHash("sha256").update(buffer).digest("hex");
      try {
        await fileDriver.put(key, buffer);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "ENOSPC" || code === "STORAGE_INCOMPLETE") {
          res.status(507).json({ message: "存储空间不足，文件未保存" });
          return;
        }
        throw error;
      }

      let fileId = "";
      let invoiceId = "";
      try {
        const file = await repository.createFile({
          key,
          sha256,
          size: buffer.length,
          mime: sniffed.mime,
          originalName,
          ownerId: user.id,
          teamId: user.teamId,
          quotaOwnerId: user.id,
          createdBy: user.id,
          remark: { contextType: "finance_invoice" },
        });
        fileId = file.id;
        await repository.addReference({
          fileId: file.id,
          entityType: "finance_invoice",
          entityId: file.id, // 先占位，票据创建后改成真实 id
          kind: "invoice_pdf",
          createdBy: user.id,
        });

        const lines = extractPdfText(buffer);
        const rawText = lines.join("\n").slice(0, 20000);
        const parsed = lines.length ? parseInvoiceText(lines) : null;
        if (parsed?.invoiceNo) {
          const duplicated = await findFinanceInvoiceByNo(user.id, parsed.invoiceNo);
          if (duplicated) {
            res.status(409).json({
              message: `该发票号已录入（${duplicated.issueDate || "无日期"}）`,
              invoice: duplicated,
            });
            return;
          }
        }
        const invoice = await createFinanceInvoice({
          teamId: user.teamId,
          ownerId: user.id,
          invoiceNo: parsed?.invoiceNo || "",
          invoiceCode: parsed?.invoiceCode || "",
          invoiceType: parsed?.invoiceType || "",
          sellerName: parsed?.sellerName || "",
          sellerTaxNo: parsed?.sellerTaxNo || "",
          buyerName: parsed?.buyerName || "",
          buyerTaxNo: parsed?.buyerTaxNo || "",
          amountCents: parsed?.amountCents ?? 0,
          taxCents: parsed?.taxCents ?? 0,
          totalCents: parsed?.totalCents ?? 0,
          taxRate: parsed?.taxRate ?? null,
          currency: parsed?.currency || "CNY",
          issueDate: parsed?.issueDate || "",
          fileId,
          fileName: originalName,
          sourceType: "pdf",
          parseStatus: parsed ? parseStatusOf(parsed) : "failed",
          rawText,
        });
        invoiceId = invoice.id;
        // 关联改指向真实票据 id，这样 fileReferenceOwners 才能把附件归属到票据 owner
        const references = await repository.listReferences(fileId);
        for (const reference of references) {
          if (reference.entityType === "finance_invoice" && reference.entityId !== invoiceId) {
            await repository.removeReference(reference.id);
            await repository.addReference({
              fileId,
              entityType: "finance_invoice",
              entityId: invoiceId,
              kind: "invoice_pdf",
              createdBy: user.id,
            });
          }
        }
        res.status(201).json({ invoice, parseStatus: invoice.parseStatus });
      } catch (error) {
        // 回滚：票据 → 附件引用 → 文件行 → 字节，顺序反过来，任一步失败都不再遮住原始错误
        if (invoiceId) await removeFinanceInvoice(invoiceId).catch(() => undefined);
        if (fileId) {
          await repository
            .removeReferencesForEntity("finance_invoice", fileId)
            .catch(() => undefined);
          await repository
            .removeReferencesForEntity("finance_invoice", invoiceId)
            .catch(() => undefined);
          await repository.deleteRow(fileId).catch(() => undefined);
        }
        await fileDriver.remove(key).catch(() => undefined);
        throw error;
      }
    }),
  );

  app.post(
    "/api/tools/finance/invoices/:id/reparse",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const invoice = await loadVisibleInvoice(user, req.params.id);
      if (!invoice) {
        res.status(404).json({ message: "票据不存在或无权访问" });
        return;
      }
      const repository = getFileRepository();
      if (!repository || !invoice.fileId) {
        res.status(400).json({ message: "该票据没有附件，无法重新解析" });
        return;
      }
      const file = await repository.findFile(invoice.fileId);
      if (!file) {
        res.status(404).json({ message: "附件已丢失" });
        return;
      }
      let buffer: Buffer;
      try {
        buffer = await fileDriver.read(file.key);
      } catch {
        res.status(410).json({ message: "附件本体已丢失，无法重新解析" });
        return;
      }
      const lines = extractPdfText(buffer);
      if (!lines.length) {
        await updateFinanceInvoice(invoice.id, { parseStatus: "failed" });
        res.status(422).json({ message: "该 PDF 没有可抽取的文本层（可能是扫描件），请手工补录" });
        return;
      }
      const parsed = parseInvoiceText(lines);
      const updated = await updateFinanceInvoice(invoice.id, {
        invoiceNo: parsed.invoiceNo || invoice.invoiceNo,
        invoiceCode: parsed.invoiceCode || invoice.invoiceCode,
        invoiceType: parsed.invoiceType || invoice.invoiceType,
        sellerName: parsed.sellerName || invoice.sellerName,
        sellerTaxNo: parsed.sellerTaxNo || invoice.sellerTaxNo,
        buyerName: parsed.buyerName || invoice.buyerName,
        buyerTaxNo: parsed.buyerTaxNo || invoice.buyerTaxNo,
        amountCents: parsed.amountCents ?? invoice.amountCents,
        taxCents: parsed.taxCents ?? invoice.taxCents,
        totalCents: parsed.totalCents ?? invoice.totalCents,
        taxRate: parsed.taxRate ?? invoice.taxRate,
        issueDate: parsed.issueDate || invoice.issueDate,
        rawText: lines.join("\n").slice(0, 20000),
        parseStatus: parseStatusOf(parsed),
      });
      res.json({ invoice: updated });
    }),
  );

  app.patch(
    "/api/tools/finance/invoices/:id",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const invoice = await loadVisibleInvoice(user, req.params.id);
      if (!invoice) {
        res.status(404).json({ message: "票据不存在或无权访问" });
        return;
      }
      const body = invoicePatchSchema.safeParse(req.body || {});
      if (!body.success) {
        res.status(400).json({ message: body.error.issues[0]?.message || "参数格式错误" });
        return;
      }
      const input = definedOnly(body.data);
      if (input.issueDate !== undefined) input.issueDate = normalizeDate(input.issueDate);
      const updated = await updateFinanceInvoice(invoice.id, input);
      res.json({ invoice: updated });
    }),
  );

  app.delete(
    "/api/tools/finance/invoices/:id",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const invoice = await loadVisibleInvoice(user, req.params.id);
      if (!invoice) {
        res.status(404).json({ message: "票据不存在或无权访问" });
        return;
      }
      await detachBankTransactionsFromInvoice(invoice.id);
      await removeFinanceInvoice(invoice.id);
      const repository = getFileRepository();
      if (repository && invoice.fileId) {
        await repository
          .removeReferencesForEntity("finance_invoice", invoice.id)
          .catch(() => undefined);
        // 附件进回收站而不是直接删：票据删错了还能从回收站找回原件
        await repository
          .recycle(invoice.fileId, user.id, `票据删除：${invoice.invoiceNo || invoice.id}`)
          .catch(() => undefined);
      }
      res.json({ ok: true });
    }),
  );

  // ---------------------------- 银行流水 ----------------------------

  app.get(
    "/api/tools/finance/transactions",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const month = monthOf(req.query.month);
      const rows = visibleTransactions(
        user,
        await listBankTransactions({ teamId: user.teamId, month: month || undefined }),
      );
      // 挂在发票页上的「疑似流水」：给每条未匹配流水算前 3 个候选发票
      const suggestions: Record<string, ReturnType<typeof suggestInvoicesForTransaction>> = {};
      const invoices = visibleInvoices(user, await listFinanceInvoices({ teamId: user.teamId }));
      for (const row of rows) {
        if (row.matchStatus !== "unmatched") continue;
        const matches = suggestInvoicesForTransaction(row, invoices, 3);
        if (matches.length) suggestions[row.id] = matches;
      }
      res.json({ transactions: rows, suggestions });
    }),
  );

  app.post(
    "/api/tools/finance/transactions",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const body = transactionBodySchema.safeParse(req.body || {});
      if (!body.success) {
        res.status(400).json({ message: body.error.issues[0]?.message || "参数格式错误" });
        return;
      }
      const input = body.data;
      if (!input.transactionDate || !input.amountCents) {
        res.status(400).json({ message: "交易日期和金额必填" });
        return;
      }
      if (input.invoiceId) {
        const invoice = await loadVisibleInvoice(user, input.invoiceId);
        if (!invoice) {
          res.status(404).json({ message: "关联的票据不存在或无权访问" });
          return;
        }
      }
      const transaction = await createBankTransaction({
        ...definedOnly(input),
        transactionDate: normalizeDate(input.transactionDate),
        teamId: user.teamId,
        ownerId: user.id,
        matchStatus: input.matchStatus || (input.invoiceId ? "matched" : "unmatched"),
      });
      res.status(201).json({ transaction });
    }),
  );

  app.post(
    "/api/tools/finance/transactions/import",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const body = z
        .object({
          csv: z.string().min(1).max(2_000_000),
          accountName: z.string().max(200).optional(),
          /** 导入后顺带跑一次粗匹配，把高分候选写成 suggested */
          autoSuggest: z.boolean().optional(),
        })
        .safeParse(req.body || {});
      if (!body.success) {
        res.status(400).json({ message: body.error.issues[0]?.message || "参数格式错误" });
        return;
      }
      const { rows, skipped } = parseBankCsv(body.data.csv);
      if (!rows.length) {
        res
          .status(400)
          .json({ message: "没有解析出有效流水，请检查表头是否包含「交易日期」「金额」" });
        return;
      }
      const invoices =
        body.data.autoSuggest === false
          ? []
          : visibleInvoices(user, await listFinanceInvoices({ teamId: user.teamId }));
      let suggested = 0;
      const created: BankTransactionRecord[] = [];
      for (const row of rows) {
        const [best] =
          body.data.autoSuggest === false ? [] : suggestInvoicesForTransaction(row, invoices, 1);
        if (best) suggested += 1;
        created.push(
          await createBankTransaction({
            ...row,
            accountName: row.accountName || body.data.accountName || "",
            teamId: user.teamId,
            ownerId: user.id,
            invoiceId: best?.invoiceId || "",
            matchStatus: best ? "suggested" : "unmatched",
          }),
        );
      }
      res.status(201).json({ imported: created.length, skipped, suggested, transactions: created });
    }),
  );

  app.patch(
    "/api/tools/finance/transactions/:id",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const transaction = await loadVisibleTransaction(user, req.params.id);
      if (!transaction) {
        res.status(404).json({ message: "流水不存在或无权访问" });
        return;
      }
      const body = transactionPatchSchema.safeParse(req.body || {});
      if (!body.success) {
        res.status(400).json({ message: body.error.issues[0]?.message || "参数格式错误" });
        return;
      }
      const input = definedOnly(body.data);
      if (input.transactionDate !== undefined)
        input.transactionDate = normalizeDate(input.transactionDate);
      if (input.invoiceId) {
        const invoice = await loadVisibleInvoice(user, input.invoiceId);
        if (!invoice) {
          res.status(404).json({ message: "关联的票据不存在或无权访问" });
          return;
        }
        if (input.matchStatus === undefined) input.matchStatus = "matched";
      }
      if (input.invoiceId === "") {
        input.matchStatus = input.matchStatus === "ignored" ? "ignored" : "unmatched";
      }
      const updated = await updateBankTransaction(transaction.id, input);
      res.json({ transaction: updated });
    }),
  );

  app.delete(
    "/api/tools/finance/transactions/:id",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const transaction = await loadVisibleTransaction(user, req.params.id);
      if (!transaction) {
        res.status(404).json({ message: "流水不存在或无权访问" });
        return;
      }
      await removeBankTransaction(transaction.id);
      res.json({ ok: true });
    }),
  );

  // ---------------------------- 月度汇总 / 导出 ----------------------------

  app.get(
    "/api/tools/finance/summary",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const month = monthOf(req.query.month) || currentMonth();
      const invoices = visibleInvoices(
        user,
        await listFinanceInvoices({ teamId: user.teamId, month }),
      );
      const transactions = visibleTransactions(
        user,
        await listBankTransactions({ teamId: user.teamId, month }),
      );
      // 发票页要看「这张票可能是哪笔流水付的」
      const invoiceMatches: Record<string, ReturnType<typeof suggestTransactionsForInvoice>> = {};
      for (const invoice of invoices) {
        const matches = suggestTransactionsForInvoice(invoice, transactions, 3);
        if (matches.length) invoiceMatches[invoice.id] = matches;
      }
      res.json({ month, summary: monthlySummary(invoices, transactions), invoiceMatches });
    }),
  );

  app.get(
    "/api/tools/finance/export",
    requireAuth,
    asyncRoute(async (req, res) => {
      const user = req.user!;
      const month = monthOf(req.query.month) || currentMonth();
      const format = String(req.query.format || "csv").toLowerCase();
      const invoices = visibleInvoices(
        user,
        await listFinanceInvoices({ teamId: user.teamId, month }),
      );
      const transactions = visibleTransactions(
        user,
        await listBankTransactions({ teamId: user.teamId, month }),
      );

      if (format === "json") {
        res.json({
          month,
          invoices,
          transactions,
          summary: monthlySummary(invoices, transactions),
        });
        return;
      }

      // 一张 CSV 分两段：票据在前、流水在后，中间空行分隔，Excel 打开一眼能分清
      const invoiceCsv = csvOf(
        [
          "开票日期",
          "发票号码",
          "发票代码",
          "类型",
          "销方名称",
          "销方税号",
          "购方名称",
          "购方税号",
          "金额(元)",
          "税额(元)",
          "价税合计(元)",
          "税率",
          "备注",
        ],
        invoices.map((invoice) => [
          invoice.issueDate,
          invoice.invoiceNo,
          invoice.invoiceCode,
          invoice.invoiceType,
          invoice.sellerName,
          invoice.sellerTaxNo,
          invoice.buyerName,
          invoice.buyerTaxNo,
          yuan(invoice.amountCents),
          yuan(invoice.taxCents),
          yuan(invoice.totalCents),
          invoice.taxRate === null ? "" : `${Math.round(invoice.taxRate * 10000) / 100}%`,
          invoice.note,
        ]),
      );
      const transactionCsv = csvOf(
        [
          "交易日期",
          "账户",
          "收/支",
          "金额(元)",
          "对方户名",
          "摘要",
          "余额(元)",
          "匹配状态",
          "关联票据",
          "备注",
        ],
        transactions.map((transaction) => [
          transaction.transactionDate,
          transaction.accountName,
          transaction.direction === "in" ? "收入" : "支出",
          yuan(transaction.amountCents),
          transaction.counterparty,
          transaction.summary,
          transaction.balanceCents === null ? "" : yuan(transaction.balanceCents),
          transaction.matchStatus,
          transaction.invoiceId,
          transaction.note,
        ]),
      );
      // BOM 头：Excel 直接双击打开时按 UTF-8 解码，否则中文全乱码
      const csv = `\uFEFF票据清单（${month}）\n${invoiceCsv}\n\n流水台账（${month}）\n${transactionCsv}\n`;
      const fileName = `财务票据包-${month}.csv`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="finance-${month}.csv"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      );
      res.send(csv);
    }),
  );
}
