import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type WalletAdjustInput, walletAdjustSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { WalletService } from "./wallet.service";

const id = new ParseUUIDPipe();

/**
 * A client's wallet (PLAN.md §2G "client wallet/credit"). Reading needs `clients.view` (the front desk tells a client
 * what they have); owners and managers adjust it by hand. Credit is bought and spent at the till (POST /sales).
 */
@RequireModule("pos")
@Controller("clients/:id/wallet")
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  @RequirePerm("clients.view")
  @Get()
  history(@Auth() a: AuthContext, @Param("id", id) clientId: string) {
    return this.wallet.history(a as TenantAuth, clientId);
  }

  @RequirePerm("settings.manage")
  @Post()
  adjust(@Auth() a: AuthContext, @Body(new ZodPipe(walletAdjustSchema)) body: WalletAdjustInput, @Param("id", id) clientId: string) {
    return this.wallet.adjust(a as TenantAuth, clientId, body);
  }
}
