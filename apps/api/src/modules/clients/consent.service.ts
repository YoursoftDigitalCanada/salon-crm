import { randomBytes } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type ConsentFormCreate, type ConsentFormUpdate, type ConsentSign, consentHtmlToText, consentTextToHtml } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { PRIVATE_PREFIX, STORAGE, type StorageProvider } from "../storage/storage.provider";
import { ClientFilesService } from "./client-files.service";
import { ClientsService } from "./clients.service";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SIGNATURE_MAX_BYTES = 512 * 1024;
const formNotFound = (field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: "Consent form not found", ...(field ? { fields: { [field]: ["Consent form not found"] } } : {}) });
const badSignature = (message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { signature: [message] } });

type Form = Prisma.ConsentFormGetPayload<object>;
const formOut = (f: Form, signatures?: number) => ({
  id: f.id,
  name: f.name,
  body: consentHtmlToText(f.bodyHtml),
  bodyHtml: f.bodyHtml,
  isActive: f.isActive,
  ...(signatures !== undefined ? { signatures, locked: signatures > 0 } : {}),
  createdAt: f.createdAt,
  updatedAt: f.updatedAt,
});

/** A drawn signature: a real PNG of a sensible size, read from its header rather than trusted from the data URL. */
export function checkSignature(png: Buffer): void {
  if (png.length === 0) throw badSignature("Sign in the box");
  if (png.length > SIGNATURE_MAX_BYTES) throw badSignature("The signature image is too large");
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG) || png.subarray(12, 16).toString("latin1") !== "IHDR") throw badSignature("Sign in the box");
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  if (w < 50 || h < 20 || w > 4000 || h > 4000) throw badSignature("Sign in the box");
}

/**
 * Consent forms (PLAN.md §6 client profile "consent forms"; tables consent_forms / consent_signatures in §5). Owners and
 * managers (settings.manage) write the forms; whoever may edit clients collects signatures, e.g. on the front-desk
 * tablet. A form someone has signed keeps its wording: change the text by copying the form. Signatures are records and
 * are never deleted here; they follow the client through merges and leave with the client.
 */
