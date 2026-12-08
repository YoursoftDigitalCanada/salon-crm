// The salon's WhatsApp menu and booking Flow, in the client's language (PLAN.md §2I "Book via WhatsApp, structured",
// review log #60): "Hi" → a list (Book / My bookings / Prices / Location / Talk to us); Book opens the booking Flow,
// whose screens ask our endpoint for live services, staff, days and times. Meta's limits: a list's button 20 characters,
// row titles 24, descriptions 72; a Flow's footer label 35, dropdown and date labels 20 and 40, an opt-in 120.
import type { MessageLocale } from "./message-templates";

/** What a client writes to get the menu: a greeting or "menu", alone (case, accents and punctuation aside). */
const GREETINGS = new Set(["hi", "hii", "hiii", "hello", "hey", "helo", "hola", "bonjour", "salut", "ciao", "ola", "oi", "namaste", "namaskar", "menu", "नमस्ते", "नमस्कार", "हाय", "हैलो"]);
export function isGreeting(text: string | null | undefined): boolean {
  if (!text) return false;
  const w = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{M}]/gu, "")
    .toLowerCase();
  return GREETINGS.has(w) || GREETINGS.has(text.trim().toLowerCase().replace(/[!.?,\s]+$/u, ""));
}

/**
 * The language a greeting is in, when only one language says it that way (Phase 17, review log #79: "Bonjour" from a
 * Canadian number that isn't a client yet gets the French menu); null for "Hi", "menu" and the like, so the salon's
 * language stays.
 */
const GREETING_LOCALE: Record<string, MessageLocale> = {
  bonjour: "fr",
  salut: "fr",
  hola: "es",
  // Only the accented "Olá" is Portuguese; "Ola" and "Oi" (also Spanish, Hinglish, English chat) keep the salon's
  // language (review item 12). Looked up on the unstripped word, so the accent counts.
  olá: "pt",
  ciao: "it",
  namaste: "hi",
  namaskar: "hi",
  नमस्ते: "hi",
  नमस्कार: "hi",
  हाय: "hi",
  हैलो: "hi",
};
/**
 * Where the greeting's language is kept for 24 hours (Redis), per salon and WhatsApp address: the menu, the Flow and the
 * AI read it for a sender without a language of their own (review item 12).
 */
export const waLangHintKey = (tenantId: string, address: string) => `wa:bot:lang:${tenantId}:${address}`;

export function greetingLocale(text: string | null | undefined): MessageLocale | null {
  if (!isGreeting(text)) return null;
  const w = text!
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{M}]/gu, "")
    .toLowerCase();
  return GREETING_LOCALE[w] ?? GREETING_LOCALE[text!.trim().toLowerCase().replace(/[!.?,\s]+$/u, "")] ?? null;
}

export const WA_MENU_ITEMS =["book", "bookings", "prices", "location", "human"] as const;
export type WaMenuItem = (typeof WA_MENU_ITEMS)[number];
/** A menu row's id: `menu:<item>`. */
export const waMenuId = (item: WaMenuItem) => `menu:${item}`;
export function parseWaMenu(id: string | null | undefined): WaMenuItem | null {
  const m = /^menu:([a-z]+)$/.exec(id ?? "");
  return m && (WA_MENU_ITEMS as readonly string[]).includes(m[1]!) ? (m[1] as WaMenuItem) : null;
}

export interface WaBotTexts {
  menu: { body: string; button: string; section: string; rows: Record<WaMenuItem, { title: string; description: string }> };
  /** The message that opens the booking Flow. */
  flow: { body: string; cta: string };
  /** No published Flow: the booking page instead. */
  bookLink: string;
  bookings: { none: string; header: string; line: string };
  prices: { header: string; more: string };
  location: string;
  human: string;
  /** The answer once the Flow has booked; `deposit` follows when one is due (its checkout link). */
  booked: string;
  deposit: string;
  /** The Flow's screens (Meta's character limits in the comment above). */
  screens: {
    servicesTitle: string;
    servicesLabel: string;
    next: string;
    whenTitle: string;
    staff: string;
    anyone: string;
    date: string;
    time: string;
    noTimes: string;
    confirmTitle: string;
    name: string;
    optIn: string;
    book: string;
    taken: string;
  };
}

