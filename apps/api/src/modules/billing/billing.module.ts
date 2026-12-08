// Phase 16 (Dev A): SaaS billing's API. BillingService needs the app's own services (audit, realtime, the membership
// cache, the receipts' PDF renderer), so, like the super-admin panel's (admin.module.ts), its controllers and providers
// are registered in AppModule's lists from these two arrays. Dev B's admin services inject BillingService directly.
import type { Provider, Type } from "@nestjs/common";
import { BillingController, BillingWebhooksController, DevBillingController } from "./billing.controller";
import { BillingService } from "./billing.service";

export const BILLING_CONTROLLERS: Type<unknown>[] = [BillingController, BillingWebhooksController, DevBillingController];

export const BILLING_PROVIDERS: Provider[] = [BillingService];
