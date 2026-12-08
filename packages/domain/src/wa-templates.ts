// WhatsApp templates from the salon's own words (Phase 11, PLAN.md review log #55). Our texts use words like
// {{client_name}}; a WhatsApp template must use positional slots {{1}}, {{2}}… in order, with an example for each, and
// Meta's review refuses a template that starts or ends with a slot or has two slots side by side (read literally: text,
// even a full stop, after the last slot is an end that isn't a slot; Meta's own reason shows if its review disagrees)
// (…/whatsapp/templates/overview, …/templates/template-review). So the text is turned into that form, keeping which
// word fills each slot, and the words are filled in at send time.
import { MARKETING_FOOTER, MESSAGE_EVENTS, type MessageEvent, type MessageLocale, renderTemplate, unknownWords } from "./message-templates";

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

/** Events whose WhatsApp template has the bill's PDF at the top (the e-bill, review log #58). */
export const WA_DOCUMENT_EVENTS: readonly MessageEvent[] = ["payment_receipt"];

/** Events whose WhatsApp template carries the Confirm / Reschedule / Cancel buttons. */
export const WA_BUTTON_EVENTS: readonly MessageEvent[] = ["reminder_24h", "reminder_1h"];

/**
 * The review request's rating buttons (review log #64), best first: a template may carry up to ten quick replies of at
 * most 25 characters; past three, WhatsApp shows two and a "See all options" button (…/templates/components), so the
 * two happiest are one tap away. Tied to a visit and with nothing to sell, it stays a utility template ("Feedback
 * Surveys", …/template-categorization).
 */
export const WA_RATING_BUTTONS: Record<MessageLocale, [five: string, four: string, three: string, two: string, one: string]> = {
  en: ["⭐⭐⭐⭐⭐ Loved it", "⭐⭐⭐⭐ Good", "⭐⭐⭐ OK", "⭐⭐ Not great", "⭐ Bad"],
  fr: ["⭐⭐⭐⭐⭐ Adoré", "⭐⭐⭐⭐ Bien", "⭐⭐⭐ Correct", "⭐⭐ Moyen", "⭐ Mauvais"],
  es: ["⭐⭐⭐⭐⭐ Me encantó", "⭐⭐⭐⭐ Bien", "⭐⭐⭐ Normal", "⭐⭐ Regular", "⭐ Mal"],
  pt: ["⭐⭐⭐⭐⭐ Adorei", "⭐⭐⭐⭐ Bom", "⭐⭐⭐ Normal", "⭐⭐ Fraco", "⭐ Ruim"],
  it: ["⭐⭐⭐⭐⭐ Fantastico", "⭐⭐⭐⭐ Buono", "⭐⭐⭐ Normale", "⭐⭐ Così così", "⭐ Pessimo"],
  hi: ["⭐⭐⭐⭐⭐ बहुत बढ़िया", "⭐⭐⭐⭐ अच्छा", "⭐⭐⭐ ठीक-ठाक", "⭐⭐ ख़ास नहीं", "⭐ खराब"],
};

/** Events whose WhatsApp template carries the rating buttons. */
export const WA_RATING_EVENTS: readonly MessageEvent[] = ["review_request"];

/** The quick-reply buttons of an event's template, in the language's words (none for most events). */
export function waTemplateButtons(event: MessageEvent, locale: MessageLocale): string[] {
  if (WA_BUTTON_EVENTS.includes(event)) return [...WA_REMINDER_BUTTONS[locale]];
  if (WA_RATING_EVENTS.includes(event)) return [...WA_RATING_BUTTONS[locale]];
  return [];
}

/**
 * What a marketing template adds so every message meets CASL (review log #65): a footer naming the salon ("Sent by …",
 * Meta's footer is text only, at most 60 characters) and an "Unsubscribe" link button to the client's own unsubscribe
 * page, which also shows the salon's address and phone. A template can't carry the salon's full details and a link in
 * its words, so the Regulations' s.2(2) applies: the details and the unsubscribe on a page "by means of a link that is
 * clearly and prominently set out in the message". The link's last part is the client's token, filled in at send time.
 */
