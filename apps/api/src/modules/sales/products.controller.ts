import { Controller, Get, Inject, Query } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { ZodPipe } from "@salon/server-kit";
import { type ProductLookupQuery, productLookupSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";

/**
 * The till's product lookup (Phase 8 "POS terminal … products, barcode scanner"): active retail products by name,
 * brand, SKU or barcode, or one exact barcode from a scanner. Adding and editing products comes with inventory
 * (Phase 9).
 */
@RequireModule("pos")
@RequirePerm("pos.sell")
@Controller("products")
export class ProductsController {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(productLookupSchema)) f: ProductLookupQuery) {
    const t = a as TenantAuth;
    return withTenant(this.prisma, t.tenantId, async (tx) => {
      const q = f.q?.trim();
      const rows = await tx.product.findMany({
        where: {
          tenantId: t.tenantId,
          deletedAt: null,
          isActive: true,
          isRetail: true,
          ...(f.barcode ? { barcode: f.barcode } : {}),
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: "insensitive" } },
                  { brand: { contains: q, mode: "insensitive" } },
                  { sku: { contains: q, mode: "insensitive" } },
                  { barcode: q },
                ],
              }
            : {}),
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: f.limit,
      });
      return {
        data: rows.map((p) => ({ id: p.id, name: p.name, brand: p.brand, sku: p.sku, barcode: p.barcode, sellPrice: p.sellPrice.toFixed(2), taxRateId: p.taxRateId })),
      };
    });
  }
}
