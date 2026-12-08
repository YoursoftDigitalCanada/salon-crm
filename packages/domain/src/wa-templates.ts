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

/** A waitlist offer's answers (review log #68): take the time, or keep waiting for another. */
export const WA_WAITLIST_BUTTONS: Record<MessageLocale, [yes: string, no: string]> = {
  en: ["Book it", "No thanks"],
  fr: ["Je le prends", "Non merci"],
  es: ["La quiero", "No, gracias"],
  pt: ["Quero", "Não, obrigado"],
  it: ["Lo prendo", "No, grazie"],
  hi: ["बुक करें", "नहीं, धन्यवाद"],
};

/** Events whose WhatsApp template carries the waitlist answers. */
export const WA_WAITLIST_EVENTS: readonly MessageEvent[] = ["waitlist_offer"];

/** The quick-reply buttons of an event's template, in the language's words (none for most events). */
export function waTemplateButtons(event: MessageEvent, locale: MessageLocale): string[] {
  if (WA_BUTTON_EVENTS.includes(event)) return [...WA_REMINDER_BUTTONS[locale]];
  if (WA_RATING_EVENTS.includes(event)) return [...WA_RATING_BUTTONS[locale]];
  if (WA_WAITLIST_EVENTS.includes(event)) return [...WA_WAITLIST_BUTTONS[locale]];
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

/** A WhatsApp campaign's own marketing template (review log #70): kept under this key, named after the campaign. */
export const WA_CAMPAIGN_WORDS = ["first_name", "client_name", "salon"] as const;
export const waCampaignKey = (campaignId: string) => `campaign:${campaignId}`;
export const waCampaignName = (campaignId: string, version: number) => `campaign_${campaignId.replace(/-/g, "").slice(0, 12)}_v${version}`;

/**
 * Meta's messaging limit (review log #70): how many different people a business may start a message to (outside a
 * customer service window) in a moving 24 hours, shared by the business portfolio's numbers. Meta names the level
 * TIER_50, TIER_250, TIER_2K, TIER_10K, TIER_100K or TIER_UNLIMITED (and TIER_NOT_SET). Unknown or not set: 250, the
 * level every new business portfolio starts at.
 */
export const WA_DEFAULT_LIMIT = 250;
export function waDailyLimit(tier: string | null | undefined): number {
  if (tier === "TIER_UNLIMITED") return Number.POSITIVE_INFINITY;
  const m = /^TIER_(\d+)(K?)$/.exec(tier ?? "");
  if (!m) return WA_DEFAULT_LIMIT;
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

const WORD = /\{\{\s*([a-z_]+)\s*\}\}/g;

export type WaBody = { ok: true; text: string; params: string[] } | { ok: false; error: string };

/** The salon's text in Meta's positional form, with the word behind each slot; or why it can't be a template. */
export function toWaBody(event: MessageEvent, text: string): WaBody {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "Write the message" };
  const bad = unknownWords(event, trimmed);
  if (bad.length) return { ok: false, error: `${bad.length > 1 ? "These aren't words" : "This isn't a word"} this message can use: ${bad.join(", ")}` };
  return waSlots(trimmed);
}

/** A campaign's text as a template (review log #70): its words are the campaign's (the client's name, the salon's). */
export function toWaCampaignBody(text: string): WaBody {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "Write the message" };
  const allowed = new Set<string>(WA_CAMPAIGN_WORDS);
  const bad = [...new Set([...trimmed.matchAll(WORD)].map((m) => m[1]!).filter((w) => !allowed.has(w)))];
  if (bad.length) return { ok: false, error: `${bad.length > 1 ? "These aren't words" : "This isn't a word"} this message can use: ${bad.join(", ")}` };
  return waSlots(trimmed);
}