export function waMarketingParts(locale: MessageLocale, salon: string, bookingUrl: string) {
  const w = MARKETING_FOOTER[locale];
  return {
    footer: renderTemplate(w.sentBy, { salon }).slice(0, 60),
    link: { text: w.unsubscribe, url: `${bookingUrl.replace(/\/$/, "")}/unsubscribe/{{1}}`, example: "0123456789abcdef.example" },
  };
}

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

/* ---------------- sending (PLAN.md review log #56) ---------------- */

/** What a reminder's buttons do, in the order WA_REMINDER_BUTTONS shows them. */
export const WA_BUTTON_ACTIONS = ["confirm", "reschedule", "cancel"] as const;
export type WaButtonAction = (typeof WA_BUTTON_ACTIONS)[number];

const PAYLOAD = /^appt:(confirm|reschedule|cancel):([0-9a-f-]{36})$/i;
/** A reminder button's payload: comes back in the webhook when the client taps it (at most 256 characters). */
export const waButtonPayload = (action: WaButtonAction, appointmentId: string) => `appt:${action}:${appointmentId}`;
/** A tapped button's payload back, or null when it isn't one of ours. */
export function parseWaButton(payload: string | null | undefined): { action: WaButtonAction; appointmentId: string } | null {
  const m = payload ? PAYLOAD.exec(payload) : null;
  return m ? { action: m[1]!.toLowerCase() as WaButtonAction, appointmentId: m[2]!.toLowerCase() } : null;
}

const RATING = /^rate:([1-5]):([0-9a-f-]{36})$/i;
/** A rating button's payload: the stars and the visit. */
export const waRatingPayload = (rating: number, appointmentId: string) => `rate:${rating}:${appointmentId}`;
/** A tapped rating button back, or null when it isn't one. */
export function parseWaRating(payload: string | null | undefined): { rating: number; appointmentId: string } | null {
  const m = payload ? RATING.exec(payload) : null;
  return m ? { rating: Number(m[1]), appointmentId: m[2]!.toLowerCase() } : null;
}

/** What each of an event's template buttons sends back when tapped, in the order waTemplateButtons shows them. */
export function waButtonPayloads(event: MessageEvent, appointmentId: string): string[] {
  if (WA_BUTTON_EVENTS.includes(event)) return WA_BUTTON_ACTIONS.map((x) => waButtonPayload(x, appointmentId));
  if (WA_RATING_EVENTS.includes(event)) return [5, 4, 3, 2, 1].map((n) => waRatingPayload(n, appointmentId));
  return [];
}

/**
 * The value for each slot, in order. A slot can't be left out the way a word can in other channels (it is part of the
 * approved text), so an empty value is sent as "-".
 */
export const waParams = (params: readonly string[], vars: Partial<Record<string, string | number | null | undefined>>) =>
  params.map((p) => {
    const v = vars[p];
    return v === null || v === undefined || String(v).trim() === "" ? "-" : String(v);
  });

/** What a WhatsApp message in the log carries besides its text: an approved template, or nothing (a free-form reply). */
export interface WaPayload {
  template: string;
  language: string;
  params: string[];
  buttons: string[];
  /** The PDF in the header (the e-bill): a link Meta downloads, and the name the client sees. */
  document?: { link: string; filename: string };
  /** The end of the link button's URL (a marketing message's unsubscribe token), after the quick replies. */
  link?: string;
}

/** A free-form interactive message (a list, a Flow), sent as is: only inside the 24 hours (review log #60). */
export interface WaInteractivePayload {
  interactive: Record<string, unknown>;
}