@Injectable()
export class ConsentService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    private readonly clients: ClientsService,
    private readonly files: ClientFilesService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private async form(tx: Tx, tenantId: string, id: string, field?: string) {
    const f = await tx.consentForm.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!f) throw formNotFound(field);
    return f;
  }

  /** Names are unique per salon ignoring case, among forms not removed. */
  private async nameFree(tx: Tx, tenantId: string, name: string, except?: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:consent-form-names`}, 0))`;
    const clash = await tx.consentForm.findFirst({ where: { tenantId, deletedAt: null, name: { equals: name, mode: "insensitive" }, ...(except ? { id: { not: except } } : {}) } });
    if (clash) throw new ConflictException({ code: "NAME_TAKEN", message: "A form with this name already exists", fields: { name: ["A form with this name already exists"] } });
  }

  /* ---------------- forms ---------------- */

  /** Every form for the settings page; ?active=true for the list to sign from. */
  listForms(a: TenantAuth, activeOnly: boolean) {
    return this.tx(a, async (tx) => {
      const forms = await tx.consentForm.findMany({ where: { tenantId: a.tenantId, deletedAt: null, ...(activeOnly ? { isActive: true } : {}) }, orderBy: [{ name: "asc" }, { id: "asc" }] });
      const counts = await tx.consentSignature.groupBy({ by: ["formId"], where: { tenantId: a.tenantId, formId: { in: forms.map((f) => f.id) } }, _count: { _all: true } });
      const by = new Map(counts.map((c) => [c.formId, c._count._all]));
      return { data: forms.map((f) => formOut(f, by.get(f.id) ?? 0)) };
    });
  }

  getForm(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => formOut(await this.form(tx, a.tenantId, id), await tx.consentSignature.count({ where: { tenantId: a.tenantId, formId: id } })));
  }

  createForm(a: TenantAuth, d: ConsentFormCreate) {
    return this.tx(a, async (tx) => {
      await this.nameFree(tx, a.tenantId, d.name);
      const f = await tx.consentForm.create({ data: { tenantId: a.tenantId, name: d.name, bodyHtml: consentTextToHtml(d.body), isActive: d.isActive ?? true } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "consent_form.create", entity: "consent_form", entityId: f.id, ip: a.ip, diff: { after: { name: f.name, isActive: f.isActive } } });
      this.realtime.toTenant(a.tenantId, "settings.changed", { section: "consent-forms" });
      return formOut(f, 0);
    });
  }

  updateForm(a: TenantAuth, id: string, d: ConsentFormUpdate) {
    return this.tx(a, async (tx) => {
      // Locked against a signature arriving at the same moment as a text change.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:consent-form:${id}`}, 0))`;
      const before = await this.form(tx, a.tenantId, id);
      const signatures = await tx.consentSignature.count({ where: { tenantId: a.tenantId, formId: id } });
      const html = d.body !== undefined ? consentTextToHtml(d.body) : undefined;
      if (html !== undefined && html !== before.bodyHtml && signatures > 0)
        throw new ConflictException({
          code: "FORM_SIGNED",
          message: "Clients have signed this form, so its text can't change. Make a copy with the new text and turn this one off.",
          fields: { body: ["Clients have signed this form; make a copy to change the text"] },
        });
      if (d.name !== undefined && d.name !== before.name) await this.nameFree(tx, a.tenantId, d.name, id);
      const data: Prisma.ConsentFormUpdateInput = {};
      if (d.name !== undefined && d.name !== before.name) data.name = d.name;
      if (html !== undefined && html !== before.bodyHtml) data.bodyHtml = html;
      if (d.isActive !== undefined && d.isActive !== before.isActive) data.isActive = d.isActive;
      if (Object.keys(data).length === 0) return formOut(before, signatures);
      const f = await tx.consentForm.update({ where: { id }, data });
      const changed = Object.keys(data).map((k) => (k === "bodyHtml" ? "body" : k));
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "consent_form.update", entity: "consent_form", entityId: id, ip: a.ip, diff: { changed, after: { name: f.name, isActive: f.isActive } } });
      this.realtime.toTenant(a.tenantId, "settings.changed", { section: "consent-forms" });
      return formOut(f, signatures);
    });
  }

  /** Removed from the lists; kept in the database so signed records still show what was signed. */
  removeForm(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const f = await this.form(tx, a.tenantId, id);
      await tx.consentForm.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "consent_form.delete", entity: "consent_form", entityId: id, ip: a.ip, diff: { name: f.name } });
      this.realtime.toTenant(a.tenantId, "settings.changed", { section: "consent-forms" });
    });
  }

  /* ---------------- signatures ---------------- */

  private signatureOut(tenantId: string, s: Prisma.ConsentSignatureGetPayload<{ include: { form: true } }>) {
    return {
      id: s.id,
      form: { id: s.form.id, name: s.form.name, bodyHtml: s.form.bodyHtml, removed: s.form.deletedAt !== null },
      signedAt: s.signedAt,
      signatureUrl: this.files.link(tenantId, s.id, "consent-signatures"),
    };
  }

  /** A client's signed forms, newest first, each with the text they agreed to. */
  signatures(a: TenantAuth, clientId: string) {
    return this.tx(a, async (tx) => {
      await this.clients.visible(tx, a, clientId);
      const rows = await tx.consentSignature.findMany({ where: { tenantId: a.tenantId, clientId }, include: { form: true }, orderBy: [{ signedAt: "desc" }, { id: "desc" }] });
      return { data: rows.map((s) => this.signatureOut(a.tenantId, s)) };
    });
  }

  async sign(a: TenantAuth, clientId: string, d: ConsentSign) {
    const png = Buffer.from(d.signature.slice(d.signature.indexOf(",") + 1), "base64");
    checkSignature(png);
    // Client and form are checked before a byte is stored.
    await this.tx(a, async (tx) => {
      await this.clients.visible(tx, a, clientId);
      const f = await this.form(tx, a.tenantId, d.formId, "formId");
      if (!f.isActive) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "This form is turned off", fields: { formId: ["This form is turned off"] } });
    });
    const key = `${PRIVATE_PREFIX}tenants/${a.tenantId}/clients/${clientId}/consent-${Date.now().toString(36)}-${randomBytes(8).toString("hex")}.png`;
    await this.storage.upload({ key, body: png, contentType: "image/png", contentLength: png.length, metadata: { tenant: a.tenantId, client: clientId } });
    try {
      const out = await this.tx(a, async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:consent-form:${d.formId}`}, 0))`;
        await this.clients.visible(tx, a, clientId);
        const f = await this.form(tx, a.tenantId, d.formId, "formId");
        if (!f.isActive) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "This form is turned off", fields: { formId: ["This form is turned off"] } });
        const s = await tx.consentSignature.create({ data: { tenantId: a.tenantId, formId: f.id, clientId, signatureUrl: key, signedAt: new Date(), ip: a.ip ?? null }, include: { form: true } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "consent.sign", entity: "consent_signature", entityId: s.id, ip: a.ip, diff: { clientId, formId: f.id, form: f.name } });
        return this.signatureOut(a.tenantId, s);
      });
      this.realtime.toTenant(a.tenantId, "clients.changed", { id: clientId });
      return out;
    } catch (err) {
      await this.storage.delete(key).catch(() => undefined); // nothing points at it
      throw err;
    }
  }

  /** The signature image behind a signed link; anything wrong is a plain 404. */
  async open(id: string, q: { t?: string; e?: string; s?: string }): Promise<Buffer | null> {
    const t = this.files.verify("consent-signatures", id, q);
    if (!t) return null;
    const s = await withTenant(this.prisma, t, (tx) => tx.consentSignature.findFirst({ where: { tenantId: t, id, client: { deletedAt: null } } }));
    if (!s || !s.signatureUrl.startsWith(`${PRIVATE_PREFIX}tenants/${t}/`)) return null;
    return this.storage.read(s.signatureUrl);
  }
}
