// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// Message templates (PLAN.md §2I "templates per event/channel/locale", §5.9 message_templates; review log #42). The
// twelve events PLAN.md §2I lists, each with the words a salon can put in it (`{{first_name}}`, `{{date}}`…) and a
// default text in each of the app's six languages. The English texts of the confirmation, reminders, thank-you,
// re-activation and birthday messages are Pronto's (`lib/email.ts`, `lib/telegram.ts`), as plain text so one text
// serves email, texts and the bots; the others, and the translations, are ours. A salon can replace any of them for a
// channel and a language (Automations → Templates); a word that isn't the event's is refused when saved.

export const MESSAGE_LOCALES = ["en", "fr", "es", "pt", "it", "hi"] as const;
export type MessageLocale = (typeof MESSAGE_LOCALES)[number];

/** The channels a salon writes its own templates for (WhatsApp uses Meta-approved templates, Phase 11). */
export const TEMPLATE_CHANNELS = ["email", "sms", "telegram", "viber"] as const;
export type TemplateChannel = (typeof TEMPLATE_CHANNELS)[number];

const CLIENT = ["first_name", "client_name", "salon"] as const;
const VISIT = [...CLIENT, "service", "staff", "date", "time", "address"] as const;

export const MESSAGE_EVENTS = {
  booking_confirmed: { audience: "client", marketing: false, vars: VISIT },
  booking_rescheduled: { audience: "client", marketing: false, vars: VISIT },
  booking_cancelled: { audience: "client", marketing: false, vars: VISIT },
  reminder_24h: { audience: "client", marketing: false, vars: VISIT },
  reminder_1h: { audience: "client", marketing: false, vars: VISIT },
  thank_you: { audience: "client", marketing: false, vars: VISIT },
  review_request: { audience: "client", marketing: false, vars: VISIT },
  reactivation: { audience: "client", marketing: true, vars: [...CLIENT, "days"] },
  birthday: { audience: "client", marketing: true, vars: CLIENT },
  /** Phase 11 (review log #66): a service's rebooking interval has passed since the client had it. */
  rebook_due: { audience: "client", marketing: true, vars: [...CLIENT, "service", "staff", "days"] },
  /**
   * Phase 11 (review log #67): a package with sessions left runs out soon; a membership period ends soon. Factual notices
   * about the client's own package or membership (CASL s.6(6)(d)): no consent needed, but the salon's details and the
   * unsubscribe link still go with them (s.6(2) still applies), and an unsubscribed client doesn't get them.
   */
  package_expiring: { audience: "client", marketing: false, notice: true, vars: [...CLIENT, "package", "left", "date"] },
  membership_ending: { audience: "client", marketing: false, notice: true, vars: [...CLIENT, "plan", "date"] },
  /**
   * Phase 11 (review log #68): a time has come free for a client on the waitlist and is held for them until {{until}}
   * (a time of day). An answer to their own request, not marketing; on WhatsApp it carries "Book it" / "No thanks".
   */
  waitlist_offer: { audience: "client", marketing: false, vars: [...VISIT, "until"] },
  /** Phase 11 (review log #69): the stylist replied "late 10" to the team bot; their next client is told. */
  running_late: { audience: "client", marketing: false, vars: [...VISIT, "minutes"] },
  /**
   * Phase 12 (review log #75): a link the caller asked the phone receptionist for (the booking page, their booking's
   * change link, the deposit link, directions). {{what}} names it in the client's language (CALL_LINK_WHAT).
   */
  call_link: { audience: "client", marketing: false, vars: [...CLIENT, "what", "link"] },
  /**
   * Phase 13 (voice): the salon missed the client's call ("sorry we missed you"; the AI calls a known client back);
   * the AI's call reached voicemail and left a message; an AI call that left something to follow up. Service messages
   * about the client's own call, not marketing.
   */
  missed_call: { audience: "client", marketing: false, vars: CLIENT },
  call_voicemail: { audience: "client", marketing: false, vars: CLIENT },
  call_follow_up: { audience: "client", marketing: false, vars: CLIENT },
  payment_receipt: { audience: "client", marketing: false, vars: [...CLIENT, "invoice", "amount"] },
  new_booking: { audience: "team", marketing: false, vars: ["client_name", "salon", "service", "staff", "date", "time"] },
  low_stock: { audience: "team", marketing: false, vars: ["salon", "items"] },
  /** Phase 11 (review log #69): the owner's and managers' morning summary on WhatsApp. */
  daily_summary: { audience: "team", marketing: false, vars: ["salon", "date", "count", "first", "done", "no_shows", "sales"] },
  /** Phase 11 (review log #69): a stylist's appointments tomorrow, the evening before, on WhatsApp. */
  staff_schedule: { audience: "team", marketing: false, vars: ["staff", "salon", "date", "count", "list"] },
} as const satisfies Record<string, { audience: "client" | "team"; marketing: boolean; notice?: boolean; vars: readonly string[] }>;
export type MessageEvent = keyof typeof MESSAGE_EVENTS;
export const MESSAGE_EVENT_KEYS = Object.keys(MESSAGE_EVENTS) as MessageEvent[];

export interface MessageText {
  /** Email only: the subject line. */
  subject: string;
  body: string;
}