/** Our answers to a reminder's buttons, sent as free text (the client has just written, so the 24 hours are open). */
export interface WaReplies {
  confirmed: string;
  reschedule: string;
  cancelled: string;
  alreadyCancelled: string;
  tooLateCancel: string;
  tooLateReschedule: string;
  gone: string;
}
export const WA_REPLIES: Record<MessageLocale, WaReplies> = {
  en: {
    confirmed: "Thank you, {{first_name}}! See you on {{date}} at {{time}}.",
    reschedule: "Pick a new time here: {{link}}",
    cancelled: "Your appointment on {{date}} at {{time}} is cancelled. We hope to see you another time.",
    alreadyCancelled: "This appointment is already cancelled.",
    tooLateCancel: "It's too late to cancel by message. Please call {{salon}}{{phone}}.",
    tooLateReschedule: "It's too late to change this appointment by message. Please call {{salon}}{{phone}}.",
    gone: "This appointment can no longer be changed here. Please contact {{salon}}{{phone}}.",
  },
  fr: {
    confirmed: "Merci, {{first_name}} ! À {{date}} à {{time}}.",
    reschedule: "Choisissez un nouvel horaire ici : {{link}}",
    cancelled: "Votre rendez-vous du {{date}} à {{time}} est annulé. À une prochaine fois, nous l'espérons.",
    alreadyCancelled: "Ce rendez-vous est déjà annulé.",
    tooLateCancel: "Il est trop tard pour annuler par message. Merci d'appeler {{salon}}{{phone}}.",
    tooLateReschedule: "Il est trop tard pour modifier ce rendez-vous par message. Merci d'appeler {{salon}}{{phone}}.",
    gone: "Ce rendez-vous ne peut plus être modifié ici. Merci de contacter {{salon}}{{phone}}.",
  },
  es: {
    confirmed: "¡Gracias, {{first_name}}! Te esperamos el {{date}} a las {{time}}.",
    reschedule: "Elige una nueva hora aquí: {{link}}",
    cancelled: "Tu cita del {{date}} a las {{time}} está cancelada. Esperamos verte en otra ocasión.",
    alreadyCancelled: "Esta cita ya está cancelada.",
    tooLateCancel: "Ya es tarde para cancelar por mensaje. Llama a {{salon}}{{phone}}.",
    tooLateReschedule: "Ya es tarde para cambiar esta cita por mensaje. Llama a {{salon}}{{phone}}.",
    gone: "Esta cita ya no se puede cambiar aquí. Contacta con {{salon}}{{phone}}.",
  },
  pt: {
    confirmed: "Obrigado, {{first_name}}! Até {{date}} às {{time}}.",
    reschedule: "Escolha um novo horário aqui: {{link}}",
    cancelled: "Seu horário de {{date}} às {{time}} foi cancelado. Esperamos ver você em outra ocasião.",
    alreadyCancelled: "Este horário já está cancelado.",
    tooLateCancel: "Já é tarde para cancelar por mensagem. Ligue para {{salon}}{{phone}}.",
    tooLateReschedule: "Já é tarde para mudar este horário por mensagem. Ligue para {{salon}}{{phone}}.",
    gone: "Este horário não pode mais ser alterado aqui. Fale com {{salon}}{{phone}}.",
  },
  it: {
    confirmed: "Grazie, {{first_name}}! Ti aspettiamo {{date}} alle {{time}}.",
    reschedule: "Scegli un nuovo orario qui: {{link}}",
    cancelled: "Il tuo appuntamento di {{date}} alle {{time}} è annullato. Speriamo di rivederti presto.",
    alreadyCancelled: "Questo appuntamento è già annullato.",
    tooLateCancel: "È troppo tardi per annullare con un messaggio. Chiama {{salon}}{{phone}}.",
    tooLateReschedule: "È troppo tardi per cambiare questo appuntamento con un messaggio. Chiama {{salon}}{{phone}}.",
    gone: "Questo appuntamento non si può più cambiare qui. Contatta {{salon}}{{phone}}.",
  },
  hi: {
    confirmed: "धन्यवाद, {{first_name}}! {{date}} को {{time}} बजे मिलते हैं।",
    reschedule: "नया समय यहाँ चुनें: {{link}}",
    cancelled: "{{date}} को {{time}} बजे का आपका अपॉइंटमेंट रद्द हो गया है। फिर मिलेंगे।",
    alreadyCancelled: "यह अपॉइंटमेंट पहले ही रद्द हो चुका है।",
    tooLateCancel: "मैसेज से रद्द करने में अब देर हो गई है। कृपया {{salon}}{{phone}} पर कॉल करें।",
    tooLateReschedule: "मैसेज से यह अपॉइंटमेंट बदलने में अब देर हो गई है। कृपया {{salon}}{{phone}} पर कॉल करें।",
    gone: "यह अपॉइंटमेंट अब यहाँ नहीं बदला जा सकता। कृपया {{salon}}{{phone}} से संपर्क करें।",
  },
};

/** The payloads to send with an approved template that has `count` quick replies: none unless they match ours. */
export function waPayloadsFor(event: MessageEvent, appointmentId: string, count: number): string[] {
  const p = waButtonPayloads(event, appointmentId);
  return p.length === count ? p : [];
}

