import { Controller, Get, Param, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type GiftCardListQuery, giftCardListSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { GiftCardsService } from "./gift-cards.service";

/**
 * Gift cards (PLAN.md §8 API "/gift-cards"). Cards are made only by selling them at the till (so every one is paid
 * for and in the drawer); the front desk lists them and checks a card by its code (`pos.sell`).
 */
@RequireModule("pos")
@RequirePerm("pos.sell")
@Controller("gift-cards")
export class GiftCardsController {
  constructor(private readonly cards: GiftCardsService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(giftCardListSchema)) q: GiftCardListQuery) {
    return this.cards.list(a as TenantAuth, q);
  }

  @Get(":code")
  byCode(@Auth() a: AuthContext, @Param("code") code: string) {
    return this.cards.byCode(a as TenantAuth, code);
  }
}