/** The default texts. Each uses only its event's words (a unit test checks). */
export const DEFAULT_TEMPLATES: Record<MessageLocale, Record<MessageEvent, MessageText>> = {
  en: {
    booking_confirmed: {
      subject: "Booking confirmed — {{service}} at {{time}}",
      body: "Hi {{first_name}}, your appointment at {{salon}} is confirmed: {{service}} with {{staff}} on {{date}} at {{time}}. See you soon!",
    },
    booking_rescheduled: {
      subject: "Booking moved — {{service}} on {{date}} at {{time}}",
      body: "Hi {{first_name}}, your appointment at {{salon}} has moved: {{service}} with {{staff}} is now on {{date}} at {{time}}.",
    },
    booking_cancelled: {
      subject: "Booking cancelled — {{service}} on {{date}}",
      body: "Hi {{first_name}}, your appointment at {{salon}} for {{service}} on {{date}} at {{time}} has been cancelled. We hope to see you another time.",
    },
    reminder_24h: {
      subject: "Reminder: {{service}} tomorrow at {{time}}",
      body: "Hi {{first_name}}, just a friendly reminder about your appointment tomorrow at {{salon}}: {{service}} with {{staff}} at {{time}}. We look forward to seeing you!",
    },
    reminder_1h: {
      subject: "Reminder: {{service}} in 1 hour at {{time}}",
      body: "Hi {{first_name}}, your appointment at {{salon}} is in 1 hour: {{service}} with {{staff}} at {{time}}. We look forward to seeing you!",
    },
    thank_you: {
      subject: "Thanks for visiting {{salon}}!",
      body: "Hi {{first_name}}, thank you for choosing {{salon}}. We hope to see you again!",
    },
    review_request: {
      subject: "How was your visit to {{salon}}?",
      body: "Hi {{first_name}}, how was your {{service}} with {{staff}}? We'd love to hear what you think. It only takes a minute.",
    },
    reactivation: {
      subject: "{{salon}} misses you — book your next visit",
      body: "Hi {{first_name}}, it's been a while since your last visit to {{salon}}. We'd love to see you again. Book your next appointment anytime — it only takes a minute.",
    },
    rebook_due: {
      subject: "Time for your next {{service}} at {{salon}}?",
      body: "Hi {{first_name}}, it's been {{days}} days since your {{service}} with {{staff}}. Ready for the next one? Book anytime — it only takes a minute.",
    },
    package_expiring: {
      subject: "Your {{package}} at {{salon}} ends on {{date}}",
      body: "Hi {{first_name}}, your {{package}} at {{salon}} ends on {{date}} and you still have {{left}}. Book soon so you don't lose them.",
    },
    membership_ending: {
      subject: "Your {{plan}} membership at {{salon}} ends on {{date}}",
      body: "Hi {{first_name}}, your {{plan}} membership at {{salon}} ends on {{date}}. Renew at your next visit to keep your member prices.",
    },
    waitlist_offer: {
      subject: "A time has opened up at {{salon}}",
      body: "Hi {{first_name}}, a time has opened up for your {{service}} at {{salon}}: {{date}} at {{time}} with {{staff}}. We're holding it for you until {{until}}. Would you like it?",
    },
    running_late: {
      subject: "{{staff}} is running a little late",
      body: "Hi {{first_name}}, {{staff}} is running about {{minutes}} minutes late for your {{service}} at {{time}} today. Sorry for the wait, see you soon at {{salon}}.",
    },
    call_link: {
      subject: "Your link from {{salon}}",
      body: "Hello from {{salon}}! Here is the {{what}} you asked for on the phone: {{link}} Thank you for calling.",
    },
    missed_call: {
      subject: "Sorry we missed your call",
      body: "Hello from {{salon}}! Sorry we missed your call. We will get back to you shortly.",
    },
    call_voicemail: {
      subject: "We tried to call you",
      body: "Hello from {{salon}}! We just tried to call you and left a voicemail. Please call us back when you have a moment. Thank you.",
    },
    call_follow_up: {
      subject: "Following up on your call with {{salon}}",
      body: "Hello from {{salon}}! Thank you for your call. We will follow up with you shortly about what we discussed.",
    },
    birthday: {
      subject: "Happy Birthday from {{salon}}! 🎂",
      body: "Hi {{first_name}}, wishing you a wonderful birthday from the whole team at {{salon}}! To celebrate, come in and treat yourself.",
    },
    payment_receipt: {
      subject: "Your receipt from {{salon}} — {{invoice}}",
      body: "Hi {{first_name}}, thank you for your visit to {{salon}}. Your receipt {{invoice}} comes to {{amount}}.",
    },
    new_booking: {
      subject: "New booking — {{client_name}}, {{date}} at {{time}}",
      body: "New booking at {{salon}}: {{client_name}} for {{service}} with {{staff}} on {{date}} at {{time}}.",
    },
    low_stock: {
      subject: "Running low at {{salon}}",
      body: "Running low at {{salon}}: {{items}}.",
    },
    daily_summary: {
      subject: "Today at {{salon}}: {{count}} appointments",
      body: "Good morning! Today at {{salon}} ({{date}}): {{count}} appointments, the first at {{first}}. Yesterday: {{done}} finished, {{no_shows}} no-shows, {{sales}} in sales.",
    },
    staff_schedule: {
      subject: "Your schedule tomorrow at {{salon}}",
      body: "Hi {{staff}}, your schedule for tomorrow ({{date}}) at {{salon}}: {{count}} appointments. {{list}}. Reply \"tomorrow\" any time to see it again.",
    },
  },
  fr: {
    booking_confirmed: {
      subject: "Rendez-vous confirmé — {{service}} à {{time}}",
      body: "Bonjour {{first_name}}, votre rendez-vous chez {{salon}} est confirmé : {{service}} avec {{staff}} le {{date}} à {{time}}. À bientôt !",
    },
    booking_rescheduled: {
      subject: "Rendez-vous déplacé — {{service}} le {{date}} à {{time}}",
      body: "Bonjour {{first_name}}, votre rendez-vous chez {{salon}} a été déplacé : {{service}} avec {{staff}} est maintenant le {{date}} à {{time}}.",
    },
    booking_cancelled: {
      subject: "Rendez-vous annulé — {{service}} le {{date}}",
      body: "Bonjour {{first_name}}, votre rendez-vous chez {{salon}} pour {{service}} le {{date}} à {{time}} a été annulé. Au plaisir de vous revoir une prochaine fois.",
    },
    reminder_24h: {
      subject: "Rappel : {{service}} demain à {{time}}",
      body: "Bonjour {{first_name}}, petit rappel de votre rendez-vous demain chez {{salon}} : {{service}} avec {{staff}} à {{time}}. Au plaisir de vous voir !",
    },
    reminder_1h: {
      subject: "Rappel : {{service}} dans 1 heure, à {{time}}",
      body: "Bonjour {{first_name}}, votre rendez-vous chez {{salon}} est dans 1 heure : {{service}} avec {{staff}} à {{time}}. Au plaisir de vous voir !",
    },
    thank_you: {
      subject: "Merci de votre visite chez {{salon}} !",
      body: "Bonjour {{first_name}}, merci d'avoir choisi {{salon}}. Au plaisir de vous revoir !",
    },
    review_request: {
      subject: "Comment s'est passée votre visite chez {{salon}} ?",
      body: "Bonjour {{first_name}}, comment s'est passé votre {{service}} avec {{staff}} ? Votre avis nous intéresse, cela ne prend qu'une minute.",
    },
    reactivation: {
      subject: "Vous manquez à {{salon}} — réservez votre prochaine visite",
      body: "Bonjour {{first_name}}, cela fait un moment depuis votre dernière visite chez {{salon}}. Nous serions ravis de vous revoir. Réservez quand vous voulez, cela ne prend qu'une minute.",
    },
    rebook_due: {
      subject: "Le moment de votre prochain rendez-vous {{service}} chez {{salon}} ?",
      body: "Bonjour {{first_name}}, cela fait {{days}} jours depuis votre {{service}} avec {{staff}}. Prêt pour le prochain ? Réservez quand vous voulez, cela ne prend qu'une minute.",
    },
    package_expiring: {
      subject: "Votre {{package}} chez {{salon}} se termine le {{date}}",
      body: "Bonjour {{first_name}}, votre {{package}} chez {{salon}} se termine le {{date}} et il vous reste {{left}}. Réservez vite pour ne pas les perdre.",
    },
    membership_ending: {
      subject: "Votre abonnement {{plan}} chez {{salon}} se termine le {{date}}",
      body: "Bonjour {{first_name}}, votre abonnement {{plan}} chez {{salon}} se termine le {{date}}. Renouvelez-le lors de votre prochaine visite pour garder vos prix membres.",
    },
    waitlist_offer: {
      subject: "Un créneau s'est libéré chez {{salon}}",
      body: "Bonjour {{first_name}}, un créneau s'est libéré pour votre {{service}} chez {{salon}} : {{date}} à {{time}} avec {{staff}}. Nous vous le réservons jusqu'à {{until}}. Le voulez-vous ?",
    },
    running_late: {
      subject: "{{staff}} a un peu de retard",
      body: "Bonjour {{first_name}}, {{staff}} a environ {{minutes}} minutes de retard pour votre {{service}} de {{time}} aujourd'hui. Désolés pour l'attente, à tout de suite chez {{salon}}.",
    },
    call_link: {
      subject: "Votre lien de {{salon}}",
      body: "Bonjour de la part de {{salon}} ! Voici le {{what}} demandé au téléphone : {{link}} Merci de votre appel.",
    },
    missed_call: {
      subject: "Désolés d'avoir manqué votre appel",
      body: "Bonjour de la part de {{salon}} ! Désolés d'avoir manqué votre appel. Nous vous recontactons très bientôt.",
    },
    call_voicemail: {
      subject: "Nous avons essayé de vous appeler",
      body: "Bonjour de la part de {{salon}} ! Nous venons d'essayer de vous appeler et avons laissé un message vocal. Rappelez-nous quand vous aurez un moment. Merci.",
    },
    call_follow_up: {
      subject: "Suite à votre appel avec {{salon}}",
      body: "Bonjour de la part de {{salon}} ! Merci pour votre appel. Nous revenons vers vous très bientôt au sujet de notre échange.",
    },
    birthday: {
      subject: "Joyeux anniversaire de la part de {{salon}} ! 🎂",
      body: "Bonjour {{first_name}}, toute l'équipe de {{salon}} vous souhaite un merveilleux anniversaire ! Pour fêter ça, venez vous faire plaisir.",
    },
    payment_receipt: {
      subject: "Votre reçu de {{salon}} — {{invoice}}",
      body: "Bonjour {{first_name}}, merci de votre visite chez {{salon}}. Votre reçu {{invoice}} s'élève à {{amount}}.",
    },
    new_booking: {
      subject: "Nouveau rendez-vous — {{client_name}}, le {{date}} à {{time}}",
      body: "Nouveau rendez-vous chez {{salon}} : {{client_name}} pour {{service}} avec {{staff}} le {{date}} à {{time}}.",
    },
    low_stock: {
      subject: "Stock bas chez {{salon}}",
      body: "Stock bas chez {{salon}} : {{items}}.",
    },
    daily_summary: {
      subject: "Aujourd'hui chez {{salon}} : {{count}} rendez-vous",
      body: "Bonjour ! Aujourd'hui chez {{salon}} ({{date}}) : {{count}} rendez-vous, le premier à {{first}}. Hier : {{done}} terminés, {{no_shows}} absences, {{sales}} de ventes.",
    },
    staff_schedule: {
      subject: "Votre planning de demain chez {{salon}}",
      body: "Bonjour {{staff}}, votre planning de demain ({{date}}) chez {{salon}} : {{count}} rendez-vous. {{list}}. Répondez « demain » pour le revoir.",
    },
  },
  es: {
    booking_confirmed: {
      subject: "Cita confirmada — {{service}} a las {{time}}",
      body: "Hola {{first_name}}, tu cita en {{salon}} está confirmada: {{service}} con {{staff}} el {{date}} a las {{time}}. ¡Hasta pronto!",
    },
    booking_rescheduled: {
      subject: "Cita cambiada — {{service}} el {{date}} a las {{time}}",
      body: "Hola {{first_name}}, tu cita en {{salon}} ha cambiado: {{service}} con {{staff}} es ahora el {{date}} a las {{time}}.",
    },
    booking_cancelled: {
      subject: "Cita cancelada — {{service}} el {{date}}",
      body: "Hola {{first_name}}, tu cita en {{salon}} para {{service}} el {{date}} a las {{time}} ha sido cancelada. Esperamos verte en otra ocasión.",
    },
    reminder_24h: {
      subject: "Recordatorio: {{service}} mañana a las {{time}}",
      body: "Hola {{first_name}}, te recordamos tu cita de mañana en {{salon}}: {{service}} con {{staff}} a las {{time}}. ¡Te esperamos!",
    },
    reminder_1h: {
      subject: "Recordatorio: {{service}} en 1 hora, a las {{time}}",
      body: "Hola {{first_name}}, tu cita en {{salon}} es en 1 hora: {{service}} con {{staff}} a las {{time}}. ¡Te esperamos!",
    },
    thank_you: {
      subject: "¡Gracias por visitar {{salon}}!",
      body: "Hola {{first_name}}, gracias por elegir {{salon}}. ¡Esperamos verte de nuevo!",
    },
    review_request: {
      subject: "¿Qué tal tu visita a {{salon}}?",
      body: "Hola {{first_name}}, ¿qué tal tu {{service}} con {{staff}}? Nos encantaría saber tu opinión. Solo te llevará un minuto.",
    },
    reactivation: {
      subject: "{{salon}} te echa de menos — reserva tu próxima visita",
      body: "Hola {{first_name}}, ha pasado un tiempo desde tu última visita a {{salon}}. Nos encantaría volver a verte. Reserva tu próxima cita cuando quieras, solo lleva un minuto.",
    },
    rebook_due: {
      subject: "¿Hora de tu próximo {{service}} en {{salon}}?",
      body: "Hola {{first_name}}, han pasado {{days}} días desde tu {{service}} con {{staff}}. ¿Lista para el siguiente? Reserva cuando quieras, solo lleva un minuto.",
    },
    package_expiring: {
      subject: "Tu {{package}} en {{salon}} termina el {{date}}",
      body: "Hola {{first_name}}, tu {{package}} en {{salon}} termina el {{date}} y aún te quedan {{left}}. Reserva pronto para no perderlas.",
    },
    membership_ending: {
      subject: "Tu membresía {{plan}} en {{salon}} termina el {{date}}",
      body: "Hola {{first_name}}, tu membresía {{plan}} en {{salon}} termina el {{date}}. Renuévala en tu próxima visita para mantener tus precios de socio.",
    },
    waitlist_offer: {
      subject: "Se ha liberado una hora en {{salon}}",
      body: "Hola {{first_name}}, se ha liberado una hora para tu {{service}} en {{salon}}: el {{date}} a las {{time}} con {{staff}}. Te la guardamos hasta las {{until}}. ¿La quieres?",
    },
    running_late: {
      subject: "{{staff}} va con un poco de retraso",
      body: "Hola {{first_name}}, {{staff}} va con unos {{minutes}} minutos de retraso para tu {{service}} de las {{time}} de hoy. Perdona la espera, nos vemos pronto en {{salon}}.",
    },
    call_link: {
      subject: "Tu enlace de {{salon}}",
      body: "¡Hola de parte de {{salon}}! Aquí tienes el {{what}} que pediste por teléfono: {{link}} Gracias por llamar.",
    },
    missed_call: {
      subject: "Sentimos no haber atendido tu llamada",
      body: "¡Hola de parte de {{salon}}! Sentimos no haber atendido tu llamada. Te contactaremos muy pronto.",
    },
    call_voicemail: {
      subject: "Intentamos llamarte",
      body: "¡Hola de parte de {{salon}}! Acabamos de intentar llamarte y te dejamos un mensaje de voz. Llámanos cuando tengas un momento. Gracias.",
    },
    call_follow_up: {
      subject: "Sobre tu llamada con {{salon}}",
      body: "¡Hola de parte de {{salon}}! Gracias por tu llamada. Te contactaremos muy pronto sobre lo que hablamos.",
    },
    birthday: {
      subject: "¡Feliz cumpleaños de parte de {{salon}}! 🎂",
      body: "Hola {{first_name}}, ¡todo el equipo de {{salon}} te desea un feliz cumpleaños! Para celebrarlo, ven y date un capricho.",
    },
    payment_receipt: {
      subject: "Tu recibo de {{salon}} — {{invoice}}",
      body: "Hola {{first_name}}, gracias por tu visita a {{salon}}. Tu recibo {{invoice}} es de {{amount}}.",
    },
    new_booking: {
      subject: "Nueva cita — {{client_name}}, el {{date}} a las {{time}}",
      body: "Nueva cita en {{salon}}: {{client_name}} para {{service}} con {{staff}} el {{date}} a las {{time}}.",
    },
    low_stock: {
      subject: "Stock bajo en {{salon}}",
      body: "Stock bajo en {{salon}}: {{items}}.",
    },
    daily_summary: {
      subject: "Hoy en {{salon}}: {{count}} citas",
      body: "¡Buenos días! Hoy en {{salon}} ({{date}}): {{count}} citas, la primera a las {{first}}. Ayer: {{done}} terminadas, {{no_shows}} ausencias, {{sales}} en ventas.",
    },
    staff_schedule: {
      subject: "Tu agenda de mañana en {{salon}}",
      body: "Hola {{staff}}, tu agenda de mañana ({{date}}) en {{salon}}: {{count}} citas. {{list}}. Responde \"mañana\" para verla de nuevo.",
    },
  },
  pt: {
    booking_confirmed: {
      subject: "Agendamento confirmado — {{service}} às {{time}}",
      body: "Olá {{first_name}}, seu horário em {{salon}} está confirmado: {{service}} com {{staff}} em {{date}} às {{time}}. Até breve!",
    },
    booking_rescheduled: {
      subject: "Agendamento alterado — {{service}} em {{date}} às {{time}}",
      body: "Olá {{first_name}}, seu horário em {{salon}} mudou: {{service}} com {{staff}} agora é em {{date}} às {{time}}.",
    },
    booking_cancelled: {
      subject: "Agendamento cancelado — {{service}} em {{date}}",
      body: "Olá {{first_name}}, seu horário em {{salon}} para {{service}} em {{date}} às {{time}} foi cancelado. Esperamos vê-lo em outra ocasião.",
    },
    reminder_24h: {
      subject: "Lembrete: {{service}} amanhã às {{time}}",
      body: "Olá {{first_name}}, um lembrete do seu horário amanhã em {{salon}}: {{service}} com {{staff}} às {{time}}. Esperamos por você!",
    },
    reminder_1h: {
      subject: "Lembrete: {{service}} em 1 hora, às {{time}}",
      body: "Olá {{first_name}}, seu horário em {{salon}} é daqui a 1 hora: {{service}} com {{staff}} às {{time}}. Esperamos por você!",
    },
    thank_you: {
      subject: "Obrigado por visitar {{salon}}!",
      body: "Olá {{first_name}}, obrigado por escolher {{salon}}. Esperamos vê-lo novamente!",
    },
    review_request: {
      subject: "Como foi sua visita a {{salon}}?",
      body: "Olá {{first_name}}, como foi seu {{service}} com {{staff}}? Adoraríamos saber sua opinião. Leva só um minuto.",
    },
    reactivation: {
      subject: "{{salon}} sente sua falta — agende sua próxima visita",
      body: "Olá {{first_name}}, faz tempo desde sua última visita a {{salon}}. Adoraríamos vê-lo novamente. Agende seu próximo horário quando quiser, leva só um minuto.",
    },
    rebook_due: {
      subject: "Hora do seu próximo {{service}} no {{salon}}?",
      body: "Olá {{first_name}}, já se passaram {{days}} dias desde seu {{service}} com {{staff}}. Pronto para o próximo? Agende quando quiser, leva só um minuto.",
    },
    package_expiring: {
      subject: "Seu {{package}} no {{salon}} termina em {{date}}",
      body: "Olá {{first_name}}, seu {{package}} no {{salon}} termina em {{date}} e você ainda tem {{left}}. Agende logo para não perdê-las.",
    },
    membership_ending: {
      subject: "Sua assinatura {{plan}} no {{salon}} termina em {{date}}",
      body: "Olá {{first_name}}, sua assinatura {{plan}} no {{salon}} termina em {{date}}. Renove na sua próxima visita para manter seus preços de membro.",
    },
    waitlist_offer: {
      subject: "Abriu um horário em {{salon}}",
      body: "Olá {{first_name}}, abriu um horário para o seu {{service}} em {{salon}}: {{date}} às {{time}} com {{staff}}. Guardamos para você até às {{until}}. Você quer?",
    },
    running_late: {
      subject: "Um pequeno atraso em {{salon}}",
      body: "Olá {{first_name}}, {{staff}} está com cerca de {{minutes}} minutos de atraso para o seu {{service}} das {{time}} de hoje. Desculpe a espera, até já em {{salon}}.",
    },
    call_link: {
      subject: "O seu link de {{salon}}",
      body: "Olá, aqui é {{salon}}! Aqui está o {{what}} que pediu ao telefone: {{link}} Obrigado pela chamada.",
    },
    missed_call: {
      subject: "Lamentamos não ter atendido a sua chamada",
      body: "Olá, aqui é {{salon}}! Lamentamos não ter atendido a sua chamada. Entraremos em contacto consigo em breve.",
    },
    call_voicemail: {
      subject: "Tentámos ligar-lhe",
      body: "Olá, aqui é {{salon}}! Acabámos de tentar ligar-lhe e deixámos uma mensagem de voz. Ligue-nos quando tiver um momento. Obrigado.",
    },
    call_follow_up: {
      subject: "Sobre a sua chamada com {{salon}}",
      body: "Olá, aqui é {{salon}}! Obrigado pela sua chamada. Entraremos em contacto consigo em breve sobre o que falámos.",
    },
    birthday: {
      subject: "Feliz aniversário de {{salon}}! 🎂",
      body: "Olá {{first_name}}, toda a equipe de {{salon}} deseja a você um feliz aniversário! Para comemorar, venha se presentear.",
    },
    payment_receipt: {
      subject: "Seu recibo de {{salon}} — {{invoice}}",
      body: "Olá {{first_name}}, obrigado pela sua visita a {{salon}}. Seu recibo {{invoice}} totaliza {{amount}}.",
    },
    new_booking: {
      subject: "Novo agendamento — {{client_name}}, {{date}} às {{time}}",
      body: "Novo agendamento em {{salon}}: {{client_name}} para {{service}} com {{staff}} em {{date}} às {{time}}.",
    },
    low_stock: {
      subject: "Estoque baixo em {{salon}}",
      body: "Estoque baixo em {{salon}}: {{items}}.",
    },
    daily_summary: {
      subject: "Hoje em {{salon}}: {{count}} horários",
      body: "Bom dia! Hoje em {{salon}} ({{date}}): {{count}} horários, o primeiro às {{first}}. Ontem: {{done}} concluídos, {{no_shows}} faltas, {{sales}} em vendas.",
    },
    staff_schedule: {
      subject: "Sua agenda de amanhã em {{salon}}",
      body: "Olá {{staff}}, sua agenda de amanhã ({{date}}) em {{salon}}: {{count}} horários. {{list}}. Responda \"amanhã\" para ver de novo.",
    },
  },
  it: {
    booking_confirmed: {
      subject: "Appuntamento confermato — {{service}} alle {{time}}",
      body: "Ciao {{first_name}}, il tuo appuntamento da {{salon}} è confermato: {{service}} con {{staff}} il {{date}} alle {{time}}. A presto!",
    },
    booking_rescheduled: {
      subject: "Appuntamento spostato — {{service}} il {{date}} alle {{time}}",
      body: "Ciao {{first_name}}, il tuo appuntamento da {{salon}} è stato spostato: {{service}} con {{staff}} ora è il {{date}} alle {{time}}.",
    },
    booking_cancelled: {
      subject: "Appuntamento annullato — {{service}} il {{date}}",
      body: "Ciao {{first_name}}, il tuo appuntamento da {{salon}} per {{service}} il {{date}} alle {{time}} è stato annullato. Speriamo di vederti un'altra volta.",
    },
    reminder_24h: {
      subject: "Promemoria: {{service}} domani alle {{time}}",
      body: "Ciao {{first_name}}, ti ricordiamo il tuo appuntamento di domani da {{salon}}: {{service}} con {{staff}} alle {{time}}. Ti aspettiamo!",
    },
    reminder_1h: {
      subject: "Promemoria: {{service}} tra 1 ora, alle {{time}}",
      body: "Ciao {{first_name}}, il tuo appuntamento da {{salon}} è tra 1 ora: {{service}} con {{staff}} alle {{time}}. Ti aspettiamo!",
    },
    thank_you: {
      subject: "Grazie per la visita da {{salon}}!",
      body: "Ciao {{first_name}}, grazie per aver scelto {{salon}}. Speriamo di rivederti presto!",
    },
    review_request: {
      subject: "Com'è andata la tua visita da {{salon}}?",
      body: "Ciao {{first_name}}, com'è andato il tuo {{service}} con {{staff}}? Ci piacerebbe sapere cosa ne pensi. Ci vuole solo un minuto.",
    },
    reactivation: {
      subject: "{{salon}} sente la tua mancanza — prenota la prossima visita",
      body: "Ciao {{first_name}}, è passato un po' di tempo dalla tua ultima visita da {{salon}}. Ci farebbe piacere rivederti. Prenota il prossimo appuntamento quando vuoi, ci vuole solo un minuto.",
    },
    rebook_due: {
      subject: "È ora del prossimo {{service}} da {{salon}}?",
      body: "Ciao {{first_name}}, sono passati {{days}} giorni dal tuo {{service}} con {{staff}}. Pronta per il prossimo? Prenota quando vuoi, ci vuole solo un minuto.",
    },
    package_expiring: {
      subject: "Il tuo {{package}} da {{salon}} scade il {{date}}",
      body: "Ciao {{first_name}}, il tuo {{package}} da {{salon}} scade il {{date}} e ti restano ancora {{left}}. Prenota presto per non perderle.",
    },
    membership_ending: {
      subject: "Il tuo abbonamento {{plan}} da {{salon}} scade il {{date}}",
      body: "Ciao {{first_name}}, il tuo abbonamento {{plan}} da {{salon}} scade il {{date}}. Rinnovalo alla prossima visita per mantenere i prezzi riservati ai membri.",
    },
    waitlist_offer: {
      subject: "Si è liberato un posto da {{salon}}",
      body: "Ciao {{first_name}}, si è liberato un posto per il tuo {{service}} da {{salon}}: {{date}} alle {{time}} con {{staff}}. Lo teniamo per te fino alle {{until}}. Lo vuoi?",
    },
    running_late: {
      subject: "Un piccolo ritardo da {{salon}}",
      body: "Ciao {{first_name}}, {{staff}} ha circa {{minutes}} minuti di ritardo per il tuo {{service}} delle {{time}} di oggi. Scusa per l'attesa, a presto da {{salon}}.",
    },
    call_link: {
      subject: "Il tuo link da {{salon}}",
      body: "Ciao da {{salon}}! Ecco il {{what}} che hai chiesto al telefono: {{link}} Grazie per la chiamata.",
    },
    missed_call: {
      subject: "Ci dispiace di aver perso la tua chiamata",
      body: "Ciao da {{salon}}! Ci dispiace di aver perso la tua chiamata. Ti ricontatteremo a breve.",
    },
    call_voicemail: {
      subject: "Abbiamo provato a chiamarti",
      body: "Ciao da {{salon}}! Abbiamo appena provato a chiamarti e ti abbiamo lasciato un messaggio in segreteria. Richiamaci quando hai un momento. Grazie.",
    },
    call_follow_up: {
      subject: "A proposito della tua chiamata con {{salon}}",
      body: "Ciao da {{salon}}! Grazie per la tua chiamata. Ti ricontatteremo a breve per quello di cui abbiamo parlato.",
    },
    birthday: {
      subject: "Buon compleanno da {{salon}}! 🎂",
      body: "Ciao {{first_name}}, tutto il team di {{salon}} ti augura un felice compleanno! Per festeggiare, vieni a concederti una coccola.",
    },
    payment_receipt: {
      subject: "La tua ricevuta di {{salon}} — {{invoice}}",
      body: "Ciao {{first_name}}, grazie per la visita da {{salon}}. La tua ricevuta {{invoice}} è di {{amount}}.",
    },
    new_booking: {
      subject: "Nuovo appuntamento — {{client_name}}, il {{date}} alle {{time}}",
      body: "Nuovo appuntamento da {{salon}}: {{client_name}} per {{service}} con {{staff}} il {{date}} alle {{time}}.",
    },
    low_stock: {
      subject: "Scorte basse da {{salon}}",
      body: "Scorte basse da {{salon}}: {{items}}.",
    },
    daily_summary: {
      subject: "Oggi da {{salon}}: {{count}} appuntamenti",
      body: "Buongiorno! Oggi da {{salon}} ({{date}}): {{count}} appuntamenti, il primo alle {{first}}. Ieri: {{done}} completati, {{no_shows}} assenze, {{sales}} di vendite.",
    },
    staff_schedule: {
      subject: "La tua agenda di domani da {{salon}}",
      body: "Ciao {{staff}}, la tua agenda di domani ({{date}}) da {{salon}}: {{count}} appuntamenti. {{list}}. Rispondi \"domani\" per rivederla.",
    },
  },
  hi: {
    booking_confirmed: {
      subject: "बुकिंग पक्की — {{service}}, {{time}} बजे",
      body: "नमस्ते {{first_name}}, {{salon}} में आपकी बुकिंग पक्की है: {{staff}} के साथ {{service}}, {{date}} को {{time}} बजे। जल्द मिलते हैं!",
    },
    booking_rescheduled: {
      subject: "बुकिंग का समय बदला — {{service}}, {{date}} को {{time}} बजे",
      body: "नमस्ते {{first_name}}, {{salon}} में आपकी बुकिंग का समय बदल गया है: {{staff}} के साथ {{service}} अब {{date}} को {{time}} बजे है।",
    },
    booking_cancelled: {
      subject: "बुकिंग रद्द — {{service}}, {{date}}",
      body: "नमस्ते {{first_name}}, {{salon}} में {{date}} को {{time}} बजे की आपकी {{service}} बुकिंग रद्द कर दी गई है। आशा है फिर कभी मिलेंगे।",
    },
    reminder_24h: {
      subject: "याद दिलाना: {{service}} कल {{time}} बजे",
      body: "नमस्ते {{first_name}}, याद दिला दें कि कल {{salon}} में आपकी बुकिंग है: {{staff}} के साथ {{service}}, {{time}} बजे। आपका इंतज़ार रहेगा!",
    },
    reminder_1h: {
      subject: "याद दिलाना: {{service}} 1 घंटे में, {{time}} बजे",
      body: "नमस्ते {{first_name}}, {{salon}} में आपकी बुकिंग 1 घंटे में है: {{staff}} के साथ {{service}}, {{time}} बजे। आपका इंतज़ार रहेगा!",
    },
    thank_you: {
      subject: "{{salon}} आने के लिए धन्यवाद!",
      body: "नमस्ते {{first_name}}, {{salon}} चुनने के लिए धन्यवाद। आशा है आप फिर आएँगे!",
    },
    review_request: {
      subject: "{{salon}} में आपका अनुभव कैसा रहा?",
      body: "नमस्ते {{first_name}}, {{staff}} के साथ आपकी {{service}} कैसी रही? हमें आपकी राय जानकर खुशी होगी। बस एक मिनट लगेगा।",
    },
    reactivation: {
      subject: "{{salon}} को आपकी याद आ रही है — अगली बुकिंग करें",
      body: "नमस्ते {{first_name}}, {{salon}} में आपको आए काफ़ी समय हो गया है। हमें आपसे फिर मिलकर खुशी होगी। अपनी अगली बुकिंग कभी भी करें, बस एक मिनट लगता है।",
    },
    rebook_due: {
      subject: "{{salon}} में अगला {{service}} करवाने का समय?",
      body: "नमस्ते {{first_name}}, {{staff}} के साथ आपके {{service}} को {{days}} दिन हो गए हैं। अगली बार के लिए तैयार हैं? कभी भी बुक करें, बस एक मिनट लगता है।",
    },
    package_expiring: {
      subject: "{{salon}} में आपका {{package}} {{date}} को खत्म हो रहा है",
      body: "नमस्ते {{first_name}}, {{salon}} में आपके {{package}} की अवधि {{date}} को खत्म हो रही है और आपके पास अभी {{left}} बचे हैं। जल्दी बुक करें ताकि ये बेकार न जाएँ।",
    },
    membership_ending: {
      subject: "{{salon}} में आपकी {{plan}} सदस्यता {{date}} को खत्म हो रही है",
      body: "नमस्ते {{first_name}}, {{salon}} में आपकी {{plan}} सदस्यता {{date}} को खत्म हो रही है। सदस्य कीमतें बनाए रखने के लिए अगली विज़िट पर इसे रिन्यू करें।",
    },
    waitlist_offer: {
      subject: "{{salon}} में एक समय खाली हुआ है",
      body: "नमस्ते {{first_name}}, {{salon}} में आपके {{service}} के लिए एक समय खाली हुआ है: {{date}} को {{time}} बजे, {{staff}} के साथ। हम इसे {{until}} बजे तक आपके लिए रखेंगे। क्या आप इसे लेना चाहेंगे?",
    },
    running_late: {
      subject: "{{salon}} में थोड़ी देरी",
      body: "नमस्ते {{first_name}}, आज {{time}} बजे के आपके {{service}} के लिए {{staff}} लगभग {{minutes}} मिनट देर से हैं। इंतज़ार के लिए माफ़ी, {{salon}} में जल्द मिलते हैं।",
    },
    call_link: {
      subject: "{{salon}} से आपका लिंक",
      body: "नमस्ते, यह {{salon}} है! फ़ोन पर आपने जो {{what}} माँगा था, वह यह है: {{link}} कॉल करने के लिए धन्यवाद।",
    },
    missed_call: {
      subject: "माफ़ कीजिए, हम आपकी कॉल नहीं उठा पाए",
      body: "नमस्ते, यह {{salon}} है! माफ़ कीजिए, हम आपकी कॉल नहीं उठा पाए। हम जल्द ही आपसे संपर्क करेंगे।",
    },
    call_voicemail: {
      subject: "हमने आपको कॉल करने की कोशिश की",
      body: "नमस्ते, यह {{salon}} है! हमने अभी आपको कॉल करने की कोशिश की और एक वॉइसमेल छोड़ा है। समय मिलने पर हमें वापस कॉल करें। धन्यवाद।",
    },
    call_follow_up: {
      subject: "{{salon}} के साथ आपकी कॉल के बारे में",
      body: "नमस्ते, यह {{salon}} है! कॉल करने के लिए धन्यवाद। हमने जो बात की थी, उसके बारे में हम जल्द ही आपसे संपर्क करेंगे।",
    },
    birthday: {
      subject: "{{salon}} की ओर से जन्मदिन की शुभकामनाएँ! 🎂",
      body: "नमस्ते {{first_name}}, {{salon}} की पूरी टीम की ओर से जन्मदिन की ढेरों शुभकामनाएँ! इस खुशी में आइए और खुद को कुछ खास दीजिए।",
    },
    payment_receipt: {
      subject: "{{salon}} की आपकी रसीद — {{invoice}}",
      body: "नमस्ते {{first_name}}, {{salon}} आने के लिए धन्यवाद। आपकी रसीद {{invoice}} कुल {{amount}} की है।",
    },
    new_booking: {
      subject: "नई बुकिंग — {{client_name}}, {{date}} को {{time}} बजे",
      body: "नई बुकिंग — {{salon}}: {{client_name}}, {{staff}} के साथ {{service}}, {{date}} को {{time}} बजे।",
    },
    low_stock: {
      subject: "{{salon}} में स्टॉक कम है",
      body: "स्टॉक कम है — {{salon}}: {{items}}।",
    },
    daily_summary: {
      subject: "आज {{salon}} में: {{count}} अपॉइंटमेंट",
      body: "सुप्रभात! आज {{salon}} में ({{date}}): {{count}} अपॉइंटमेंट, पहला {{first}} बजे। कल: {{done}} पूरे हुए, {{no_shows}} नहीं आए, {{sales}} की बिक्री।",
    },
    staff_schedule: {
      subject: "कल का आपका शेड्यूल — {{salon}}",
      body: "नमस्ते {{staff}}, {{salon}} में कल ({{date}}) का आपका शेड्यूल: {{count}} अपॉइंटमेंट। {{list}}। दोबारा देखने के लिए \"कल\" लिखें।",
    },
  },
};

