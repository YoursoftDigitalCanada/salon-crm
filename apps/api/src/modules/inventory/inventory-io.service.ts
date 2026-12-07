// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// Inventory import and export (PLAN.md §2H "import/export", review log #38). The file is read on the server (the client
// import's reader: .xlsx or CSV), its columns are found by Pronto's keywords (packages/domain inventory-io), and the
// products are added in one go: all of the file's new products or none. As in Pronto's import route, rows without a
// name are left out, products already there are skipped, units default to pcs and the low-stock level to 5. Ours: a
// row with a bad value is reported by its row number; a category is found by name or made; what's on the shelf is the
// opening stock at the branch picked (an adjustment, as when adding a product by hand); a product without a sell price
// is taken as one used in the salon, not sold. The export is Pronto's columns (plus brand) at one branch, xlsx or CSV.
import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  dedupeInventoryRows,
  detectInventoryColumns,
  INVENTORY_FIELDS,
  INVENTORY_HEADERS,
  type InventoryField,
  type InventoryRow,
  mapInventoryRow,
} from "@salon/domain";
import ExcelJS from "exceljs";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { ImportFileError, readTable, type Table } from "../clients/import-format";
import { qtyText } from "./inventory.service";

/** One request adds them all, in one transaction: a few thousand products is a large salon's whole shelf. */
export const INVENTORY_IMPORT_MAX_ROWS = 5000;
/** Pronto's import sets this level on every product. */
const DEFAULT_LOW_STOCK = 5;
const MAX_ERRORS = 200;
/** Column widths in the sheet (Pronto's template's). */
const WIDTH: Record<InventoryField, number> = { name: 30, sku: 15, barcode: 18, category: 20, brand: 18, unit: 8, quantity: 10, lowStock: 16, costPrice: 12, sellPrice: 12 };

const bad = (message: string, field = "file") =>
  new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

