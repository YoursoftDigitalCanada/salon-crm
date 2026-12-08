// Phase 17, acceptance #24 "the household": when the caller's number is shared by several clients, the agent is told
// their names and asks who the booking is for, then books for the named person (`person` in book_appointment), or for
// someone new once the caller confirms (`new_person`). The tools run in the API (apps/api/test/household.spec.ts books
// for real); here: the prompt, the tools' shape, and that the voice service passes the choice through unchanged.
import { callTools, type CallPort, ToolRegistry } from "@salon/ai-tools";
import { sharedPhonePrompt } from "../src/calls/customer-memory";
import { callToolDefinitions, remoteCallTools } from "../src/calls/remote-tools";

describe("the household on a call", () => {
  it("the shared-phone rule names everyone, asks who, and says how to book for them or for someone new", () => {
    const p = sharedPhonePrompt(["Anita Rao", "Ravi Rao"]);
    expect(p).toContain("(Anita Rao, Ravi Rao)");
    expect(p).toContain("ask who the call or booking is for");
    expect(p).toContain("first name as `person` in book_appointment");
    expect(p).toContain("If the name isn't one of them, ask again");
    expect(p).toContain("`new_person: true`");
  });

  it("book_appointment takes `person` and `new_person`, both optional", () => {
    const book = callToolDefinitions().find((d) => d.name === "book_appointment")!;
    const params = book.parameters as { properties: Record<string, { type: string }>; required: string[] };
    expect(params.properties.person).toMatchObject({ type: "string" });
    expect(params.properties.new_person).toMatchObject({ type: "boolean" });
    expect(params.required).not.toContain("person");
    expect(params.required).not.toContain("new_person");
  });

  it("find_client on a shared phone gives the names and nobody's details; book passes the person on", async () => {
    const booked: unknown[] = [];
    const port = {
      caller: async () => ({ firstName: "Anita", lastName: null, visits: 0, lastVisit: null, lastServices: null, lastStaff: null, upcoming: 0, household: ["Anita", "Ravi"] }),
      book: async (d: unknown) => {
        booked.push(d);
        return { ref: "A00001", when: "Thu, 10:00", services: "Cut", staff: "Asha", manageUrl: "https://x/manage/1", status: "confirmed", person: "Ravi Rao" };
      },
    } as unknown as CallPort;
    const tools = new ToolRegistry<unknown>(callTools(port));
    const found = await tools.run("find_client", {}, null);
    expect(found).toMatchObject({ success: true, data: { client: null, shared_phone: ["Anita", "Ravi"] } });
    expect(found.message).toContain("Ask who the booking is for");
    expect(JSON.stringify(found)).not.toContain("visits");

    const id = "11111111-1111-4111-8111-111111111111";
    const r = await tools.run("book_appointment", { service_ids: [id], staff_id: "any", starts_at: "2027-01-07T10:00:00+05:30", person: "Ravi" }, null);
    expect(r).toMatchObject({ success: true, data: { ref: "A00001", for: "Ravi Rao" } });
    await tools.run("book_appointment", { service_ids: [id], staff_id: "any", starts_at: "2027-01-07T11:00:00+05:30", person: "Mira Rao", new_person: true }, null);
    expect(booked).toEqual([
      expect.objectContaining({ person: "Ravi", newPerson: undefined }),
      expect.objectContaining({ person: "Mira Rao", newPerson: true }),
    ]);
  });

  it("the voice service sends the person to the API as the model gave it", async () => {
    const seen: unknown[] = [];
    const fake: typeof fetch = async (_url, init) => {
      seen.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ success: true, message: "Booked A00002", data: { ref: "A00002", for: "Mira Rao" } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const tools = remoteCallTools({ apiUrl: "http://api.test", token: "t".repeat(40), tenantId: "t1", callId: "c1", fetch: fake });
    const args = { service_ids: ["s"], staff_id: "any", starts_at: "2027-01-07T11:00:00+05:30", person: "Mira Rao", new_person: true };
    expect(await tools.run("book_appointment", args, null)).toMatchObject({ success: true, data: { for: "Mira Rao" } });
    expect(seen).toEqual([{ tenantId: "t1", callId: "c1", tool: "book_appointment", args }]);
  });
});