/** Our answers to a rating tap, sent as free text (the client has just written, so the 24 hours are open). */
export interface WaRatingReplies {
  /** 4–5 stars and the salon has a Google page. */
  google: string;
  /** 3 stars, or happy with no Google page. */
  thanks: string;
  /** 1–2 stars: someone will be in touch. */
  sorry: string;
  already: string;
  gone: string;
}
export const WA_RATING_REPLIES: Record<MessageLocale, WaRatingReplies> = {
  en: {
    google: "Thank you, {{first_name}}! Would you share it on Google too? It helps {{salon}} a lot: {{link}}",
    thanks: "Thank you for your rating, {{first_name}}! Anything else you'd like to tell us, just reply here.",
    sorry: "We're sorry, {{first_name}}. Someone from {{salon}} will be in touch to make it right. You can also tell us what happened here.",
    already: "You've already rated this visit. Thank you!",
    gone: "This visit can't be rated any more. Thank you all the same!",
  },
  fr: {
    google: "Merci, {{first_name}} ! Voudriez-vous aussi le dire sur Google ? Cela aide beaucoup {{salon}} : {{link}}",
    thanks: "Merci pour votre note, {{first_name}} ! Pour nous en dire plus, répondez simplement ici.",
    sorry: "Nous sommes désolés, {{first_name}}. Quelqu'un de {{salon}} vous contactera pour arranger cela. Vous pouvez aussi nous raconter ce qui s'est passé ici.",
    already: "Vous avez déjà noté cette visite. Merci !",
    gone: "Cette visite ne peut plus être notée. Merci quand même !",
  },
  es: {
    google: "¡Gracias, {{first_name}}! ¿Lo compartirías también en Google? Ayuda mucho a {{salon}}: {{link}}",
    thanks: "¡Gracias por tu valoración, {{first_name}}! Si quieres contarnos algo más, responde aquí.",
    sorry: "Lo sentimos, {{first_name}}. Alguien de {{salon}} se pondrá en contacto para solucionarlo. También puedes contarnos aquí qué pasó.",
    already: "Ya valoraste esta visita. ¡Gracias!",
    gone: "Esta visita ya no se puede valorar. ¡Gracias de todos modos!",
  },
  pt: {
    google: "Obrigado, {{first_name}}! Pode compartilhar no Google também? Ajuda muito o {{salon}}: {{link}}",
    thanks: "Obrigado pela sua avaliação, {{first_name}}! Se quiser contar mais, é só responder aqui.",
    sorry: "Sentimos muito, {{first_name}}. Alguém do {{salon}} vai entrar em contato para resolver. Você também pode nos contar aqui o que aconteceu.",
    already: "Você já avaliou esta visita. Obrigado!",
    gone: "Esta visita não pode mais ser avaliada. Obrigado mesmo assim!",
  },
  it: {
    google: "Grazie, {{first_name}}! Lo condivideresti anche su Google? Aiuta molto {{salon}}: {{link}}",
    thanks: "Grazie per il tuo voto, {{first_name}}! Se vuoi dirci altro, rispondi pure qui.",
    sorry: "Ci dispiace, {{first_name}}. Qualcuno di {{salon}} ti contatterà per rimediare. Puoi anche raccontarci qui cosa è successo.",
    already: "Hai già valutato questa visita. Grazie!",
    gone: "Questa visita non si può più valutare. Grazie comunque!",
  },
  hi: {
    google: "धन्यवाद, {{first_name}}! क्या आप इसे Google पर भी लिखेंगे? इससे {{salon}} को बहुत मदद मिलती है: {{link}}",
    thanks: "रेटिंग के लिए धन्यवाद, {{first_name}}! कुछ और बताना हो तो यहीं जवाब दें।",
    sorry: "हमें खेद है, {{first_name}}। {{salon}} से कोई आपसे संपर्क करके इसे ठीक करेगा। आप यहाँ भी बता सकते हैं कि क्या हुआ।",
    already: "आप इस विज़िट को पहले ही रेटिंग दे चुके हैं। धन्यवाद!",
    gone: "इस विज़िट को अब रेटिंग नहीं दी जा सकती। फिर भी धन्यवाद!",
  },
};