/** The words in the email's button, by language. */
export const MESSAGE_BUTTON: Record<MessageLocale, string> = { en: "Open", fr: "Ouvrir", es: "Abrir", pt: "Abrir", it: "Apri", hi: "खोलें" };

/** Is this event marketing (needs consent and the footer below), not a service message? Unknown events: no. */
/** A campaign's messages (review log #47): the salon's own words, always marketing. */
export const CAMPAIGN_EVENT = "campaign";
export const isMarketingEvent = (event: string) => event === CAMPAIGN_EVENT || Boolean((MESSAGE_EVENTS as Record<string, { marketing: boolean }>)[event]?.marketing);
/** A factual notice about the client's own package or membership (CASL s.6(6)(d), review log #67): no consent needed. */
export const isNoticeEvent = (event: string) => Boolean((MESSAGE_EVENTS as Record<string, { notice?: boolean }>)[event]?.notice);
/** Must it carry the salon's details and the unsubscribe link (CASL s.6(2))? Marketing and notices. */
const SESSION_WORDS: Record<MessageLocale, { one: string; other: string }> = {
  en: { one: "session", other: "sessions" },
  fr: { one: "séance", other: "séances" },
  es: { one: "sesión", other: "sesiones" },
  pt: { one: "sessão", other: "sessões" },
  it: { one: "seduta", other: "sedute" },
  hi: { one: "सेशन", other: "सेशन" },
};
/** "2 sessions", in the client's language: what a package still has (review log #67). */
export const sessionsLeft = (n: number, locale: MessageLocale) => {
  const w = SESSION_WORDS[locale];
  return `${n} ${new Intl.PluralRules(locale).select(n) === "one" ? w.one : w.other}`;
};
export const needsFooter = (event: string) => isMarketingEvent(event) || isNoticeEvent(event);

