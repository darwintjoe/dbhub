// Derived from Fazai src/lib/fazai-db.ts v8; read-only transcription; no Fazai source modified.
import Dexie, { type Table } from "dexie";

export interface FazaiUser {
  id: string;
  pin: string;
  name: string;
  role: "admin" | "user";
  isSystem?: boolean;
  createdAt: Date;
}

export interface FazaiAccountCategory {
  id: string;
  group: "BS" | "PL";
  order: number;
  name: string;
  nameId?: string;
  nameZh?: string;
  isSystem: boolean;
  isActive: boolean;
}

export interface FazaiAccount {
  id: string;
  code: string;
  name: string;
  nameId?: string;
  nameZh?: string;
  type: "asset" | "cashBank" | "liability" | "equity" | "income" | "expense";
  categoryId: string;
  parentId?: string;
  isSystem: boolean;
  isActive: boolean;
  createdAt: Date;
}

export interface FazaiEntry {
  id: string;
  accountId: string;
  debit: number;
  credit: number;
}

export interface FazaiTransaction {
  id: string;
  date: Date;
  description: string;
  counterparty: string;
  contactId?: string | null;
  totalUnpaid?: number;
  dueDate?: Date | null;
  agingDays?: number;
  type: "income" | "expense" | "custom";
  createdBy: string;
  createdAt: Date;
  entries: FazaiEntry[];
  isDeleted?: boolean;
  deletedAt?: Date | null;
  isEdited?: boolean;
  editedAt?: Date | null;
}

export interface FazaiArchivedTransaction extends FazaiTransaction {
  archivedAt: Date;
}

export interface FazaiAccountMonthlySummary {
  id: string;
  accountId: string;
  year: number;
  month: number;
  totalDebit: number;
  totalCredit: number;
  lastCalculated: Date;
}

export interface FazaiSetting {
  key: string;
  value: string;
}

export interface FazaiContact {
  id: string;
  name: string;
  company: string;
  phone: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface FazaiPosConnection {
  id: string;
  apiKey: string;
  name: string;
  posProvider?: string;
  reportMethod: "immediate" | "daily-individual" | "daily-total";
  paymentMethodMap: Record<string, string>;
  defaultIncomeAccountId: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface FazaiPosSale {
  id: string;
  connectionId: string;
  posSaleId?: string;
  reportDate?: string;
  saleDate: Date;
  amount: number;
  paymentMethod: string;
  transactionId?: string;
  importedAt: Date;
}

export interface FazaiPosImport {
  id: string;
  connectionId: string;
  importedAt: Date;
  reportMethod: "immediate" | "daily-individual" | "daily-total";
  saleCount: number;
  createdCount: number;
  skippedCount: number;
  errorCount: number;
}

export class FazaiFixtureDb extends Dexie {
  users!: Table<FazaiUser, string>;
  accounts!: Table<FazaiAccount, string>;
  accountCategories!: Table<FazaiAccountCategory, string>;
  transactions!: Table<FazaiTransaction, string>;
  accountMonthlySummaries!: Table<FazaiAccountMonthlySummary, string>;
  archivedTransactions!: Table<FazaiArchivedTransaction, string>;
  settings!: Table<FazaiSetting, string>;
  posConnections!: Table<FazaiPosConnection, string>;
  posSales!: Table<FazaiPosSale, string>;
  posImports!: Table<FazaiPosImport, string>;
  contacts!: Table<FazaiContact, string>;

  constructor(name = "fazai-sdk-fixture") {
    super(name);
    this.version(1).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, isActive, parentId",
      transactions: "id, date, type, createdBy, description, counterparty",
      settings: "key",
    });
    this.version(2).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, isActive, parentId",
      transactions: "id, date, type, createdBy, description, counterparty",
      settings: "key",
    });
    this.version(3).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, isActive, parentId",
      transactions: "id, date, type, createdBy, description, counterparty",
      accountMonthlySummaries: "id, accountId, year, month, [accountId+year+month]",
      archivedTransactions: "id, date, type, createdBy, archivedAt",
      settings: "key",
    });
    this.version(4).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, isActive, parentId",
      transactions: "id, date, type, createdBy, description, counterparty",
      accountMonthlySummaries: "id, accountId, year, month, [accountId+year+month]",
      archivedTransactions: "id, date, type, createdBy, archivedAt",
      settings: "key",
    });
    this.version(5).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, isActive, parentId",
      transactions: "id, date, type, createdBy, description, counterparty",
      accountMonthlySummaries: "id, accountId, year, month, [accountId+year+month]",
      archivedTransactions: "id, date, type, createdBy, archivedAt",
      settings: "key",
      posConnections: "id, apiKey, isActive",
      posSales: "id, connectionId, posSaleId, reportDate, saleDate, transactionId",
      posImports: "id, connectionId, importedAt",
    });
    this.version(6).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, categoryId, isActive, parentId",
      accountCategories: "id, group, order, isActive",
      transactions: "id, date, type, createdBy, description, counterparty",
      accountMonthlySummaries: "id, accountId, year, month, [accountId+year+month]",
      archivedTransactions: "id, date, type, createdBy, archivedAt",
      settings: "key",
      posConnections: "id, apiKey, isActive",
      posSales: "id, connectionId, posSaleId, reportDate, saleDate, transactionId",
      posImports: "id, connectionId, importedAt",
    });
    this.version(7).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, categoryId, isActive, parentId",
      accountCategories: "id, group, order, isActive",
      transactions: "id, date, type, createdBy, description, counterparty, contactId",
      accountMonthlySummaries: "id, accountId, year, month, [accountId+year+month]",
      archivedTransactions: "id, date, type, createdBy, archivedAt, contactId",
      settings: "key",
      posConnections: "id, apiKey, isActive",
      posSales: "id, connectionId, posSaleId, reportDate, saleDate, transactionId",
      posImports: "id, connectionId, importedAt",
      contacts: "id, name, company, phone, isActive",
    });
    this.version(8).stores({
      users: "id, pin, name, role",
      accounts: "id, code, name, type, categoryId, isActive, parentId",
      accountCategories: "id, group, order, isActive",
      transactions: "id, date, type, createdBy, description, counterparty, contactId",
      accountMonthlySummaries: "id, accountId, year, month, [accountId+year+month]",
      archivedTransactions: "id, date, type, createdBy, archivedAt, contactId",
      settings: "key",
      posConnections: "id, apiKey, isActive",
      posSales: "id, connectionId, posSaleId, reportDate, saleDate, transactionId",
      posImports: "id, connectionId, importedAt",
      contacts: "id, name, company, phone, isActive",
    });
  }
}

export const fazaiFixtureDb = new FazaiFixtureDb();
