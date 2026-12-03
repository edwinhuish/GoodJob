/**
 * SQLite 持久化存储（开发 / 本地默认档位）。
 *
 * 设计取舍：不做逐表建模，直接以 memoryStore 为基座，把整库按「表名 → JSON」快照
 * 落进一张 key-value 表。好处是新增集合不会漏迁移、改动面最小；代价是写放大，
 * 只适合单人本地开发，生产仍然强制 MySQL。
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { memoryStore, type CrmStore } from "./store.js";
import { productCertificates as productCertificateSeeds } from "./data.js";
import {
  setProductCertificatePool,
  setProductCertificateStore,
  type ProductCertificateRecord,
} from "./product-certificates.js";

/** 快照里只存「数组/对象」类的业务集合，函数与运行时服务天然跳过。 */
const SNAPSHOT_KEYS = [
  "users",
  "companyProfiles",
  "documentLetterheads",
  "documentStamps",
  "documentSignatures",
  "documentDefaultProfiles",
  "teamSystemSettings",
  "dailyReports",
  "dailyReportComments",
  "internalMessages",
  "customers",
  "customerOwnershipEvents",
  "customerActivities",
  "customerAcquisitionSourceEvents",
  "customerIntelligenceSuggestions",
  "leads",
  "leadActivities",
  "leadSourceEvents",
  "todos",
  "deals",
  "dealEvents",
  "quoteHistory",
  "reminders",
  "knowledgeAssets",
  "skillResources",
  "exams",
  "examQuestions",
  "examQuestionLinks",
  "examAttempts",
  "examAssignments",
  "examSnapshots",
  "importExportJobs",
  "tradeDocuments",
  "orders",
  "orderItems",
  "orderEvents",
  "orderFiles",
  "tradeDocumentImportAnalyses",
  "tradeDocumentRecognitionTemplates",
  "wecomMessages",
  "wecomCommandEndpoints",
  "wecomMemberBindings",
  "wecomCommandReceipts",
  "ocrJobs",
  "websiteOpportunities",
  "aiModelConfigs",
  "products",
  "shipments",
  "logs",
  "providerCatalog",
  "providerConnections",
  "providerRequestLogs",
  "providerResponseCache",
  "marketTradeObservations",
  "marketOpportunityBatches",
  "marketOpportunitySnapshots",
  "marketOpportunityCalculationEvents",
  "agentJobs",
  "agentJobIdempotencyAliases",
  "whatsappBindings",
  "whatsappMessages",
  "commissionProducts",
  "commissionRules",
  "monthlySalesRecords",
  "salesRecordAudits",
  "commissionCalculations",
  "commissionItems",
  "commissionExports",
  // 证书不挂在 memoryStore 上（独立模块级仓库），单独用这个 key 存快照
  "productCertificates",
] as const;

type SnapshotKey = (typeof SNAPSHOT_KEYS)[number];

export interface CreateSqliteStoreOptions {
  /** 数据库文件路径；默认 `packages/backend/.data/goodjob.sqlite`。 */
  file?: string;
  /** 空库时是否写入 data.ts 的演示种子，默认 true。 */
  seed?: boolean;
}

function resolveDefaultFile() {
  const backendRoot = path.resolve(process.cwd());
  return path.join(backendRoot, ".data", "goodjob.sqlite");
}