/** Words to Meta's numbered slots, within Meta's rules (length; no slot at either end; never two side by side). */
function waSlots(trimmed: string): WaBody {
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

const WAITLIST = /^wl:(yes|no):([0-9a-f-]{36}):([0-9a-z]{1,12})$/i;
/**
 * A waitlist offer's button payload: the answer, the waitlist entry and the time offered (base 36 milliseconds), so a
 * tap on an older offer of the same entry can't take a newer one.
 */
export const waWaitlistRef = (waitlistId: string, startsAt: number) => `${waitlistId}:${startsAt.toString(36)}`;
/** A tapped waitlist answer back, or null when it isn't one. */
export function parseWaWaitlist(payload: string | null | undefined): { yes: boolean; waitlistId: string; startsAt: number } | null {
  const m = payload ? WAITLIST.exec(payload) : null;
  return m ? { yes: m[1]!.toLowerCase() === "yes", waitlistId: m[2]!.toLowerCase(), startsAt: parseInt(m[3]!, 36) } : null;
}

/**
 * What each of an event's template buttons sends back when tapped, in the order waTemplateButtons shows them. `ref` is
 * the appointment, or for a waitlist offer `waWaitlistRef(...)`.
 */
export function waButtonPayloads(event: MessageEvent, ref: string): string[] {
  if (WA_BUTTON_EVENTS.includes(event)) return WA_BUTTON_ACTIONS.map((x) => waButtonPayload(x, ref));
  if (WA_RATING_EVENTS.includes(event)) return [5, 4, 3, 2, 1].map((n) => waRatingPayload(n, ref));
  if (WA_WAITLIST_EVENTS.includes(event)) return [`wl:yes:${ref}`, `wl:no:${ref}`];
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
export function waPayloadsFor(event: MessageEvent, ref: string, count: number): string[] {
  const p = waButtonPayloads(event, ref);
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

/** Our answers to a waitlist offer's buttons (review log #68), sent as free text inside the 24 hours. */
export interface WaWaitlistReplies {
  booked: string;
  already: string;
  declined: string;
  /** The offer ran out, or went to someone else, or the entry was changed or removed. */
  gone: string;
  /** Booked by someone else in the meantime: back to waiting. */
  taken: string;
}
export const WA_WAITLIST_REPLIES: Record<MessageLocale, WaWaitlistReplies> = {
  en: {
    booked: "You're booked, {{first_name}}! See you on {{date}} at {{time}} with {{staff}}.",
    already: "You've already booked this time. See you on {{date}} at {{time}}!",
    declined: "No problem, {{first_name}}. You're still on our waitlist, and we'll message you when another time opens up.",
    gone: "Sorry, {{first_name}}, this time is no longer held for you. If you're still on our waitlist, we'll message you when another time opens up.",
    taken: "Sorry, {{first_name}}, that time has just been booked by someone else. You're still on our waitlist, and we'll message you about the next one.",
  },
  fr: {
    booked: "C'est réservé, {{first_name}} ! À {{date}} à {{time}} avec {{staff}}.",
    already: "Vous avez déjà réservé ce créneau. À {{date}} à {{time}} !",
    declined: "Pas de souci, {{first_name}}. Vous restez sur notre liste d'attente et nous vous écrirons dès qu'un autre créneau se libère.",
    gone: "Désolé, {{first_name}}, ce créneau ne vous est plus réservé. Si vous êtes toujours sur notre liste d'attente, nous vous écrirons dès qu'un autre se libère.",
    taken: "Désolé, {{first_name}}, ce créneau vient d'être réservé par quelqu'un d'autre. Vous restez sur notre liste d'attente et nous vous écrirons pour le prochain.",
  },
  es: {
    booked: "¡Reservado, {{first_name}}! Te esperamos el {{date}} a las {{time}} con {{staff}}.",
    already: "Ya reservaste esta hora. ¡Te esperamos el {{date}} a las {{time}}!",
    declined: "Sin problema, {{first_name}}. Sigues en nuestra lista de espera y te escribiremos cuando se libere otra hora.",
    gone: "Lo sentimos, {{first_name}}, esta hora ya no está guardada para ti. Si sigues en nuestra lista de espera, te escribiremos cuando se libere otra.",
    taken: "Lo sentimos, {{first_name}}, otra persona acaba de reservar esa hora. Sigues en nuestra lista de espera y te escribiremos con la próxima.",
  },
  pt: {
    booked: "Agendado, {{first_name}}! Até {{date}} às {{time}} com {{staff}}.",
    already: "Você já agendou este horário. Até {{date}} às {{time}}!",
    declined: "Sem problema, {{first_name}}. Você continua na nossa lista de espera e avisaremos quando abrir outro horário.",
    gone: "Desculpe, {{first_name}}, este horário não está mais reservado para você. Se ainda estiver na nossa lista de espera, avisaremos quando abrir outro.",
    taken: "Desculpe, {{first_name}}, outra pessoa acabou de agendar esse horário. Você continua na nossa lista de espera e avisaremos sobre o próximo.",
  },
  it: {
    booked: "Prenotato, {{first_name}}! Ti aspettiamo {{date}} alle {{time}} con {{staff}}.",
    already: "Hai già prenotato questo orario. Ti aspettiamo {{date}} alle {{time}}!",
    declined: "Nessun problema, {{first_name}}. Resti nella nostra lista d'attesa e ti scriveremo quando si libera un altro posto.",
    gone: "Ci dispiace, {{first_name}}, questo posto non è più riservato per te. Se sei ancora nella nostra lista d'attesa, ti scriveremo quando se ne libera un altro.",
    taken: "Ci dispiace, {{first_name}}, qualcun altro ha appena prenotato quell'orario. Resti nella nostra lista d'attesa e ti scriveremo per il prossimo.",
  },
  hi: {
    booked: "बुक हो गया, {{first_name}}! {{date}} को {{time}} बजे {{staff}} के साथ मिलते हैं।",
    already: "आप यह समय पहले ही बुक कर चुके हैं। {{date}} को {{time}} बजे मिलते हैं!",
    declined: "कोई बात नहीं, {{first_name}}। आप हमारी वेटलिस्ट में बने रहेंगे, और कोई दूसरा समय खाली होते ही हम आपको मैसेज करेंगे।",
    gone: "माफ़ कीजिए, {{first_name}}, यह समय अब आपके लिए नहीं रखा गया है। अगर आप अब भी हमारी वेटलिस्ट में हैं, तो दूसरा समय खाली होते ही हम आपको मैसेज करेंगे।",
    taken: "माफ़ कीजिए, {{first_name}}, यह समय अभी किसी और ने बुक कर लिया। आप हमारी वेटलिस्ट में बने रहेंगे, और अगले समय के बारे में हम आपको मैसेज करेंगे।",
  },
};

/**
 * Our answers to an order from the salon's WhatsApp catalog (review log #72), sent as free text (the client has just
 * written). `received` + `payHere` or `payAtSalon`, then `missing` for what couldn't be ordered; `services` when only
 * services (or nothing we sell any more) were in the cart; `failed` when the order couldn't be taken.
 */
export interface WaOrderReplies {
  received: string;
  payHere: string;
  payAtSalon: string;
  missing: string;
  services: string;
  failed: string;
}
export const WA_ORDER_REPLIES: Record<MessageLocale, WaOrderReplies> = {
  en: {
    received: "Thanks, {{first_name}}! {{salon}} has your order:\n{{items}}\nTotal: {{total}}.",
    payHere: "Pay here: {{link}}",
    payAtSalon: "Pay when you collect it at the salon.",
    missing: "Not available to order here: {{items}}.",
    services: "Services are booked rather than ordered, {{first_name}}. Choose a time here: {{link}}",
    failed: "Sorry, {{first_name}}, we couldn't take this order. Someone from {{salon}} will reply here.",
  },
  fr: {
    received: "Merci, {{first_name}} ! {{salon}} a bien reçu votre commande :\n{{items}}\nTotal : {{total}}.",
    payHere: "Payez ici : {{link}}",
    payAtSalon: "Vous paierez en la récupérant au salon.",
    missing: "Impossible à commander ici : {{items}}.",
    services: "Les prestations se réservent plutôt qu'elles ne se commandent, {{first_name}}. Choisissez un créneau ici : {{link}}",
    failed: "Désolé, {{first_name}}, nous n'avons pas pu prendre cette commande. Quelqu'un de {{salon}} vous répondra ici.",
  },
  es: {
    received: "¡Gracias, {{first_name}}! {{salon}} recibió tu pedido:\n{{items}}\nTotal: {{total}}.",
    payHere: "Paga aquí: {{link}}",
    payAtSalon: "Pagas al recogerlo en el salón.",
    missing: "No se puede pedir aquí: {{items}}.",
    services: "Los servicios se reservan, no se piden, {{first_name}}. Elige una hora aquí: {{link}}",
    failed: "Lo sentimos, {{first_name}}, no pudimos tomar este pedido. Alguien de {{salon}} te responderá aquí.",
  },
  pt: {
    received: "Obrigado, {{first_name}}! {{salon}} recebeu seu pedido:\n{{items}}\nTotal: {{total}}.",
    payHere: "Pague aqui: {{link}}",
    payAtSalon: "Você paga ao retirar no salão.",
    missing: "Não disponível para pedir aqui: {{items}}.",
    services: "Serviços são agendados, não pedidos, {{first_name}}. Escolha um horário aqui: {{link}}",
    failed: "Desculpe, {{first_name}}, não conseguimos registrar este pedido. Alguém do {{salon}} vai responder aqui.",
  },
  it: {
    received: "Grazie, {{first_name}}! {{salon}} ha ricevuto il tuo ordine:\n{{items}}\nTotale: {{total}}.",
    payHere: "Paga qui: {{link}}",
    payAtSalon: "Paghi al ritiro in salone.",
    missing: "Non ordinabile qui: {{items}}.",
    services: "I servizi si prenotano, non si ordinano, {{first_name}}. Scegli un orario qui: {{link}}",
    failed: "Ci dispiace, {{first_name}}, non siamo riusciti a prendere questo ordine. Qualcuno di {{salon}} ti risponderà qui.",
  },
  hi: {
    received: "धन्यवाद, {{first_name}}! {{salon}} को आपका ऑर्डर मिल गया:\n{{items}}\nकुल: {{total}}।",
    payHere: "यहाँ भुगतान करें: {{link}}",
    payAtSalon: "सैलून से लेते समय भुगतान करें।",
    missing: "यहाँ ऑर्डर नहीं हो सकता: {{items}}।",
    services: "{{first_name}}, सर्विसेज़ ऑर्डर नहीं, बुक की जाती हैं। यहाँ समय चुनें: {{link}}",
    failed: "माफ़ कीजिए, {{first_name}}, हम यह ऑर्डर नहीं ले सके। {{salon}} से कोई आपको यहीं जवाब देगा।",
  },
};

/** Our retailer ids in the WhatsApp catalog: "p_" + a product's id, "s_" + a service's. */
export const waRetailerId = (kind: "product" | "service", id: string) => `${kind === "product" ? "p" : "s"}_${id}`;
export function parseWaRetailerId(v: string): { kind: "product" | "service"; id: string } | null {
  const m = /^([ps])_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(v);
  return m ? { kind: m[1] === "p" ? "product" : "service", id: m[2]!.toLowerCase() } : null;
}