/** The footer's words by language: who sent it, and the way out (CASL s.6(2), s.11(1)). */
export const MARKETING_FOOTER: Record<MessageLocale, { sentBy: string; unsubscribe: string }> = {
  en: { sentBy: "Sent by {{salon}}", unsubscribe: "Unsubscribe" },
  fr: { sentBy: "Envoyé par {{salon}}", unsubscribe: "Se désabonner" },
  es: { sentBy: "Enviado por {{salon}}", unsubscribe: "Darse de baja" },
  pt: { sentBy: "Enviado por {{salon}}", unsubscribe: "Cancelar inscrição" },
  it: { sentBy: "Inviato da {{salon}}", unsubscribe: "Annulla iscrizione" },
  hi: { sentBy: "{{salon}} द्वारा भेजा गया", unsubscribe: "सदस्यता छोड़ें" },
};

/**
 * What every marketing message ends with: the salon's name and how to reach it, and its unsubscribe link. On lines of
 * their own, after a blank line; the parts the salon hasn't filled in are left out.
 */
export function marketingFooter(
  locale: MessageLocale,
  who: { name: string; address?: string | null; phone?: string | null; website?: string | null },
  unsubscribeUrl: string,
): string {
  const w = MARKETING_FOOTER[locale];
  const reach = [who.address, who.phone, who.website].filter((x): x is string => Boolean(x && x.trim())).join(" · ");
  return [renderTemplate(w.sentBy, { salon: who.name }) + (reach ? ` · ${reach}` : ""), `${w.unsubscribe}: ${unsubscribeUrl}`].join("\n");
}

