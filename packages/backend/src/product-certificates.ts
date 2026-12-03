import type { Pool } from "mysql2/promise";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// 产品证书（product_certificates）：产品级的「多证书」台账。
//
// 每个产品的证书分两份数据：
//   1. 附件本体 —— 走 file_references(entity_type="product")，与产品图片共用同一套文件存储；
//   2. 证书元数据 —— 本表（名称 / 类型 / 编号 / 签发方 / 签发日 / 到期日 / 关联文件）。
//
// 独立小表 + 模块级仓库，不进 persistAll 全表重写体系（与 app-settings.ts 同款模式）。
// ---------------------------------------------------------------------------

export interface ProductCertificateRecord {
  id: string;
  productId: string;
  name: string;
  certType: string;
  certNo: string;
  issuer: string;
  issuedAt: string;
  expiresAt: string;
  fileId: string;
  note: string;
  createdBy: string;
  teamId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProductCertificateInput {
  productId: string;
  name: string;
  certType?: string;
  certNo?: string;
  issuer?: string;
  issuedAt?: string;
  expiresAt?: string;
  fileId?: string;
  note?: string;
  createdBy?: string;
  teamId?: string;
}

let poolRef: Pool | null = null;

/**
 * 非 MySQL 档位（SQLite / 内存）的证书仓库。
 *
 * MySQL 走 poolRef；开发档位的证书同样需要落地，但不想为它建一张表，
 * 于是抽出一层仓储接口，由 sqlite-store 注入「内存数组 + 快照持久化」实现。
 */
export interface ProductCertificateStore {
  list(filter: {
    productId?: string;
    productIds?: string[];
    teamId?: string;
  }): ProductCertificateRecord[];
  find(id: string): ProductCertificateRecord | null;
  create(record: ProductCertificateRecord): ProductCertificateRecord;
  update(
    id: string,
    patch: Partial<Omit<ProductCertificateInput, "productId" | "createdBy" | "teamId">>,
  ): ProductCertificateRecord | null;
  remove(id: string): boolean;
  removeForProduct(productId: string): number;
}

let memoryRepository: ProductCertificateStore | null = null;

export function setProductCertificateStore(repository: ProductCertificateStore | null) {
  memoryRepository = repository;
}

export function ensureProductCertificateSchema(pool: Pool) {
  return pool.query(`CREATE TABLE IF NOT EXISTS product_certificates (
    id VARCHAR(64) PRIMARY KEY,
    product_id VARCHAR(64) NOT NULL,
    name VARCHAR(200) NOT NULL,
    cert_type VARCHAR(40) NOT NULL DEFAULT '',
    cert_no VARCHAR(120) NOT NULL DEFAULT '',
    issuer VARCHAR(200) NOT NULL DEFAULT '',
    issued_at VARCHAR(20) NOT NULL DEFAULT '',
    expires_at VARCHAR(20) NOT NULL DEFAULT '',
    file_id VARCHAR(64) NOT NULL DEFAULT '',
    note VARCHAR(1000) NOT NULL DEFAULT '',
    created_by VARCHAR(64) NOT NULL DEFAULT '',
    team_id VARCHAR(64) NOT NULL DEFAULT '',
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    INDEX idx_product_certificates_product(product_id),
    INDEX idx_product_certificates_file(file_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

export function setProductCertificatePool(pool: Pool | null) {
  poolRef = pool;
}

function isoOf(value: unknown): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function dateOnly(value: string): string {
  const trimmed = String(value || "")
    .trim()
    .slice(0, 20);
  return trimmed;
}

function toRecord(row: Record<string, unknown>): ProductCertificateRecord {
  return {
    id: String(row.id || ""),
    productId: String(row.product_id || ""),
    name: String(row.name || ""),
    certType: String(row.cert_type || ""),
    certNo: String(row.cert_no || ""),
    issuer: String(row.issuer || ""),
    issuedAt: String(row.issued_at || ""),
    expiresAt: String(row.expires_at || ""),
    fileId: String(row.file_id || ""),
    note: String(row.note || ""),
    createdBy: String(row.created_by || ""),
    teamId: String(row.team_id || ""),
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  };
}

/** 列出（可限定产品 / 团队）的证书，按到期日升序（无到期日排后） */
export async function listProductCertificates(filter: {
  productId?: string;
  productIds?: string[];
  teamId?: string;
}): Promise<ProductCertificateRecord[]> {
  if (!poolRef) return memoryRepository ? sortByExpiry(memoryRepository.list(filter)) : [];
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.productId) {
    where.push("product_id = ?");
    params.push(filter.productId);
  } else if (filter.productIds) {
    if (!filter.productIds.length) return [];
    where.push(`product_id IN (${filter.productIds.map(() => "?").join(",")})`);
    params.push(...filter.productIds);
  }
  if (filter.teamId) {
    where.push("team_id = ?");
    params.push(filter.teamId);
  }
  const sql = `SELECT * FROM product_certificates${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY product_id, expires_at`;
  const [rows] = await poolRef.query(sql, params);
  return (rows as Record<string, unknown>[]).map(toRecord);
}

/** 与 SQL 端 `ORDER BY product_id, expires_at` 保持一致 */
function sortByExpiry(records: ProductCertificateRecord[]) {
  return [...records].sort((a, b) => {
    if (a.productId !== b.productId) return a.productId < b.productId ? -1 : 1;
    return (a.expiresAt || "9999-12-31") < (b.expiresAt || "9999-12-31") ? -1 : 1;
  });
}

/** 证书到期提醒窗口（天）：剩余有效期 ≤ 此值即视为「即将到期」。 */
export const CERT_EXPIRY_SOON_DAYS = 60;

export type CertificateExpiryState = "valid" | "soon" | "expired" | "unknown";

/**
 * 由到期日算状态。到期日按自然日理解：当天仍算有效，次日才过期。
 * expires_at 是 VARCHAR 里的 'YYYY-MM-DD'，解析不出就回 unknown（不瞎报警）。
 */
export function certificateExpiryState(
  expiresAt: string,
  now = new Date(),
): { state: CertificateExpiryState; daysLeft: number | null } {
  const raw = String(expiresAt || "")
    .trim()
    .slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { state: "unknown", daysLeft: null };
  const expiry = new Date(`${raw}T23:59:59`);
  if (Number.isNaN(expiry.getTime())) return { state: "unknown", daysLeft: null };
  const daysLeft = Math.floor((expiry.getTime() - now.getTime()) / 86_400_000);
  if (daysLeft < 0) return { state: "expired", daysLeft };
  if (daysLeft <= CERT_EXPIRY_SOON_DAYS) return { state: "soon", daysLeft };
  return { state: "valid", daysLeft };
}

/** 给证书记录附加到期状态，供前端直接着色，避免前后端各算一套阈值。 */
export function withCertificateExpiry<T extends { expiresAt: string }>(
  records: T[],
  now = new Date(),
) {
  return records.map((record) => ({ ...record, ...certificateExpiryState(record.expiresAt, now) }));
}

export async function findProductCertificate(id: string): Promise<ProductCertificateRecord | null> {
  if (!poolRef) return memoryRepository ? memoryRepository.find(id) : null;
  const [rows] = await poolRef.query("SELECT * FROM product_certificates WHERE id = ?", [id]);
  const row = (rows as Record<string, unknown>[])[0];
  return row ? toRecord(row) : null;
}

export async function createProductCertificate(
  input: ProductCertificateInput,
  id?: string,
): Promise<ProductCertificateRecord> {
  id = id || `pcert_${input.productId}_${Date.now()}_${randomUUID().slice(0, 8)}`;
  if (!poolRef) {
    if (!memoryRepository) throw new Error("产品证书仓库未初始化");
    const now = new Date().toISOString();
    return memoryRepository.create({
      id,
      productId: input.productId,
      name: input.name.slice(0, 200),
      certType: (input.certType || "").slice(0, 40),
      certNo: (input.certNo || "").slice(0, 120),
      issuer: (input.issuer || "").slice(0, 200),
      issuedAt: dateOnly(input.issuedAt || ""),
      expiresAt: dateOnly(input.expiresAt || ""),
      fileId: (input.fileId || "").slice(0, 64),
      note: (input.note || "").slice(0, 1000),
      createdBy: input.createdBy || "",
      teamId: input.teamId || "",
      createdAt: now,
      updatedAt: now,
    });
  }
  await poolRef.query(
    `INSERT INTO product_certificates
      (id, product_id, name, cert_type, cert_no, issuer, issued_at, expires_at, file_id, note, created_by, team_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
    [
      id,
      input.productId,
      input.name.slice(0, 200),
      (input.certType || "").slice(0, 40),
      (input.certNo || "").slice(0, 120),
      (input.issuer || "").slice(0, 200),
      dateOnly(input.issuedAt || ""),
      dateOnly(input.expiresAt || ""),
      (input.fileId || "").slice(0, 64),
      (input.note || "").slice(0, 1000),
      input.createdBy || "",
      input.teamId || "",
    ],
  );
  const created = await findProductCertificate(id);
  if (!created) throw new Error("产品证书写入失败");
  return created;
}

export async function updateProductCertificate(
  id: string,
  patch: Partial<Omit<ProductCertificateInput, "productId" | "createdBy" | "teamId">>,
): Promise<ProductCertificateRecord | null> {
  if (!poolRef) {
    if (!memoryRepository) throw new Error("产品证书仓库未初始化");
    return memoryRepository.update(id, patch);
  }
  const columns: Record<string, string> = {
    name: "name",
    certType: "cert_type",
    certNo: "cert_no",
    issuer: "issuer",
    issuedAt: "issued_at",
    expiresAt: "expires_at",
    fileId: "file_id",
    note: "note",
  };
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(String(value).slice(0, key === "note" ? 1000 : 400));
  }
  if (!sets.length) return findProductCertificate(id);
  sets.push("updated_at = NOW(3)");
  params.push(id);
  await poolRef.query(`UPDATE product_certificates SET ${sets.join(", ")} WHERE id = ?`, params);
  return findProductCertificate(id);
}

export async function removeProductCertificate(id: string): Promise<boolean> {
  if (!poolRef) return memoryRepository ? memoryRepository.remove(id) : false;
  const [result] = await poolRef.query("DELETE FROM product_certificates WHERE id = ?", [id]);
  return Number((result as { affectedRows?: number }).affectedRows || 0) > 0;
}

/** 产品删除时清空其证书（附件引用由调用方一并清理） */
export async function removeProductCertificatesForProduct(productId: string): Promise<number> {
  if (!poolRef) return memoryRepository ? memoryRepository.removeForProduct(productId) : 0;
  const [result] = await poolRef.query("DELETE FROM product_certificates WHERE product_id = ?", [
    productId,
  ]);
  return Number((result as { affectedRows?: number }).affectedRows || 0);
}
