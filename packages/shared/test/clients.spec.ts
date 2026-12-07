import { birthdaySchema, clientCreateSchema, clientFilterSchema, clientListQuerySchema, consentHtmlToText, consentTextToHtml, tagCreateSchema } from "../src";

describe("client schemas", () => {
  it("birthday: real dates from 1900 up to today", () => {
    expect(birthdaySchema.safeParse("1990-02-28").success).toBe(true);
    expect(birthdaySchema.safeParse("1900-01-01").success).toBe(true);
    expect(birthdaySchema.safeParse(new Date().toISOString().slice(0, 10)).success).toBe(true);
    for (const bad of ["1899-12-31", "2023-02-29", "1990-13-01", "14/08/1992", new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)])
      expect([bad, birthdaySchema.safeParse(bad).success]).toEqual([bad, false]);
  });

  it("client: trims, lower-cases email, empty strings clear optional fields", () => {
    const p = clientCreateSchema.parse({ firstName: " Priya ", email: " A@B.TEST ", phone: "", birthday: "", lastName: "  " });
    expect(p).toMatchObject({ firstName: "Priya", email: "a@b.test", phone: null, birthday: null });
    expect(clientCreateSchema.safeParse({ firstName: "" }).success).toBe(false);
    expect(clientCreateSchema.safeParse({ firstName: "A", tagIds: Array(51).fill("00000000-0000-4000-8000-000000000000") }).success).toBe(false);
  });

  it("filter: comma lists of tag ids, numbers from the query string, sane ranges", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(clientFilterSchema.parse({ tagIds: `${id}, ${id}`, minVisits: "2", birthdayMonth: "3" })).toMatchObject({ tagIds: [id, id], minVisits: 2, birthdayMonth: 3 });
    expect(clientFilterSchema.safeParse({ minVisits: 3, maxVisits: 2 }).success).toBe(false);
    expect(clientFilterSchema.safeParse({ createdFrom: "2026-02-01", createdTo: "2026-01-31" }).success).toBe(false);
    expect(clientFilterSchema.safeParse({ birthdayMonth: 0 }).success).toBe(false);
    expect(clientListQuerySchema.parse({})).toMatchObject({ sort: "name", page: 1, limit: 50 });
    expect(clientListQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
  });

  it("tag: name required, colour as #rrggbb, lower-cased", () => {
    expect(tagCreateSchema.parse({ name: " VIP ", color: "#AABBCC" })).toEqual({ name: "VIP", color: "#aabbcc" });
    expect(tagCreateSchema.safeParse({ name: "VIP", color: "blue" }).success).toBe(false);
  });
});

describe("consent form text", () => {
  it("escapes everything and keeps paragraphs and line breaks, both ways", () => {
    const text = 'I agree to a patch test <b>48h</b> before colour.\nI\'ll tell staff about allergies & "sensitivities".\n\nSigned below.';
    const html = consentTextToHtml(`  ${text}\r\n\r\n\r\n`.replace("\n\nSigned", "\r\n \r\nSigned"));
    expect(html).toBe("<p>I agree to a patch test &lt;b&gt;48h&lt;/b&gt; before colour.<br>I&#39;ll tell staff about allergies &amp; &quot;sensitivities&quot;.</p><p>Signed below.</p>");
    expect(consentHtmlToText(html)).toBe(text);
    expect(consentTextToHtml("<script>alert(1)</script>")).not.toContain("<script>");
  });
});