export const WA_BOT: Record<MessageLocale, WaBotTexts> = {
  en: {
    menu: {
      body: "Hi! Welcome to {{salon}}. How can we help?",
      button: "Menu",
      section: "{{salon}}",
      rows: {
        book: { title: "Book", description: "Pick a service and a time" },
        bookings: { title: "My bookings", description: "Your upcoming visits" },
        prices: { title: "Prices", description: "Our services and prices" },
        location: { title: "Location", description: "Address and directions" },
        human: { title: "Talk to us", description: "Someone from the team will answer" },
      },
    },
    flow: { body: "Book your visit to {{salon}} in a few taps.", cta: "Book now" },
    bookLink: "Book your visit here: {{link}}",
    bookings: { none: "You have no upcoming bookings with {{salon}}.", header: "Your upcoming bookings with {{salon}}:", line: "{{date}} at {{time}}: {{services}}. Change or cancel: {{link}}" },
    prices: { header: "Our prices at {{salon}}:", more: "See everything and book: {{link}}" },
    location: "{{salon}}: {{address}}\n{{map}}",
    human: "Thanks! Someone from {{salon}} will answer you here soon.",
    booked: "Booked! {{salon}}, {{date}} at {{time}}: {{services}}. Change or cancel: {{link}}",
    deposit: "To hold your booking, pay the deposit of {{amount}} here: {{link}}",
    screens: {
      servicesTitle: "Choose services",
      servicesLabel: "Services",
      next: "Continue",
      whenTitle: "Choose a time",
      staff: "With",
      anyone: "Anyone available",
      date: "Day",
      time: "Time",
      noTimes: "No free times that day. Try another day.",
      confirmTitle: "Confirm",
      name: "Your name",
      optIn: "Send me booking updates and reminders from {{salon}} on WhatsApp",
      book: "Book",
      taken: "That time was just taken. Please pick another.",
    },
  },
  fr: {
    menu: {
      body: "Bonjour ! Bienvenue chez {{salon}}. Que pouvons-nous faire pour vous ?",
      button: "Menu",
      section: "{{salon}}",
      rows: {
        book: { title: "Réserver", description: "Choisissez un service et un horaire" },
        bookings: { title: "Mes rendez-vous", description: "Vos prochaines visites" },
        prices: { title: "Tarifs", description: "Nos services et nos prix" },
        location: { title: "Adresse", description: "Adresse et itinéraire" },
        human: { title: "Nous parler", description: "Quelqu'un de l'équipe vous répondra" },
      },
    },
    flow: { body: "Réservez votre visite chez {{salon}} en quelques gestes.", cta: "Réserver" },
    bookLink: "Réservez votre visite ici : {{link}}",
    bookings: { none: "Vous n'avez aucun rendez-vous à venir chez {{salon}}.", header: "Vos prochains rendez-vous chez {{salon}} :", line: "{{date}} à {{time}} : {{services}}. Modifier ou annuler : {{link}}" },
    prices: { header: "Nos tarifs chez {{salon}} :", more: "Tout voir et réserver : {{link}}" },
    location: "{{salon}} : {{address}}\n{{map}}",
    human: "Merci ! Quelqu'un de {{salon}} vous répondra ici bientôt.",
    booked: "C'est réservé ! {{salon}}, {{date}} à {{time}} : {{services}}. Modifier ou annuler : {{link}}",
    deposit: "Pour garder votre rendez-vous, réglez l'acompte de {{amount}} ici : {{link}}",
    screens: {
      servicesTitle: "Choisir les services",
      servicesLabel: "Services",
      next: "Continuer",
      whenTitle: "Choisir un horaire",
      staff: "Avec",
      anyone: "La première personne libre",
      date: "Jour",
      time: "Heure",
      noTimes: "Aucun horaire libre ce jour-là. Essayez un autre jour.",
      confirmTitle: "Confirmer",
      name: "Votre nom",
      optIn: "Envoyez-moi les mises à jour et rappels de {{salon}} sur WhatsApp",
      book: "Réserver",
      taken: "Cet horaire vient d'être pris. Choisissez-en un autre.",
    },
  },
  es: {
    menu: {
      body: "¡Hola! Bienvenido a {{salon}}. ¿En qué podemos ayudarte?",
      button: "Menú",
      section: "{{salon}}",
      rows: {
        book: { title: "Reservar", description: "Elige un servicio y una hora" },
        bookings: { title: "Mis citas", description: "Tus próximas visitas" },
        prices: { title: "Precios", description: "Nuestros servicios y precios" },
        location: { title: "Ubicación", description: "Dirección y cómo llegar" },
        human: { title: "Hablar con nosotros", description: "Alguien del equipo te responderá" },
      },
    },
    flow: { body: "Reserva tu visita a {{salon}} en unos pocos toques.", cta: "Reservar" },
    bookLink: "Reserva tu visita aquí: {{link}}",
    bookings: { none: "No tienes citas próximas en {{salon}}.", header: "Tus próximas citas en {{salon}}:", line: "{{date}} a las {{time}}: {{services}}. Cambiar o cancelar: {{link}}" },
    prices: { header: "Nuestros precios en {{salon}}:", more: "Ver todo y reservar: {{link}}" },
    location: "{{salon}}: {{address}}\n{{map}}",
    human: "¡Gracias! Alguien de {{salon}} te responderá aquí pronto.",
    booked: "¡Reservado! {{salon}}, {{date}} a las {{time}}: {{services}}. Cambiar o cancelar: {{link}}",
    deposit: "Para mantener tu reserva, paga el depósito de {{amount}} aquí: {{link}}",
    screens: {
      servicesTitle: "Elige servicios",
      servicesLabel: "Servicios",
      next: "Continuar",
      whenTitle: "Elige una hora",
      staff: "Con",
      anyone: "Cualquiera disponible",
      date: "Día",
      time: "Hora",
      noTimes: "No hay horas libres ese día. Prueba otro día.",
      confirmTitle: "Confirmar",
      name: "Tu nombre",
      optIn: "Envíame avisos y recordatorios de mis citas en {{salon}} por WhatsApp",
      book: "Reservar",
      taken: "Esa hora se acaba de ocupar. Elige otra.",
    },
  },
  pt: {
    menu: {
      body: "Olá! Bem-vindo ao {{salon}}. Como podemos ajudar?",
      button: "Menu",
      section: "{{salon}}",
      rows: {
        book: { title: "Agendar", description: "Escolha um serviço e um horário" },
        bookings: { title: "Meus agendamentos", description: "Suas próximas visitas" },
        prices: { title: "Preços", description: "Nossos serviços e preços" },
        location: { title: "Localização", description: "Endereço e como chegar" },
        human: { title: "Falar conosco", description: "Alguém da equipe vai responder" },
      },
    },
    flow: { body: "Agende sua visita ao {{salon}} em poucos toques.", cta: "Agendar" },
    bookLink: "Agende sua visita aqui: {{link}}",
    bookings: { none: "Você não tem agendamentos futuros no {{salon}}.", header: "Seus próximos agendamentos no {{salon}}:", line: "{{date}} às {{time}}: {{services}}. Alterar ou cancelar: {{link}}" },
    prices: { header: "Nossos preços no {{salon}}:", more: "Veja tudo e agende: {{link}}" },
    location: "{{salon}}: {{address}}\n{{map}}",
    human: "Obrigado! Alguém do {{salon}} vai responder aqui em breve.",
    booked: "Reservado! {{salon}}, {{date}} às {{time}}: {{services}}. Alterar ou cancelar: {{link}}",
    deposit: "Para manter sua reserva, pague o sinal de {{amount}} aqui: {{link}}",
    screens: {
      servicesTitle: "Escolha os serviços",
      servicesLabel: "Serviços",
      next: "Continuar",
      whenTitle: "Escolha um horário",
      staff: "Com",
      anyone: "Qualquer pessoa livre",
      date: "Dia",
      time: "Horário",
      noTimes: "Sem horários livres nesse dia. Tente outro dia.",
      confirmTitle: "Confirmar",
      name: "Seu nome",
      optIn: "Envie-me avisos e lembretes dos meus agendamentos no {{salon}} pelo WhatsApp",
      book: "Agendar",
      taken: "Esse horário acabou de ser ocupado. Escolha outro.",
    },
  },
  it: {
    menu: {
      body: "Ciao! Benvenuto da {{salon}}. Come possiamo aiutarti?",
      button: "Menu",
      section: "{{salon}}",
      rows: {
        book: { title: "Prenota", description: "Scegli un servizio e un orario" },
        bookings: { title: "Le mie prenotazioni", description: "Le tue prossime visite" },
        prices: { title: "Prezzi", description: "I nostri servizi e prezzi" },
        location: { title: "Dove siamo", description: "Indirizzo e indicazioni" },
        human: { title: "Parla con noi", description: "Qualcuno del team ti risponderà" },
      },
    },
    flow: { body: "Prenota la tua visita da {{salon}} in pochi tocchi.", cta: "Prenota ora" },
    bookLink: "Prenota la tua visita qui: {{link}}",
    bookings: { none: "Non hai prenotazioni in arrivo da {{salon}}.", header: "Le tue prossime prenotazioni da {{salon}}:", line: "{{date}} alle {{time}}: {{services}}. Modifica o annulla: {{link}}" },
    prices: { header: "I nostri prezzi da {{salon}}:", more: "Vedi tutto e prenota: {{link}}" },
    location: "{{salon}}: {{address}}\n{{map}}",
    human: "Grazie! Qualcuno di {{salon}} ti risponderà qui a breve.",
    booked: "Prenotato! {{salon}}, {{date}} alle {{time}}: {{services}}. Modifica o annulla: {{link}}",
    deposit: "Per tenere la prenotazione, paga l'acconto di {{amount}} qui: {{link}}",
    screens: {
      servicesTitle: "Scegli i servizi",
      servicesLabel: "Servizi",
      next: "Continua",
      whenTitle: "Scegli un orario",
      staff: "Con",
      anyone: "Chiunque sia libero",
      date: "Giorno",
      time: "Orario",
      noTimes: "Nessun orario libero quel giorno. Prova un altro giorno.",
      confirmTitle: "Conferma",
      name: "Il tuo nome",
      optIn: "Inviami aggiornamenti e promemoria delle prenotazioni di {{salon}} su WhatsApp",
      book: "Prenota",
      taken: "Quell'orario è appena stato preso. Scegline un altro.",
    },
  },
  hi: {
    menu: {
      body: "नमस्ते! {{salon}} में आपका स्वागत है। हम आपकी कैसे मदद करें?",
      button: "मेन्यू",
      section: "{{salon}}",
      rows: {
        book: { title: "बुक करें", description: "सर्विस और समय चुनें" },
        bookings: { title: "मेरी बुकिंग", description: "आपकी आने वाली विज़िट" },
        prices: { title: "दाम", description: "हमारी सर्विस और दाम" },
        location: { title: "पता", description: "पता और रास्ता" },
        human: { title: "हमसे बात करें", description: "टीम का कोई सदस्य जवाब देगा" },
      },
    },
    flow: { body: "{{salon}} में अपनी विज़िट कुछ ही टैप में बुक करें।", cta: "अभी बुक करें" },
    bookLink: "अपनी विज़िट यहाँ बुक करें: {{link}}",
    bookings: { none: "{{salon}} में आपकी कोई आने वाली बुकिंग नहीं है।", header: "{{salon}} में आपकी आने वाली बुकिंग:", line: "{{date}}, {{time}}: {{services}}। बदलें या रद्द करें: {{link}}" },
    prices: { header: "{{salon}} के दाम:", more: "सब देखें और बुक करें: {{link}}" },
    location: "{{salon}}: {{address}}\n{{map}}",
    human: "धन्यवाद! {{salon}} से कोई जल्द ही यहाँ जवाब देगा।",
    booked: "बुकिंग हो गई! {{salon}}, {{date}} को {{time}} बजे: {{services}}। बदलें या रद्द करें: {{link}}",
    deposit: "अपनी बुकिंग पक्की रखने के लिए {{amount}} का अग्रिम यहाँ चुकाएँ: {{link}}",
    screens: {
      servicesTitle: "सर्विस चुनें",
      servicesLabel: "सर्विस",
      next: "आगे बढ़ें",
      whenTitle: "समय चुनें",
      staff: "किसके साथ",
      anyone: "जो भी खाली हो",
      date: "दिन",
      time: "समय",
      noTimes: "उस दिन कोई समय खाली नहीं है। कोई और दिन चुनें।",
      confirmTitle: "पक्का करें",
      name: "आपका नाम",
      optIn: "{{salon}} से बुकिंग की जानकारी और रिमाइंडर मुझे WhatsApp पर भेजें",
      book: "बुक करें",
      taken: "यह समय अभी-अभी बुक हो गया। कोई और समय चुनें।",
    },
  },
};