/** A CSV cell; one starting with = + - @ would run as a formula in Excel, so it is quoted with '. */
const csvCell = (v: string) => {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export interface ImportProblem {
  row: number;
  name?: string;
  reason: string;
}

@Injectable()
export class InventoryIoService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private async branch(tx: Tx, tenantId: string, branchId: string | undefined) {
    const b = await tx.branch.findFirst({
      where: { tenantId, deletedAt: null, ...(branchId ? { id: branchId } : { isDefault: true }) },
      select: { id: true, name: true },
    });
    if (!b) throw new NotFoundException({ code: "NOT_FOUND", message: "Branch not found", fields: { branchId: ["Branch not found"] } });
    return b;
  }

  private async table(file: Buffer | null): Promise<Table> {
    if (!file || file.length === 0) throw bad("Choose a file to import");
    try {
      return await readTable(file, { noun: "products", maxRows: INVENTORY_IMPORT_MAX_ROWS });
    } catch (err) {
      if (err instanceof ImportFileError) throw bad(err.message);
      throw err;
    }
  }

  /** Reads the file: which column holds what, the first rows as they'll be imported, and the rows with a problem. */
  private async read(file: Buffer | null) {
    const t = await this.table(file);
    const cols = detectInventoryColumns(t.headers);
    if (cols.name === -1) throw bad('No column for the product name: name one "Name" and try again');
    const rows: InventoryRow[] = [];
    const problems: ImportProblem[] = [];
    let empty = 0;
    t.rows.forEach((cells, i) => {
      const r = mapInventoryRow(cells, i + 2, cols);
      if (r === null) empty++;
      else if (r.ok) rows.push(r.value);
      else problems.push({ row: r.row, name: r.name, reason: r.reason });
    });
    const columns = Object.fromEntries(
      INVENTORY_FIELDS.map((f) => [f, cols[f] >= 0 ? (t.headers[cols[f]] ?? null) : null]),
    ) as Record<InventoryField, string | null>;
    return { t, rows, problems, empty, columns };
  }

  private async existing(tx: Tx, tenantId: string) {
    const all = await tx.product.findMany({
      where: { tenantId, deletedAt: null },
      select: { name: true, sku: true, barcode: true },
    });
    return {
      barcodes: all.flatMap((p) => (p.barcode ? [p.barcode] : [])),
      skus: all.flatMap((p) => (p.sku ? [p.sku] : [])),
      names: all.filter((p) => !p.barcode && !p.sku).map((p) => p.name),
    };
  }

  /** POST /inventory/import/preview: nothing is saved. */
  async preview(a: TenantAuth, file: Buffer | null) {
    const r = await this.read(file);
    const { fresh, skipped } = await withTenant(this.prisma, a.tenantId, async (tx) => dedupeInventoryRows(r.rows, await this.existing(tx, a.tenantId)), {
      userId: a.userId,
    });
    return {
      format: r.t.format,
      rows: r.t.rows.length,
      columns: r.columns,
      sample: fresh.slice(0, 5),
      toImport: fresh.length,
      skipped: skipped.length + r.empty,
      problems: [...r.problems, ...skipped].sort((x, y) => x.row - y.row).slice(0, MAX_ERRORS),
      failed: r.problems.length,
    };
  }

  /** POST /inventory/import: adds the new products, with what's on the shelf as opening stock at the branch. */
  async import(a: TenantAuth, file: Buffer | null, fileName: string | null, branchId: string | undefined) {
    const r = await this.read(file);
    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const branch = await this.branch(tx, a.tenantId, branchId);
        const { fresh, skipped } = dedupeInventoryRows(r.rows, await this.existing(tx, a.tenantId));

        // Categories by name, made when missing (names are unique per salon, case ignored).
        const cats = new Map<string, string>();
        for (const c of await tx.productCategory.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, select: { id: true, name: true } }))
          cats.set(c.name.toLowerCase(), c.id);
        let newCategories = 0;
        for (const row of fresh) {
          if (!row.category || cats.has(row.category.toLowerCase())) continue;
          const id = randomUUID();
          await tx.productCategory.create({ data: { id, tenantId: a.tenantId, name: row.category } });
          cats.set(row.category.toLowerCase(), id);
          newCategories++;
        }

        const products = fresh.map((row) => ({
          id: randomUUID(),
          tenantId: a.tenantId,
          name: row.name,
          sku: row.sku,
          barcode: row.barcode,
          brand: row.brand,
          unit: row.unit,
          categoryId: row.category ? (cats.get(row.category.toLowerCase()) ?? null) : null,
          costPrice: new Prisma.Decimal(row.costPrice ?? 0),
          sellPrice: new Prisma.Decimal(row.sellPrice ?? 0),
          lowStockThreshold: row.lowStock ?? DEFAULT_LOW_STOCK,
          ...(row.sellPrice === null ? { isRetail: false, isProfessional: true } : {}),
        }));
        if (products.length > 0)
          await tx.product.createMany({ data: products }).catch((err: unknown) => {
            if (pgErrorCode(err) === PG.uniqueViolation)
              throw new ConflictException({ code: "DUPLICATE", message: "Products were added while importing: try again" });
            throw err;
          });
        const opening = fresh.flatMap((row, i) =>
          row.quantity && Number(row.quantity) > 0
            ? [{
                tenantId: a.tenantId,
                productId: products[i]!.id,
                branchId: branch.id,
                qtyChange: new Prisma.Decimal(row.quantity),
                reason: "adjustment" as const,
                note: "Opening stock",
                createdBy: a.userId || null,
              }]
            : [],
        );
        if (opening.length > 0) await tx.stockMovement.createMany({ data: opening });

        const result = {
          imported: products.length,
          skipped: skipped.length + r.empty,
          failed: r.problems.length,
          withStock: opening.length,
          newCategories,
          branch: branch.name,
        };
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId || null,
          action: "product.import",
          entity: "product",
          entityId: null,
          ip: a.ip,
          diff: { fileName, ...result } as Prisma.InputJsonValue,
        });
        return { ...result, problems: [...r.problems, ...skipped].sort((x, y) => x.row - y.row).slice(0, MAX_ERRORS) };
      },
      { userId: a.userId, timeout: 60_000 },
    );
    if (out.imported > 0) this.realtime.toTenant(a.tenantId, "inventory.changed", {});
    return out;
  }

  /** GET /inventory/import/template: the columns to fill in, with one example row. */
  async template(): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Products");
    ws.addRow(INVENTORY_FIELDS.map((f) => INVENTORY_HEADERS[f]));
    const example: Record<InventoryField, string | number> = {
      name: "Argan oil 100 ml",
      sku: "AO-100",
      barcode: "4006381333931",
      category: "Hair care",
      brand: "Moroccanoil",
      unit: "pcs",
      quantity: 12,
      lowStock: 3,
      costPrice: 8.5,
      sellPrice: 24,
    };
    ws.addRow(INVENTORY_FIELDS.map((f) => example[f]));
    ws.getRow(1).font = { bold: true };
    ws.columns.forEach((c, i) => (c.width = WIDTH[INVENTORY_FIELDS[i]!]));
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  /** GET /inventory/export: every product (active or not) with its stock at the branch. */
  async export(a: TenantAuth, format: "xlsx" | "csv", branchId: string | undefined) {
    const { branch, rows } = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const branch = await this.branch(tx, a.tenantId, branchId);
        const products = await tx.product.findMany({
          where: { tenantId: a.tenantId, deletedAt: null },
          include: { category: { select: { name: true } } },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        });
        const levels = await tx.stockLevel.findMany({ where: { tenantId: a.tenantId, branchId: branch.id }, select: { productId: true, qty: true } });
        const qty = new Map(levels.map((l) => [l.productId, l.qty]));
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId || null,
          action: "product.export",
          entity: "product",
          entityId: null,
          ip: a.ip,
          diff: { format, branch: branch.name, rows: products.length },
        });
        return {
          branch,
          rows: products.map((p) => {
            const v: Record<InventoryField, string | number> = {
              name: p.name,
              sku: p.sku ?? "",
              barcode: p.barcode ?? "",
              category: p.category?.name ?? "",
              brand: p.brand ?? "",
              unit: p.unit,
              quantity: Number(qtyText(qty.get(p.id) ?? 0)),
              lowStock: p.lowStockThreshold,
              costPrice: Number(p.costPrice),
              sellPrice: Number(p.sellPrice),
            };
            return INVENTORY_FIELDS.map((f) => v[f]);
          }),
        };
      },
      { userId: a.userId },
    );
    const headers = INVENTORY_FIELDS.map((f) => INVENTORY_HEADERS[f]);
    const slug = branch.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "branch";
    const day = new Date().toISOString().slice(0, 10);
    if (format === "csv") {
      const body = [headers, ...rows].map((r) => r.map((c) => csvCell(String(c))).join(",")).join("\r\n");
      return { name: `products-${slug}-${day}.csv`, type: "text/csv; charset=utf-8", body: Buffer.from(`\ufeff${body}\r\n`) };
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Products");
    ws.addRow(headers);
    ws.getRow(1).font = { bold: true };
    for (const r of rows) ws.addRow(r);
    ws.columns.forEach((c, i) => (c.width = WIDTH[INVENTORY_FIELDS[i]!]));
    return {
      name: `products-${slug}-${day}.xlsx`,
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      body: Buffer.from(await wb.xlsx.writeBuffer()),
    };
  }
}
