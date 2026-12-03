import type { Pool } from "mysql2/promise";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// V2 财务第一档：进项票据归集 + 银行流水台账。
//
// 两张独立小表，仍走「模块级仓库 + 独立池」，不进 persistAll 全表重写体系：
//   finance_invoices       进项发票（PDF 解析结果或手工录入）
//   bank_transactions      银行流水（手工 / CSV 粘贴导入）
//
// 发票附件本体仍走 file_references / getFileRepository()，本表只存 file_id。
// ---------------------------------------------------------------------------

export const FINANCE_INVOICE_SOURCES = ["pdf", "manual"] as const;
export const FINANCE_PARSE_STATUSES = ["parsed", "partial", "failed", "manual"] as const;

export type FinanceInvoiceSource = (typeof FINANCE_INVOICE_SOURCES)[number];
export type FinanceParseStatus = (typeof FINANCE_PARSE_STATUSES)[number];

export interface FinanceInvoiceRecord {
  id: string;
  teamId: string;
  ownerId: string;
  invoiceNo: string;
  invoiceCode: string;
  invoiceType: string;
  sellerName: string;
  sellerTaxNo: string;
  buyerName: string;
  buyerTaxNo: string;
  /** 不含税金额，按分存整数，避免浮点误差 */
  amountCents: number;
  taxCents: number;
  totalCents: number;
  /** 税率，如 0.13；解析不出来就是 null */
  taxRate: number | null;
  currency: string;
  issueDate: string;
  fileId: string;
  fileName: string;
  sourceType: FinanceInvoiceSource;
  parseStatus: FinanceParseStatus;
  /** 原始抽取文本（截断），用于人工核对与重新解析 */
  rawText: string;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface FinanceInvoiceInput {
  teamId?: string;
  ownerId?: string;
  invoiceNo?: string;
  invoiceCode?: string;
  invoiceType?: string;
  sellerName?: string;
  sellerTaxNo?: string;
  buyerName?: string;
  buyerTaxNo?: string;
  amountCents?: number;
  taxCents?: number;
  totalCents?: number;
  taxRate?: number | null;
  currency?: string;
  issueDate?: string;
  fileId?: string;
  fileName?: string;
  sourceType?: FinanceInvoiceSource;
  parseStatus?: FinanceParseStatus;
  rawText?: string;
  note?: string;
}

export interface BankTransactionRecord {
  id: string;
  teamId: string;
  ownerId: string;
  accountName: string;
  transactionDate: string;
  direction: "in" | "out";
  /** 收入为正、支出为负？不，这里统一存正数，方向看 direction */
  amountCents: number;
  counterparty: string;
  summary: string;
  balanceCents: number | null;
  invoiceId: string;
  matchStatus: "matched" | "suggested" | "unmatched" | "ignored";
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface BankTransactionInput {
  teamId?: string;
  ownerId?: string;
  accountName?: string;
  transactionDate?: string;
  direction?: "in" | "out";
  amountCents?: number;
  counterparty?: string;
  summary?: string;
  balanceCents?: number | null;
  invoiceId?: string;
  matchStatus?: BankTransactionRecord["matchStatus"];
  note?: string;
}

let poolRef: Pool | null = null;

export function ensureFinanceSchema(pool: Pool) {
  return (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS finance_invoices (
      id VARCHAR(64) PRIMARY KEY,
      team_id VARCHAR(64) NOT NULL DEFAULT '',
      owner_id VARCHAR(64) NOT NULL DEFAULT '',
      invoice_no VARCHAR(40) NOT NULL DEFAULT '',
      invoice_code VARCHAR(40) NOT NULL DEFAULT '',
      invoice_type VARCHAR(40) NOT NULL DEFAULT '',
      seller_name VARCHAR(200) NOT NULL DEFAULT '',
      seller_tax_no VARCHAR(40) NOT NULL DEFAULT '',
      buyer_name VARCHAR(200) NOT NULL DEFAULT '',
      buyer_tax_no VARCHAR(40) NOT NULL DEFAULT '',
      amount_cents BIGINT NOT NULL DEFAULT 0,
      tax_cents BIGINT NOT NULL DEFAULT 0,
      total_cents BIGINT NOT NULL DEFAULT 0,
      tax_rate DECIMAL(6,4) NULL,
      currency VARCHAR(8) NOT NULL DEFAULT 'CNY',
      issue_date VARCHAR(20) NOT NULL DEFAULT '',
      file_id VARCHAR(64) NOT NULL DEFAULT '',
      file_name VARCHAR(255) NOT NULL DEFAULT '',
      source_type VARCHAR(16) NOT NULL DEFAULT 'manual',
      parse_status VARCHAR(16) NOT NULL DEFAULT 'manual',
      raw_text MEDIUMTEXT NOT NULL,
      note VARCHAR(1000) NOT NULL DEFAULT '',
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      INDEX idx_finance_invoices_owner(owner_id, issue_date),
      INDEX idx_finance_invoices_team(team_id, issue_date),
      INDEX idx_finance_invoices_file(file_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`CREATE TABLE IF NOT EXISTS bank_transactions (
      id VARCHAR(64) PRIMARY KEY,
      team_id VARCHAR(64) NOT NULL DEFAULT '',
      owner_id VARCHAR(64) NOT NULL DEFAULT '',
      account_name VARCHAR(200) NOT NULL DEFAULT '',
      transaction_date VARCHAR(20) NOT NULL DEFAULT '',
      direction VARCHAR(8) NOT NULL DEFAULT 'in',
      amount_cents BIGINT NOT NULL DEFAULT 0,
      counterparty VARCHAR(200) NOT NULL DEFAULT '',
      summary VARCHAR(500) NOT NULL DEFAULT '',
      balance_cents BIGINT NULL,
      invoice_id VARCHAR(64) NOT NULL DEFAULT '',
      match_status VARCHAR(16) NOT NULL DEFAULT 'unmatched',
      note VARCHAR(1000) NOT NULL DEFAULT '',
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      INDEX idx_bank_tx_owner(owner_id, transaction_date),
      INDEX idx_bank_tx_team(team_id, transaction_date),
      INDEX idx_bank_tx_invoice(invoice_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })();
}

export function setFinancePool(pool: Pool | null) {
  poolRef = pool;
}

function isoOf(value: unknown): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function dateOnly(value: unknown): string {
  return String(value || "")
    .trim()
    .slice(0, 20);
}

function integerOf(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : 0;
}

function nullableIntegerOf(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : null;
}

function nullableRateOf(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function toInvoiceRecord(row: Record<string, unknown>): FinanceInvoiceRecord {
  return {
    id: String(row.id || ""),
    teamId: String(row.team_id || ""),
    ownerId: String(row.owner_id || ""),
    invoiceNo: String(row.invoice_no || ""),
    invoiceCode: String(row.invoice_code || ""),
    invoiceType: String(row.invoice_type || ""),
    sellerName: String(row.seller_name || ""),
    sellerTaxNo: String(row.seller_tax_no || ""),
    buyerName: String(row.buyer_name || ""),
    buyerTaxNo: String(row.buyer_tax_no || ""),
    amountCents: integerOf(row.amount_cents),
    taxCents: integerOf(row.tax_cents),
    totalCents: integerOf(row.total_cents),
    taxRate: nullableRateOf(row.tax_rate),
    currency: String(row.currency || "CNY"),
    issueDate: String(row.issue_date || ""),
    fileId: String(row.file_id || ""),
    fileName: String(row.file_name || ""),
    sourceType: String(row.source_type || "manual") as FinanceInvoiceSource,
    parseStatus: String(row.parse_status || "manual") as FinanceParseStatus,
    rawText: String(row.raw_text || ""),
    note: String(row.note || ""),
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  };
}

function toBankRecord(row: Record<string, unknown>): BankTransactionRecord {
  return {
    id: String(row.id || ""),
    teamId: String(row.team_id || ""),
    ownerId: String(row.owner_id || ""),
    accountName: String(row.account_name || ""),
    transactionDate: String(row.transaction_date || ""),
    direction: String(row.direction || "in") === "out" ? "out" : "in",
    amountCents: integerOf(row.amount_cents),
    counterparty: String(row.counterparty || ""),
    summary: String(row.summary || ""),
    balanceCents: nullableIntegerOf(row.balance_cents),
    invoiceId: String(row.invoice_id || ""),
    matchStatus: String(row.match_status || "unmatched") as BankTransactionRecord["matchStatus"],
    note: String(row.note || ""),
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  };
}

// ---------------------------- 进项发票 ----------------------------

export async function listFinanceInvoices(filter: {
  ownerId?: string;
  teamId?: string;
  month?: string;
}): Promise<FinanceInvoiceRecord[]> {
  if (!poolRef) return [];
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.ownerId) {
    where.push("owner_id = ?");
    params.push(filter.ownerId);
  }
  if (filter.teamId) {
    where.push("team_id = ?");
    params.push(filter.teamId);
  }
  if (filter.month) {
    where.push("issue_date LIKE ?");
    params.push(`${filter.month}%`);
  }
  const sql = `SELECT * FROM finance_invoices${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY issue_date DESC, created_at DESC`;
  const [rows] = await poolRef.query(sql, params);
  return (rows as Record<string, unknown>[]).map(toInvoiceRecord);
}

export async function findFinanceInvoice(id: string): Promise<FinanceInvoiceRecord | null> {
  if (!poolRef) return null;
  const [rows] = await poolRef.query("SELECT * FROM finance_invoices WHERE id = ?", [id]);
  const row = (rows as Record<string, unknown>[])[0];
  return row ? toInvoiceRecord(row) : null;
}

export async function findFinanceInvoiceByNo(
  ownerId: string,
  invoiceNo: string,
): Promise<FinanceInvoiceRecord | null> {
  if (!poolRef || !invoiceNo) return null;
  const [rows] = await poolRef.query(
    "SELECT * FROM finance_invoices WHERE owner_id = ? AND invoice_no = ? LIMIT 1",
    [ownerId, invoiceNo],
  );
  const row = (rows as Record<string, unknown>[])[0];
  return row ? toInvoiceRecord(row) : null;
}

export async function createFinanceInvoice(
  input: FinanceInvoiceInput,
): Promise<FinanceInvoiceRecord> {
  if (!poolRef) throw new Error("票据仓库未初始化");
  const id = `finv_${Date.now()}_${randomUUID().slice(0, 8)}`;
  await poolRef.query(
    `INSERT INTO finance_invoices
      (id, team_id, owner_id, invoice_no, invoice_code, invoice_type, seller_name, seller_tax_no, buyer_name, buyer_tax_no,
       amount_cents, tax_cents, total_cents, tax_rate, currency, issue_date, file_id, file_name, source_type, parse_status, raw_text, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
    [
      id,
      input.teamId || "",
      input.ownerId || "",
      (input.invoiceNo || "").slice(0, 40),
      (input.invoiceCode || "").slice(0, 40),
      (input.invoiceType || "").slice(0, 40),
      (input.sellerName || "").slice(0, 200),
      (input.sellerTaxNo || "").slice(0, 40),
      (input.buyerName || "").slice(0, 200),
      (input.buyerTaxNo || "").slice(0, 40),
      integerOf(input.amountCents),
      integerOf(input.taxCents),
      integerOf(input.totalCents),
      input.taxRate === null || input.taxRate === undefined ? null : Number(input.taxRate),
      (input.currency || "CNY").slice(0, 8),
      dateOnly(input.issueDate),
      (input.fileId || "").slice(0, 64),
      (input.fileName || "").slice(0, 255),
      input.sourceType || "manual",
      input.parseStatus || "manual",
      String(input.rawText || "").slice(0, 20000),
      (input.note || "").slice(0, 1000),
    ],
  );
  const created = await findFinanceInvoice(id);
  if (!created) throw new Error("票据写入失败");
  return created;
}

const INVOICE_COLUMNS: Record<string, string> = {
  invoiceNo: "invoice_no",
  invoiceCode: "invoice_code",
  invoiceType: "invoice_type",
  sellerName: "seller_name",
  sellerTaxNo: "seller_tax_no",
  buyerName: "buyer_name",
  buyerTaxNo: "buyer_tax_no",
  amountCents: "amount_cents",
  taxCents: "tax_cents",
  totalCents: "total_cents",
  taxRate: "tax_rate",
  currency: "currency",
  issueDate: "issue_date",
  fileId: "file_id",
  fileName: "file_name",
  sourceType: "source_type",
  parseStatus: "parse_status",
  rawText: "raw_text",
  note: "note",
};

export async function updateFinanceInvoice(
  id: string,
  patch: Partial<FinanceInvoiceInput>,
): Promise<FinanceInvoiceRecord | null> {
  if (!poolRef) throw new Error("票据仓库未初始化");
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, column] of Object.entries(INVOICE_COLUMNS)) {
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    if (["amountCents", "taxCents", "totalCents"].includes(key)) params.push(integerOf(value));
    else if (key === "taxRate") params.push(value === null ? null : Number(value));
    else if (key === "issueDate") params.push(dateOnly(value));
    else if (key === "rawText") params.push(String(value).slice(0, 20000));
    else if (key === "note") params.push(String(value).slice(0, 1000));
    else params.push(String(value).slice(0, 255));
  }
  if (!sets.length) return findFinanceInvoice(id);
  sets.push("updated_at = NOW(3)");
  params.push(id);
  await poolRef.query(`UPDATE finance_invoices SET ${sets.join(", ")} WHERE id = ?`, params);
  return findFinanceInvoice(id);
}

export async function removeFinanceInvoice(id: string): Promise<boolean> {
  if (!poolRef) return false;
  const [result] = await poolRef.query("DELETE FROM finance_invoices WHERE id = ?", [id]);
  return Number((result as { affectedRows?: number }).affectedRows || 0) > 0;
}

// ---------------------------- 银行流水 ----------------------------

export async function listBankTransactions(filter: {
  ownerId?: string;
  teamId?: string;
  month?: string;
}): Promise<BankTransactionRecord[]> {
  if (!poolRef) return [];
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.ownerId) {
    where.push("owner_id = ?");
    params.push(filter.ownerId);
  }
  if (filter.teamId) {
    where.push("team_id = ?");
    params.push(filter.teamId);
  }
  if (filter.month) {
    where.push("transaction_date LIKE ?");
    params.push(`${filter.month}%`);
  }
  const sql = `SELECT * FROM bank_transactions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY transaction_date DESC, created_at DESC`;
  const [rows] = await poolRef.query(sql, params);
  return (rows as Record<string, unknown>[]).map(toBankRecord);
}

export async function findBankTransaction(id: string): Promise<BankTransactionRecord | null> {
  if (!poolRef) return null;
  const [rows] = await poolRef.query("SELECT * FROM bank_transactions WHERE id = ?", [id]);
  const row = (rows as Record<string, unknown>[])[0];
  return row ? toBankRecord(row) : null;
}

export async function createBankTransaction(
  input: BankTransactionInput,
): Promise<BankTransactionRecord> {
  if (!poolRef) throw new Error("流水仓库未初始化");
  const id = `btx_${Date.now()}_${randomUUID().slice(0, 8)}`;
  await poolRef.query(
    `INSERT INTO bank_transactions
      (id, team_id, owner_id, account_name, transaction_date, direction, amount_cents, counterparty, summary, balance_cents, invoice_id, match_status, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
    [
      id,
      input.teamId || "",
      input.ownerId || "",
      (input.accountName || "").slice(0, 200),
      dateOnly(input.transactionDate),
      input.direction === "out" ? "out" : "in",
      Math.abs(integerOf(input.amountCents)),
      (input.counterparty || "").slice(0, 200),
      (input.summary || "").slice(0, 500),
      input.balanceCents === null || input.balanceCents === undefined
        ? null
        : integerOf(input.balanceCents),
      (input.invoiceId || "").slice(0, 64),
      input.matchStatus || (input.invoiceId ? "matched" : "unmatched"),
      (input.note || "").slice(0, 1000),
    ],
  );
  const created = await findBankTransaction(id);
  if (!created) throw new Error("流水写入失败");
  return created;
}

const BANK_COLUMNS: Record<string, string> = {
  accountName: "account_name",
  transactionDate: "transaction_date",
  direction: "direction",
  amountCents: "amount_cents",
  counterparty: "counterparty",
  summary: "summary",
  balanceCents: "balance_cents",
  invoiceId: "invoice_id",
  matchStatus: "match_status",
  note: "note",
};

export async function updateBankTransaction(
  id: string,
  patch: Partial<BankTransactionInput>,
): Promise<BankTransactionRecord | null> {
  if (!poolRef) throw new Error("流水仓库未初始化");
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, column] of Object.entries(BANK_COLUMNS)) {
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    if (key === "amountCents") params.push(Math.abs(integerOf(value)));
    else if (key === "balanceCents") params.push(value === null ? null : integerOf(value));
    else if (key === "transactionDate") params.push(dateOnly(value));
    else if (key === "direction") params.push(value === "out" ? "out" : "in");
    else if (key === "note") params.push(String(value).slice(0, 1000));
    else params.push(String(value).slice(0, 255));
  }
  if (!sets.length) return findBankTransaction(id);
  sets.push("updated_at = NOW(3)");
  params.push(id);
  await poolRef.query(`UPDATE bank_transactions SET ${sets.join(", ")} WHERE id = ?`, params);
  return findBankTransaction(id);
}

export async function removeBankTransaction(id: string): Promise<boolean> {
  if (!poolRef) return false;
  const [result] = await poolRef.query("DELETE FROM bank_transactions WHERE id = ?", [id]);
  return Number((result as { affectedRows?: number }).affectedRows || 0) > 0;
}

/** 发票被删除时，把引用它的流水打回未匹配。 */
export async function detachBankTransactionsFromInvoice(invoiceId: string): Promise<number> {
  if (!poolRef) return 0;
  const [result] = await poolRef.query(
    "UPDATE bank_transactions SET invoice_id = '', match_status = 'unmatched', updated_at = NOW(3) WHERE invoice_id = ?",
    [invoiceId],
  );
  return Number((result as { affectedRows?: number }).affectedRows || 0);
}

// ---------------------------- 粗匹配 ----------------------------

export interface InvoiceMatchSuggestion {
  invoiceId: string;
  score: number;
  reasons: string[];
}

export interface BankMatchSuggestion {
  transactionId: string;
  invoiceId: string;
  score: number;
  reasons: string[];
}

function daysBetween(a: string, b: string): number | null {
  const left = new Date(`${String(a).slice(0, 10)}T00:00:00`);
  const right = new Date(`${String(b).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(left.getTime()) || Number.isNaN(right.getTime())) return null;
  return Math.abs(Math.round((left.getTime() - right.getTime()) / 86_400_000));
}

/**
 * 金额 + 日期 + 交易对手 vs 销方名称的粗匹配。
 *
 * 分数构成（满分 100）：
 *   金额完全一致 60 / 相差 ≤ 1 元 45 / 相差 ≤ 2% 30
 *   日期相差 ≤ 3 天 25 / ≤ 15 天 15 / ≤ 45 天 5
 *   对手方与销方名称互相包含 15
 * 阈值 60 才给建议，避免噪声。
 */
export function suggestInvoicesForTransaction(
  transaction: Pick<
    BankTransactionRecord,
    "amountCents" | "transactionDate" | "counterparty" | "direction"
  >,
  invoices: FinanceInvoiceRecord[],
  limit = 3,
): InvoiceMatchSuggestion[] {
  if (!transaction.amountCents) return [];
  const result: InvoiceMatchSuggestion[] = [];
  for (const invoice of invoices) {
    if (invoice.totalCents <= 0) continue;
    const reasons: string[] = [];
    let score = 0;
    const diff = Math.abs(invoice.totalCents - transaction.amountCents);
    if (diff === 0) {
      score += 60;
      reasons.push("金额一致");
    } else if (diff <= 100) {
      score += 45;
      reasons.push(`金额相差 ${(diff / 100).toFixed(2)} 元`);
    } else if (diff <= invoice.totalCents * 0.02) {
      score += 30;
      reasons.push("金额接近");
    } else continue;
    const gap = daysBetween(invoice.issueDate, transaction.transactionDate);
    if (gap !== null) {
      if (gap <= 3) {
        score += 25;
        reasons.push("日期接近");
      } else if (gap <= 15) {
        score += 15;
        reasons.push(`${gap} 天内`);
      } else if (gap <= 45) {
        score += 5;
        reasons.push("同月附近");
      }
    }
    const counterparty = String(transaction.counterparty || "").trim();
    const seller = String(invoice.sellerName || "").trim();
    if (
      counterparty &&
      seller &&
      (counterparty.includes(seller) || seller.includes(counterparty))
    ) {
      score += 15;
      reasons.push("对手方与销方吻合");
    }
    if (score >= 60) result.push({ invoiceId: invoice.id, score, reasons });
  }
  result.sort((a, b) => b.score - a.score);
  return result.slice(0, limit);
}

/** 反向视角：给定发票，找出可能的流水（用于发票列表展示）。 */
export function suggestTransactionsForInvoice(
  invoice: FinanceInvoiceRecord,
  transactions: BankTransactionRecord[],
  limit = 3,
): BankMatchSuggestion[] {
  const result: BankMatchSuggestion[] = [];
  for (const transaction of transactions) {
    const [best] = suggestInvoicesForTransaction(transaction, [invoice], 1);
    if (!best) continue;
    result.push({
      transactionId: transaction.id,
      invoiceId: invoice.id,
      score: best.score,
      reasons: best.reasons,
    });
  }
  result.sort((a, b) => b.score - a.score);
  return result.slice(0, limit);
}
