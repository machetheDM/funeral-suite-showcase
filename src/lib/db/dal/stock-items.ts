import { Prisma, type CaseLineKind, type StockItem, type StockMovement } from "@/generated/prisma/client";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { parseCaseLineKind } from "./shared";

export type StockItemsDal = {
  list(): Promise<StockItem[]>;
  create(input: StockItemInput): Promise<StockItem>;
  /** Goods in. Writes a RECEIVED movement, which raises quantityOnHand in the database. */
  receive(stockItemId: string, quantity: number, notes?: string): Promise<StockMovement>;
  movements(stockItemId: string): Promise<StockMovement[]>;
};

export type StockItemInput = {
  name: string;
  kind: CaseLineKind;
  quantityOnHand: number;
  unitPriceCents?: number | null;
  unit?: string;
  notes?: string;
};

export function makeStockItemsDal(tx: TenantClient, actor: Actor, context: AccessContext): StockItemsDal {
  return {
    async list() {
      // Read on a case file to price a quotation: the price list is open to
      // anybody who works funerals. Changing it is Stock and fleet.
      await assertRole(actor, context, CASE_FILE_ROLES, "StockItem", null, null);
      const rows = await tx.stockItem.findMany({
        orderBy: [{ kind: "asc" }, { name: "asc" }],
      });
      await record(tx, actor, context, "READ", "StockItem", null, {
        count: rows.length,
      });
      return rows;
    },
    async create(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "StockItem");
      const kind = parseCaseLineKind(input.kind);
      const name = input.name.trim();
      if (!name) {
        throw new Refusal("A stock item needs a name, as recorded.");
      }
      if (!Number.isFinite(input.quantityOnHand) || input.quantityOnHand < 0) {
        throw new Refusal("Quantity on hand cannot be negative.");
      }
      if (
        input.unitPriceCents != null &&
        (!Number.isInteger(input.unitPriceCents) || input.unitPriceCents < 0)
      ) {
        throw new Refusal("Catalogue price must be a whole number of cents, or empty.");
      }
      const opening = new Prisma.Decimal(input.quantityOnHand);
      // An item starts at nothing, and what is already on the shelf is
      // its OPENING movement: the database moves the count from the
      // ledger and from nowhere else (migration 20261022110000).
      const created = await tx.stockItem.create({
        data: {
          tenantId: actor.tenantId,
          name,
          kind,
          quantityOnHand: 0,
          unitPriceCents: input.unitPriceCents ?? null,
          unit: input.unit?.trim() || "each",
          notes: input.notes?.trim() || null,
        },
      });
      if (opening.greaterThan(0)) {
        await tx.stockMovement.create({
          data: {
            tenantId: actor.tenantId,
            stockItemId: created.id,
            kind: "OPENING",
            quantity: opening,
            recordedByUserId: actor.userId,
          },
        });
      }
      const row = await tx.stockItem.findUniqueOrThrow({ where: { id: created.id } });
      await record(tx, actor, context, "CREATE", "StockItem", row.id, { kind });
      return row;
    },
    async receive(stockItemId, quantity, notes) {
      await assertRole(actor, context, CASE_FILE_ROLES, "StockMovement", stockItemId);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new Refusal("Quantity received must be greater than zero.");
      }
      const stock = await tx.stockItem.findUnique({ where: { id: stockItemId } });
      if (!stock) throw new Refusal("Stock item not found in this parlour.");
      const amount = new Prisma.Decimal(quantity);
      // The movement raises the count itself, in the database.
      const row = await tx.stockMovement.create({
        data: {
          tenantId: actor.tenantId,
          stockItemId,
          kind: "RECEIVED",
          quantity: amount,
          notes: notes?.trim() || null,
          recordedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "StockMovement", row.id, {
        stockItemId,
        kind: "RECEIVED",
      });
      return row;
    },
    async movements(stockItemId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "StockMovement", stockItemId);
      const rows = await tx.stockMovement.findMany({
        where: { stockItemId },
        orderBy: { createdAt: "desc" },
      });
      await record(tx, actor, context, "READ", "StockMovement", stockItemId, {
        count: rows.length,
      });
      return rows;
    },
  };
}