const WORD = /\{\{\s*([a-z_]+)\s*\}\}/g;

/** The app's language for a client or salon setting ("fr-CA" → fr); English when it isn't one of ours. */
export function messageLocale(...prefs: (string | null | undefined)[]): MessageLocale {
  for (const p of prefs) {
    const base = String(p ?? "").toLowerCase().split(/[-_]/)[0];
    if ((MESSAGE_LOCALES as readonly string[]).includes(base!)) return base as MessageLocale;
  }
  return "en";
}

/** The `{{words}}` a text uses that its event doesn't have (empty when it's fine). */
export function unknownWords(event: MessageEvent, text: string): string[] {
  const allowed = new Set<string>(MESSAGE_EVENTS[event].vars);
  const bad = new Set<string>();
  for (const m of text.matchAll(WORD)) if (!allowed.has(m[1]!)) bad.add(m[1]!);
  // A brace pair that isn't a word ("{{ First Name }}", "{{date}"): refused too, so nothing half-filled goes out.
  const stray = text.replace(WORD, "");
  if (/\{\{|\}\}/.test(stray)) bad.add(stray.match(/\{\{[^}]*\}?\}?|\}\}/)![0]);
  return [...bad];
}

/**
 * Fills in a text's words. A word with no value is left out along with the space before it, so "with {{staff}}." never
 * reads "with ."; the text's own spacing (French "chez Studio :") is kept.
 */