/**
 * Several people share the client's number (a family, acceptance #24): before the booking Flow, the bot asks whom it is
 * for. A list row per person (`person:<client id>`) and one for someone else (`person:new`). Meta's limits: body 1024,
 * button 20, section title 24, row title 24 characters.
 */
export interface WaPersonTexts {
  body: string;
  button: string;
  section: string;
  someoneElse: string;
}
export const WA_PERSON: Record<MessageLocale, WaPersonTexts> = {
  en: { body: "Who is this booking for?", button: "Choose", section: "On this number", someoneElse: "Someone else" },
  fr: { body: "Pour qui est ce rendez-vous ?", button: "Choisir", section: "Sur ce numéro", someoneElse: "Quelqu'un d'autre" },
  es: { body: "¿Para quién es esta reserva?", button: "Elegir", section: "En este número", someoneElse: "Otra persona" },
  pt: { body: "Para quem é este agendamento?", button: "Escolher", section: "Neste número", someoneElse: "Outra pessoa" },
  it: { body: "Per chi è questa prenotazione?", button: "Scegli", section: "Su questo numero", someoneElse: "Qualcun altro" },
  hi: { body: "यह बुकिंग किसके लिए है?", button: "चुनें", section: "इस नंबर पर", someoneElse: "कोई और" },
};
/** A person row's id: `person:<client id>`, or `person:new` for someone else. */
export function parseWaPerson(id: string | null | undefined): string | null {
  const m = /^person:(new|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(id ?? "");
  return m ? m[1]!.toLowerCase() : null;
}
