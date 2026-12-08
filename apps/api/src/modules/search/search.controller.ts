import { Controller, Get, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type SearchQuery, searchQuerySchema } from "@salon/shared";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { SearchService } from "./search.service";

/** GET /search?q= (the ⌘K palette). Any member; each group checks the caller's own permissions. */
@Controller("search")
export class SearchController {
  constructor(private readonly search: SearchService) {}

  @Get()
  find(@Auth() a: AuthContext, @Query(new ZodPipe(searchQuerySchema)) q: SearchQuery) {
    return this.search.search(a as TenantAuth, q);
  }
}