export function renderTemplate(text: string, vars: Partial<Record<string, string | number | null | undefined>>): string {
  const EMPTY = "\ue000";
  return text
    .replace(WORD, (_, k: string) => {
      const v = vars[k];
      return v === null || v === undefined || v === "" ? EMPTY : String(v).replace(/\ue000/g, "");
    })
    .replace(/[ \t]*\ue000(?=[ \t]*(?:[.,!?:;]|$))/g, "")
    .replace(/[ \t]*\ue000[ \t]*/g, " ")
    .trim();
}

/** What the template editor's preview fills the words with. */
export const SAMPLE_VARS: Record<MessageLocale, Record<string, string>> = Object.fromEntries(
  MESSAGE_LOCALES.map((l) => [
    l,
    {
      first_name: "Maya",
      client_name: "Maya Patel",
      salon: "",
      service: { en: "Haircut", fr: "Coupe", es: "Corte", pt: "Corte", it: "Taglio", hi: "हेयरकट" }[l],
      staff: "Alex",
      date: "",
      time: "",
      address: "",
      days: "60",
      invoice: "INV-000123",
      amount: "",
      package: { en: "5 blow-dries", fr: "5 brushings", es: "5 peinados", pt: "5 escovas", it: "5 pieghe", hi: "5 ब्लो-ड्राई" }[l],
      left: sessionsLeft(2, l),
      plan: "Gold",
      until: "",
      minutes: "10",
      count: "8",
      first: "10:00",
      done: "9",
      no_shows: "1",
      sales: "",
      list: { en: "10:00 Haircut (Maya) · 11:30 Colour (Priya)", fr: "10:00 Coupe (Maya) · 11:30 Couleur (Priya)", es: "10:00 Corte (Maya) · 11:30 Color (Priya)", pt: "10:00 Corte (Maya) · 11:30 Coloração (Priya)", it: "10:00 Taglio (Maya) · 11:30 Colore (Priya)", hi: "10:00 हेयरकट (Maya) · 11:30 कलर (Priya)" }[l],
      items: { en: "Argan oil (3 left)", fr: "Huile d'argan (3 restants)", es: "Aceite de argán (quedan 3)", pt: "Óleo de argan (restam 3)", it: "Olio di argan (3 rimasti)", hi: "आर्गन ऑयल (3 बचे)" }[l],
    },
  ]),
) as unknown as Record<MessageLocale, Record<string, string>>;

