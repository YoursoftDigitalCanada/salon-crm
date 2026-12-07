// WhatsApp templates from the salon's own words (Phase 11, PLAN.md review log #55). Our texts use words like
// {{client_name}}; a WhatsApp template must use positional slots {{1}}, {{2}}… in order, with an example for each, and
// Meta's review refuses a template that starts or ends with a slot or has two slots side by side (read literally: text,
// even a full stop, after the last slot is an end that isn't a slot; Meta's own reason shows if its review disagrees)
// (…/whatsapp/templates/overview, …/templates/template-review). So the text is turned into that form, keeping which
// word fills each slot, and the words are filled in at send time.
import { MESSAGE_EVENTS, type MessageEvent, type MessageLocale, unknownWords } from "./message-templates";

/** Meta's language code for each of our languages (…/templates/supported-languages). Portuguese: Brazil's. */
export const WA_LANGUAGE: Record<MessageLocale, string> = { en: "en", fr: "fr", es: "es", pt: "pt_BR", it: "it", hi: "hi" };

/** Body text at most 1024 characters (…/templates/components). */
export const WA_BODY_MAX = 1024;

/** The reminder's quick-reply buttons (at most 25 characters each), in each language; their order is their meaning. */
export const WA_REMINDER_BUTTONS: Record<MessageLocale, [confirm: string, reschedule: string, cancel: string]> = {
  en: ["Confirm", "Reschedule", "Cancel"],
  fr: ["Confirmer", "Reprogrammer", "Annuler"],
  es: ["Confirmar", "Cambiar la cita", "Cancelar"],
  pt: ["Confirmar", "Remarcar", "Cancelar"],
  it: ["Conferma", "Sposta", "Annulla"],
  hi: ["पक्का करें", "समय बदलें", "रद्द करें"],
};

/** Events whose WhatsApp template carries the Confirm / Reschedule / Cancel buttons. */
export const WA_BUTTON_EVENTS: readonly MessageEvent[] = ["reminder_24h", "reminder_1h"];

export const waCategory = (event: MessageEvent) => (MESSAGE_EVENTS[event].marketing ? "MARKETING" : "UTILITY");

/** The Meta name of our template for an event: lowercase, with a version (a deleted name can't be reused for 30 days). */
export const waTemplateName = (event: MessageEvent, version: number) => `${event}_v${version}`;

const WORD = /\{\{\s*([a-z_]+)\s*\}\}/g;

export type WaBody = { ok: true; text: string; params: string[] } | { ok: false; error: string };

/** The salon's text in Meta's positional form, with the word behind each slot; or why it can't be a template. */
export function toWaBody(event: MessageEvent, text: string): WaBody {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "Write the message" };
  const bad = unknownWords(event, trimmed);
  if (bad.length) return { ok: false, error: `${bad.length > 1 ? "These aren't words" : "This isn't a word"} this message can use: ${bad.join(", ")}` };
  const params: string[] = [];
  const out = trimmed.replace(WORD, (_, w: string) => {
    params.push(w);
    return `{{${params.length}}}`;
  });
  if (out.length > WA_BODY_MAX) return { ok: false, error: `WhatsApp allows at most ${WA_BODY_MAX} characters` };
  if (/^\{\{\d+\}\}/.test(out) || /\{\{\d+\}\}$/.test(out)) return { ok: false, error: "WhatsApp doesn't accept a message that starts or ends with a word to fill in: add some text before or after it" };
  if (/\}\}\s*\{\{/.test(out)) return { ok: false, error: "WhatsApp doesn't accept two words to fill in side by side: put some text between them" };
  return { ok: true, text: out, params };
}
