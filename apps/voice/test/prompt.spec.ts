// The receptionist's instructions (calls/prompt.ts), ported from the agent's prompt engine: which prompt for which
// caller, the layers in the agent's order, the agent role only when it isn't already in the prompt, tool rules only
// for the call's tools, and the salon's language (English or Hindi) for the whole call and the greeting.
import { buildCallPrompt, GLOBAL_BLOCKS, languageInstruction, type PromptInput, resolvePromptType, TEMPLATES } from "../src/calls/prompt";

const input = (o: Partial<PromptInput> = {}): PromptInput => ({
  salon: { name: "Glow Studio", businessType: "salon", country: "CA", timezone: "America/Toronto" },
  agent: { name: "Maya", persona: "We are a hair and nails salon in Montreal. Parking is behind the building.", greeting: null, language: "en" },
  caller: null,
  toolNames: ["book_appointment", "transfer_call", "end_call"],
  ...o,
});

describe("call prompt", () => {
  it("picks the agent's inbound prompt for the caller", () => {
    expect(resolvePromptType(null)).toBe("INBOUND_RECEPTIONIST");
    expect(resolvePromptType({ name: "Asha", upcomingAppointment: null })).toBe("INBOUND_SUPPORT");
    expect(resolvePromptType({ name: "Asha", upcomingAppointment: "Tuesday" })).toBe("INBOUND_BOOKING");
  });

  it("builds the layers in the agent's order, with the salon's details filled in", () => {
    const p = buildCallPrompt(input());
    const parts = p.instructions.split("\n\n");
    expect(parts[0]).toBe("Company name: Glow Studio\nIndustry: salon\nCountry: CA\nTimezone: America/Toronto");
    expect(parts[1]).toBe(
      "You are Maya, an AI employee for Glow Studio. This is an inbound call. Agent-specific business instructions are the source of truth: We are a hair and nails salon in Montreal. Parking is behind the building.. Welcome the caller naturally, understand what they need, answer using business knowledge, and help book appointments when appropriate.",
    );
    expect(parts.slice(2, 6)).toEqual(GLOBAL_BLOCKS);
    expect(parts[6]).toMatch(/^Appointment booking: .*\nCall transfer: .*\nCall completion: .*\nGeneral tool rule: /);
    expect(parts[7]).toBe(`Current task: continue this live conversation naturally and accomplish the selected prompt objective.\nOutput rules: speak only what the customer should hear. Never narrate internal actions.\n${languageInstruction("en")}`);
    expect(parts).toHaveLength(8);
    expect(p.instructions).not.toMatch(/\{\{/);
  });

  it("adds the agent role only when the prompt doesn't already hold it, and a default without one", () => {
    // The persona is inside the template, so the agent's role layer is left out (shouldAddAgentRoleLayer).
    expect(buildCallPrompt(input()).instructions.split("We are a hair and nails salon").length).toBe(2);
    const none = buildCallPrompt(input({ agent: { name: "Maya", persona: null, greeting: null, language: "en" } }));
    expect(none.instructions).toContain("source of truth: Follow the business instructions configured for this agent.");
  });

  it("tells a known caller's prompt who they are and when their visit is", () => {
    const p = buildCallPrompt(input({ caller: { name: "Asha Rao", upcomingAppointment: "Tuesday, 9 December 2026 at 10:00 (America/Toronto)" } }));
    expect(p.promptType).toBe("INBOUND_BOOKING");
    expect(p.instructions).toContain(TEMPLATES.INBOUND_BOOKING.replace("{{agent_name}}", "Maya").replace("{{company_name}}", "Glow Studio").split("{{")[0]);
    expect(p.instructions).toContain("Customer name: Asha Rao\nAppointment time: Tuesday, 9 December 2026 at 10:00 (America/Toronto)");
  });

  it("gives tool rules only for the call's tools", () => {
    expect(buildCallPrompt(input({ toolNames: [] })).instructions).not.toMatch(/Appointment booking:|Call transfer:|General tool rule:/);
    const some = buildCallPrompt(input({ toolNames: ["end_call"] })).instructions;
    expect(some).toContain("Call completion:");
    expect(some).not.toContain("Call transfer:");
  });

  it("keeps a Hindi salon's call and greeting in Hindi", () => {
    const p = buildCallPrompt(input({ agent: { name: "Riya", persona: null, greeting: "Namaste, Urban Salon mein aapka swagat hai.", language: "hi-IN" } }));
    expect(p.instructions).toContain("Respond naturally and concisely in Hindi only for the entire response.");
    expect(p.greeting).toBe(
      "Respond naturally and concisely in Hindi only for the entire response. Do not switch languages unless the caller explicitly asks. You are speaking on a phone call. Namaste, Urban Salon mein aapka swagat hai. Do not mention internal setup, tools, or system details. Complete the sentence before stopping. Keep the greeting to one or two short sentences.",
    );
  });

  it("greets as the agent does when the salon set no greeting", () => {
    expect(buildCallPrompt(input()).greeting).toContain("in English only for the entire response. Do not switch languages unless the caller explicitly asks. You are speaking on a phone call. Greet the caller briefly and ask how you can help.");
  });
});