/** Phase 12 (review log #75): the {{what}} of a call_link message, by link and language. */
export const CALL_LINK_KINDS = ["booking_link", "manage_link", "deposit_link", "location"] as const;
export type CallLinkKind = (typeof CALL_LINK_KINDS)[number];
export const CALL_LINK_WHAT: Record<MessageLocale, Record<CallLinkKind, string>> = {
  en: { booking_link: "booking page", manage_link: "link to change or cancel your booking", deposit_link: "deposit payment link", location: "map to the salon" },
  fr: { booking_link: "lien de réservation", manage_link: "lien pour modifier ou annuler votre rendez-vous", deposit_link: "lien de paiement de l'acompte", location: "plan d'accès au salon" },
  es: { booking_link: "enlace para reservar", manage_link: "enlace para cambiar o cancelar tu cita", deposit_link: "enlace para pagar el depósito", location: "mapa para llegar al salón" },
  pt: { booking_link: "link de marcação", manage_link: "link para alterar ou cancelar a sua marcação", deposit_link: "link de pagamento do sinal", location: "mapa para chegar ao salão" },
  it: { booking_link: "link per prenotare", manage_link: "link per cambiare o annullare l'appuntamento", deposit_link: "link per pagare l'acconto", location: "link della mappa per arrivare al salone" },
  hi: { booking_link: "बुकिंग पेज", manage_link: "अपनी बुकिंग बदलने या रद्द करने का लिंक", deposit_link: "डिपॉज़िट भुगतान लिंक", location: "सैलून तक पहुँचने का नक्शा" },
};
