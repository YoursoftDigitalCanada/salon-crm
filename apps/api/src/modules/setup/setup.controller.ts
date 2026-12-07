import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type BookingSettingsInput,
  bookingSettingsSchema,
  type ReceiptSettingsInput,
  receiptSettingsSchema,
  type BranchCreate,
  branchCreateSchema,
  branchHoursSchema,
  type BranchUpdate,
  branchUpdateSchema,
  type ClosureCreate,
  closureCreateSchema,
  type ClosureUpdate,
  closureUpdateSchema,
  dateSchema,
  type TaxRateCreate,
  taxPresetSchema,
  type TaxPresetInput,
  taxRateCreateSchema,
  type TaxRateUpdate,
  taxRateUpdateSchema,
} from "@salon/shared";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { SetupService } from "./setup.service";

const id = new ParseUUIDPipe();
const closureQuery = z.object({ branchId: z.string().uuid().optional(), from: dateSchema.optional() });
const t = (a: AuthContext) => a as TenantAuth;

/** PLAN.md §6 "Branches & hours". Reads are open to the whole salon; changes need settings.manage. */
@Controller()
export class SetupController {
  constructor(private readonly setup: SetupService) {}

  @Get("branches")
  branches(@Auth() a: AuthContext) {
    return this.setup.listBranches(t(a));
  }

  @Get("branches/:id")
  branch(@Auth() a: AuthContext, @Param("id", id) bid: string) {
    return this.setup.getBranch(t(a), bid);
  }

  @RequirePerm("settings.manage")
  @Post("branches")
  createBranch(@Auth() a: AuthContext, @Body(new ZodPipe(branchCreateSchema)) body: BranchCreate) {
    return this.setup.createBranch(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Patch("branches/:id")
  updateBranch(@Auth() a: AuthContext, @Param("id", id) bid: string, @Body(new ZodPipe(branchUpdateSchema)) body: BranchUpdate) {
    return this.setup.updateBranch(t(a), bid, body);
  }

  @RequirePerm("settings.manage")
  @Delete("branches/:id")
  @HttpCode(204)
  async removeBranch(@Auth() a: AuthContext, @Param("id", id) bid: string) {
    await this.setup.removeBranch(t(a), bid);
  }

  @RequirePerm("settings.manage")
  @Put("branches/:id/hours")
  hours(@Auth() a: AuthContext, @Param("id", id) bid: string, @Body(new ZodPipe(branchHoursSchema)) body: z.infer<typeof branchHoursSchema>) {
    return this.setup.setHours(t(a), bid, body.days);
  }

  @Get("closures")
  closures(@Auth() a: AuthContext, @Query(new ZodPipe(closureQuery)) q: z.infer<typeof closureQuery>) {
    return this.setup.listClosures(t(a), q);
  }

  @RequirePerm("settings.manage")
  @Post("closures")
  createClosure(@Auth() a: AuthContext, @Body(new ZodPipe(closureCreateSchema)) body: ClosureCreate) {
    return this.setup.createClosure(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Patch("closures/:id")
  updateClosure(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(closureUpdateSchema)) body: ClosureUpdate) {
    return this.setup.updateClosure(t(a), cid, body);
  }

  @RequirePerm("settings.manage")
  @Delete("closures/:id")
  @HttpCode(204)
  async removeClosure(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    await this.setup.removeClosure(t(a), cid);
  }

  @Get("booking-settings")
  bookingSettings(@Auth() a: AuthContext) {
    return this.setup.bookingSettings(t(a));
  }

  @RequirePerm("settings.manage")
  @Put("booking-settings")
  saveBookingSettings(@Auth() a: AuthContext, @Body(new ZodPipe(bookingSettingsSchema)) body: BookingSettingsInput) {
    return this.setup.saveBookingSettings(t(a), body);
  }

  @Get("receipt-settings")
  receiptSettings(@Auth() a: AuthContext) {
    return this.setup.receiptSettings(t(a));
  }

  @RequirePerm("settings.manage")
  @Patch("receipt-settings")
  saveReceiptSettings(@Auth() a: AuthContext, @Body(new ZodPipe(receiptSettingsSchema)) body: ReceiptSettingsInput) {
    return this.setup.saveReceiptSettings(t(a), body);
  }

  @Get("tax-rates")
  taxRates(@Auth() a: AuthContext) {
    return this.setup.listTaxRates(t(a));
  }

  @RequirePerm("settings.manage")
  @Post("tax-rates")
  createTaxRate(@Auth() a: AuthContext, @Body(new ZodPipe(taxRateCreateSchema)) body: TaxRateCreate) {
    return this.setup.createTaxRate(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Post("tax-rates/presets")
  @HttpCode(200)
  applyTaxPreset(@Auth() a: AuthContext, @Body(new ZodPipe(taxPresetSchema)) body: TaxPresetInput) {
    return this.setup.applyTaxPreset(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Patch("tax-rates/:id")
  updateTaxRate(@Auth() a: AuthContext, @Param("id", id) rid: string, @Body(new ZodPipe(taxRateUpdateSchema)) body: TaxRateUpdate) {
    return this.setup.updateTaxRate(t(a), rid, body);
  }

  @RequirePerm("settings.manage")
  @Delete("tax-rates/:id")
  @HttpCode(204)
  async removeTaxRate(@Auth() a: AuthContext, @Param("id", id) rid: string) {
    await this.setup.removeTaxRate(t(a), rid);
  }
}