export function createSqliteStore(options: CreateSqliteStoreOptions = {}): CrmStore {
  const file = options.file || process.env.SQLITE_FILE || resolveDefaultFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`CREATE TABLE IF NOT EXISTS snapshots (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);

  const readSnapshots = new Map<string, unknown>();
  for (const row of db.prepare("SELECT key, value FROM snapshots").all() as Array<{
    key: string;
    value: string;
  }>) {
    try {
      readSnapshots.set(row.key, JSON.parse(row.value));
    } catch {
      // 单条快照损坏时忽略，退回内存里的种子，不让整个开发环境起不来
    }
  }

  const store: CrmStore = {
    ...memoryStore,
    mode: "sqlite",
    // 内存基座与快照解耦：把数组整体替换掉，避免改写 data.ts 导出的常量
    users: [],
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    orderEvents: [],
    orderFiles: [],
    shipments: [],
    logs: [],
  } as CrmStore;

  // 从快照回填：memoryStore 上已有的集合照常覆盖；没有的（如可选项）也一并带上
  for (const key of SNAPSHOT_KEYS) {
    if (key === "productCertificates") continue;
    if (!readSnapshots.has(key)) continue;
    (store as unknown as Record<string, unknown>)[key] = readSnapshots.get(key);
  }

  const certificateRecords: unknown[] = Array.isArray(readSnapshots.get("productCertificates"))
    ? (readSnapshots.get("productCertificates") as unknown[])
    : [];

  const initialized = db.prepare("SELECT 1 AS ok FROM snapshots WHERE key = 'users' LIMIT 1").get();
  const shouldSeed = options.seed !== false && !initialized;
  if (shouldSeed) {
    // 空库：把 memoryStore 的种子数据灌进去（memoryStore 数组引用 data.ts 的常量导出）
    for (const key of SNAPSHOT_KEYS) {
      if (key === "productCertificates") continue;
      const value = (memoryStore as unknown as Record<string, unknown>)[key];
      if (value === undefined) continue;
      (store as unknown as Record<string, unknown>)[key] = value;
    }
    // 证书不在 memoryStore 上，单独从 data.ts 灌种子（补齐 createdAt/updatedAt 等运行时字段）
    for (const seed of productCertificateSeeds) {
      const now = new Date().toISOString();
      certificateRecords.push({ ...seed, createdAt: now, updatedAt: now });
    }
  }

  function writeSnapshot(key: SnapshotKey, value: unknown) {
    if (value === undefined) return;
    const payload = JSON.stringify(value, (_k, v) => (typeof v === "function" ? undefined : v));
    db.prepare(
      "INSERT INTO snapshots (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(key, payload, new Date().toISOString());
  }

  function persistAll() {
    for (const key of SNAPSHOT_KEYS) {
      if (key === "productCertificates") {
        writeSnapshot(key, certificateRecords);
        continue;
      }
      writeSnapshot(key, (store as unknown as Record<string, unknown>)[key]);
    }
  }

  if (shouldSeed) persistAll();

  function persistCertificates() {
    writeSnapshot("productCertificates", certificateRecords);
  }

  // 证书模块改为「内存仓库 + 随快照持久化」：poolRef 为 null 时会返回空数组，
  // 这里不能塞一个假 Pool，于是改用 setProductCertificateStore 注入内存实现。
  setProductCertificateStore({
    list(filter) {
      const rows = certificateRecords.filter((record) => {
        const row = record as { productId?: string; teamId?: string };
        if (filter.productId && row.productId !== filter.productId) return false;
        if (filter.productIds && !filter.productIds.includes(row.productId || "")) return false;
        if (filter.teamId && row.teamId !== filter.teamId) return false;
        return true;
      });
      return rows as ProductCertificateRecord[];
    },
    find(id) {
      const found = certificateRecords.find((record) => (record as { id?: string }).id === id);
      return (found as ProductCertificateRecord | undefined) || null;
    },
    create(record) {
      certificateRecords.push(record);
      persistCertificates();
      return record;
    },
    update(id, patch) {
      const index = certificateRecords.findIndex((record) => (record as { id?: string }).id === id);
      if (index < 0) return null;
      const current = certificateRecords[index] as ProductCertificateRecord;
      const next: ProductCertificateRecord = { ...current, updatedAt: new Date().toISOString() };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        (next as unknown as Record<string, unknown>)[key] = String(value).slice(
          0,
          key === "note" ? 1000 : 400,
        );
      }
      certificateRecords[index] = next;
      persistCertificates();
      return next;
    },
    remove(id) {
      const index = certificateRecords.findIndex((record) => (record as { id?: string }).id === id);
      if (index < 0) return false;
      certificateRecords.splice(index, 1);
      persistCertificates();
      return true;
    },
    removeForProduct(productId) {
      let removed = 0;
      for (let i = certificateRecords.length - 1; i >= 0; i -= 1) {
        if ((certificateRecords[i] as { productId?: string }).productId === productId) {
          certificateRecords.splice(i, 1);
          removed += 1;
        }
      }
      if (removed) persistCertificates();
      return removed;
    },
  });

  store.persist = async () => {
    persistAll();
  };
  store.persistProducts = async () => {
    writeSnapshot("products", store.products);
  };
  store.persistShipments = async () => {
    writeSnapshot("shipments", store.shipments);
  };
  store.persistLogs = async () => {
    writeSnapshot("logs", store.logs);
  };
  store.readBarrier = async () => {
    // 内存就是权威数据源，没有「写 MySQL 后需回读」的语义，空实现即可
  };
  store.close = async () => {
    try {
      persistAll();
    } finally {
      setProductCertificatePool(null);
      setProductCertificateStore(null);
      db.close();
    }
  };

  return store;
}
