// The team's WhatsApp bot (Phase 11, PLAN.md §2I "Owner/staff bot: owner gets daily summary + new-booking alerts; staff
// get 'your schedule tomorrow' and can reply done / late 10"; review log #69). A team member links their own phone by
// sending a one-time code ("LINK 7KQ2M9XD") to the salon's number; after that what they write is read as a command when
// it is one, in English or in their language, and as an ordinary message (the Inbox, the AI) when it isn't.
import type { MessageLocale } from "./message-templates";

/** A one-time link code: 8 letters and digits (no 0/O, 1/I/L), good for 15 minutes. */
export const TEAM_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const TEAM_CODE_LENGTH = 8;
export const TEAM_CODE_MINUTES = 15;
/** "late N": how many minutes a stylist can say. */
export const TEAM_LATE_MAX = 120;

export type TeamCommand =
  | { kind: "link"; code: string }
  | { kind: "today" | "tomorrow" | "done" | "help" | "stop" }
  | { kind: "late"; minutes: number | null };

const WORDS: Record<"today" | "tomorrow" | "done" | "help" | "stop", string[]> = {
  today: ["today", "aujourd'hui", "aujourd’hui", "hoy", "hoje", "oggi", "आज"],
  tomorrow: ["tomorrow", "demain", "mañana", "manana", "amanhã", "amanha", "domani", "कल"],
  done: ["done", "fini", "terminé", "termine", "listo", "hecho", "feito", "pronto", "fatto", "finito", "हो गया", "हो गया।"],
  help: ["help", "aide", "ayuda", "ajuda", "aiuto", "मदद"],
  stop: ["stop", "arrêt", "arret", "parar", "basta", "बंद"],
};
const LATE = /^(late|retard|tarde|atraso|ritardo|देर)(?:\s+(\d{1,4}))?(?:\s*(?:min|mins|minutes|minutos|minuti|मिनट)\.?)?$/u;
const LINK = new RegExp(`^link\\s+([${TEAM_CODE_ALPHABET}]{${TEAM_CODE_LENGTH}})$`, "i");

/** What a team member's message asks for, or null when it isn't a command (then it is an ordinary message). */
export function parseTeamCommand(text: string | null | undefined): TeamCommand | null {
  if (!text) return null;
  const t = text.trim().replace(/^\//, "").replace(/\s+/g, " ").toLowerCase();
  if (!t || t.length > 40) return null;
  const link = LINK.exec(t);
  if (link) return { kind: "link", code: link[1]!.toUpperCase() };
  for (const [kind, words] of Object.entries(WORDS) as [keyof typeof WORDS, string[]][]) if (words.includes(t)) return { kind };
  const late = LATE.exec(t);
  if (late) return { kind: "late", minutes: late[2] ? Number(late[2]) : null };
  return null;
}

/** The bot's answers, in the team member's language. */
export interface TeamBotReplies {
  linked: string;
  badCode: string;
  help: string;
  stopped: string;
  /** Today's or tomorrow's list: its heading, then one line per appointment. */
  listHead: string;
  none: string;
  done: string;
  nothingDone: string;
  late: string;
  /** The client has no way to be told: only the team is. */
  lateTeam: string;
  nothingLate: string;
  lateRange: string;
  notStaff: string;
  today: string;
  tomorrow: string;
}
export const TEAM_BOT_REPLIES: Record<MessageLocale, TeamBotReplies> = {
  en: {
    linked: "Connected, {{name}}! This is {{salon}}'s team bot. Write \"help\" to see what it can do.",
    badCode: "This code isn't valid or has run out. Get a new one in Settings → Notifications.",
    help: "Write:\ntoday — today's appointments\ntomorrow — tomorrow's appointments\ndone — mark the appointment you're on as finished\nlate 10 — tell your next client you're running 10 minutes late\nstop — no more messages from this bot",
    stopped: "Done: no more messages from this bot. Connect again any time in Settings → Notifications.",
    listHead: "{{day}} ({{date}}): {{count}} appointments",
    none: "{{day}} ({{date}}): no appointments.",
    done: "Marked as finished: {{time}} {{service}} with {{client}}.",
    nothingDone: "There's no appointment of yours to mark as finished right now.",
    late: "Told {{client}} you're running about {{minutes}} minutes late for {{time}}.",
    lateTeam: "{{client}} has no phone or email to tell, so the team knows you're running about {{minutes}} minutes late for {{time}}.",
    nothingLate: "You have no appointment coming up in the next 3 hours.",
    lateRange: "Write late with the minutes, from 1 to 120: for example \"late 10\".",
    notStaff: "This works for staff with their own calendar. Ask the owner to link your staff profile to your account.",
    today: "Today",
    tomorrow: "Tomorrow",
  },
  fr: {
    linked: "Connecté, {{name}} ! Voici le bot d'équipe de {{salon}}. Écrivez « aide » pour voir ce qu'il sait faire.",
    badCode: "Ce code n'est pas valide ou a expiré. Demandez-en un nouveau dans Paramètres → Notifications.",
    help: "Écrivez :\naujourd'hui — les rendez-vous du jour\ndemain — les rendez-vous de demain\nfini — marquer le rendez-vous en cours comme terminé\nretard 10 — prévenir votre prochain client d'un retard de 10 minutes\nstop — ne plus recevoir de messages de ce bot",
    stopped: "C'est fait : plus de messages de ce bot. Reconnectez-vous quand vous voulez dans Paramètres → Notifications.",
    listHead: "{{day}} ({{date}}) : {{count}} rendez-vous",
    none: "{{day}} ({{date}}) : aucun rendez-vous.",
    done: "Marqué comme terminé : {{time}} {{service}} avec {{client}}.",
    nothingDone: "Aucun de vos rendez-vous n'est à marquer comme terminé pour l'instant.",
    late: "{{client}} est prévenu(e) d'un retard d'environ {{minutes}} minutes pour {{time}}.",
    lateTeam: "{{client}} n'a ni téléphone ni e-mail pour être prévenu(e) : l'équipe sait que vous avez environ {{minutes}} minutes de retard pour {{time}}.",
    nothingLate: "Vous n'avez aucun rendez-vous dans les 3 prochaines heures.",
    lateRange: "Écrivez retard avec les minutes, de 1 à 120 : par exemple « retard 10 ».",
    notStaff: "Cela fonctionne pour les membres de l'équipe qui ont leur propre agenda. Demandez au propriétaire de lier votre profil à votre compte.",
    today: "Aujourd'hui",
    tomorrow: "Demain",
  },
  es: {
    linked: "¡Conectado, {{name}}! Este es el bot del equipo de {{salon}}. Escribe \"ayuda\" para ver lo que puede hacer.",
    badCode: "Este código no es válido o ha caducado. Pide uno nuevo en Ajustes → Notificaciones.",
    help: "Escribe:\nhoy — las citas de hoy\nmañana — las citas de mañana\nlisto — marcar como terminada la cita en curso\ntarde 10 — avisar a tu próximo cliente de que llegas 10 minutos tarde\nstop — no recibir más mensajes de este bot",
    stopped: "Hecho: no recibirás más mensajes de este bot. Vuelve a conectarte cuando quieras en Ajustes → Notificaciones.",
    listHead: "{{day}} ({{date}}): {{count}} citas",
    none: "{{day}} ({{date}}): sin citas.",
    done: "Marcada como terminada: {{time}} {{service}} con {{client}}.",
    nothingDone: "Ahora no tienes ninguna cita para marcar como terminada.",
    late: "Avisamos a {{client}} de que vas con unos {{minutes}} minutos de retraso para las {{time}}.",
    lateTeam: "{{client}} no tiene teléfono ni correo para avisarle, así que el equipo sabe que vas con unos {{minutes}} minutos de retraso para las {{time}}.",
    nothingLate: "No tienes citas en las próximas 3 horas.",
    lateRange: "Escribe tarde con los minutos, de 1 a 120: por ejemplo \"tarde 10\".",
    notStaff: "Esto funciona para el personal con agenda propia. Pide al propietario que vincule tu perfil a tu cuenta.",
    today: "Hoy",
    tomorrow: "Mañana",
  },
  pt: {
    linked: "Conectado, {{name}}! Este é o bot da equipe de {{salon}}. Escreva \"ajuda\" para ver o que ele faz.",
    badCode: "Este código não é válido ou expirou. Peça um novo em Configurações → Notificações.",
    help: "Escreva:\nhoje — os horários de hoje\namanhã — os horários de amanhã\nfeito — marcar como concluído o atendimento atual\natraso 10 — avisar o próximo cliente de um atraso de 10 minutos\nstop — não receber mais mensagens deste bot",
    stopped: "Pronto: sem mais mensagens deste bot. Conecte de novo quando quiser em Configurações → Notificações.",
    listHead: "{{day}} ({{date}}): {{count}} horários",
    none: "{{day}} ({{date}}): nenhum horário.",
    done: "Marcado como concluído: {{time}} {{service}} com {{client}}.",
    nothingDone: "Agora não há nenhum atendimento seu para marcar como concluído.",
    late: "Avisamos {{client}} de um atraso de cerca de {{minutes}} minutos para as {{time}}.",
    lateTeam: "{{client}} não tem telefone nem e-mail para ser avisado, então a equipe sabe do seu atraso de cerca de {{minutes}} minutos para as {{time}}.",
    nothingLate: "Você não tem horários nas próximas 3 horas.",
    lateRange: "Escreva atraso com os minutos, de 1 a 120: por exemplo \"atraso 10\".",
    notStaff: "Isto funciona para a equipe com agenda própria. Peça ao proprietário para ligar o seu perfil à sua conta.",
    today: "Hoje",
    tomorrow: "Amanhã",
  },
  it: {
    linked: "Collegato, {{name}}! Questo è il bot del team di {{salon}}. Scrivi \"aiuto\" per vedere cosa sa fare.",
    badCode: "Questo codice non è valido o è scaduto. Chiedine uno nuovo in Impostazioni → Notifiche.",
    help: "Scrivi:\noggi — gli appuntamenti di oggi\ndomani — gli appuntamenti di domani\nfatto — segnare come completato l'appuntamento in corso\nritardo 10 — avvisare il prossimo cliente di un ritardo di 10 minuti\nstop — non ricevere più messaggi da questo bot",
    stopped: "Fatto: niente più messaggi da questo bot. Ricollegati quando vuoi in Impostazioni → Notifiche.",
    listHead: "{{day}} ({{date}}): {{count}} appuntamenti",
    none: "{{day}} ({{date}}): nessun appuntamento.",
    done: "Segnato come completato: {{time}} {{service}} con {{client}}.",
    nothingDone: "Ora non c'è nessun tuo appuntamento da segnare come completato.",
    late: "Abbiamo avvisato {{client}} di un ritardo di circa {{minutes}} minuti per le {{time}}.",
    lateTeam: "{{client}} non ha telefono né e-mail per essere avvisato, quindi il team sa che hai circa {{minutes}} minuti di ritardo per le {{time}}.",
    nothingLate: "Non hai appuntamenti nelle prossime 3 ore.",
    lateRange: "Scrivi ritardo con i minuti, da 1 a 120: per esempio \"ritardo 10\".",
    notStaff: "Funziona per lo staff con una propria agenda. Chiedi al titolare di collegare il tuo profilo al tuo account.",
    today: "Oggi",
    tomorrow: "Domani",
  },
  hi: {
    linked: "जुड़ गए, {{name}}! यह {{salon}} का टीम बॉट है। यह क्या कर सकता है, देखने के लिए \"मदद\" लिखें।",
    badCode: "यह कोड सही नहीं है या इसकी अवधि खत्म हो गई है। सेटिंग्स → सूचनाएँ में नया कोड लें।",
    help: "लिखें:\nआज — आज के अपॉइंटमेंट\nकल — कल के अपॉइंटमेंट\nहो गया — चल रहे अपॉइंटमेंट को पूरा मार्क करें\nदेर 10 — अगले क्लाइंट को बताएँ कि आप 10 मिनट देर से हैं\nstop — इस बॉट से और मैसेज नहीं",
    stopped: "हो गया: इस बॉट से अब कोई मैसेज नहीं आएगा। जब चाहें सेटिंग्स → सूचनाएँ में फिर से जोड़ें।",
    listHead: "{{day}} ({{date}}): {{count}} अपॉइंटमेंट",
    none: "{{day}} ({{date}}): कोई अपॉइंटमेंट नहीं।",
    done: "पूरा मार्क किया: {{time}} {{service}}, {{client}} के साथ।",
    nothingDone: "अभी आपका कोई अपॉइंटमेंट पूरा मार्क करने के लिए नहीं है।",
    late: "{{client}} को बता दिया कि आप {{time}} के लिए लगभग {{minutes}} मिनट देर से हैं।",
    lateTeam: "{{client}} का कोई फ़ोन या ईमेल नहीं है, इसलिए टीम को बता दिया है कि आप {{time}} के लिए लगभग {{minutes}} मिनट देर से हैं।",
    nothingLate: "अगले 3 घंटों में आपका कोई अपॉइंटमेंट नहीं है।",
    lateRange: "देर के साथ 1 से 120 तक मिनट लिखें: जैसे \"देर 10\"।",
    notStaff: "यह अपने कैलेंडर वाले स्टाफ के लिए है। मालिक से अपनी स्टाफ प्रोफ़ाइल को अपने अकाउंट से जोड़ने को कहें।",
    today: "आज",
    tomorrow: "कल",
  },
};

/**
 * One line of a schedule as WhatsApp's template allows a word to be (no line breaks, no tabs, no runs of spaces), at
 * most `max` characters: "10:00 Cut (Anna) · 11:30 Colour (Ravi) · …".
 */
export function scheduleLine(items: string[], max = 600): string {
  const clean = items.map((i) => i.replace(/[\t\r\n]+/g, " ").replace(/ {2,}/g, " ").trim());
  let out = "";
  for (let k = 0; k < clean.length; k++) {
    const next = out ? `${out} · ${clean[k]}` : clean[k]!;
    if (next.length > max) return out ? `${out} · +${clean.length - k}` : `${clean[k]!.slice(0, max - 1)}…`;
    out = next;
  }
  return out;
}

/**
 * The salon's Telegram bot for a team member (Phase 17, acceptance #8: low-stock alerts on Telegram). Linking is only by
 * a one-time code carried in the bot's start link (`/start own_<code>`, Pronto's owner-chat link): a bare /start never
 * links anyone. The code is the team bot's (TEAM_CODE_ALPHABET, TEAM_CODE_LENGTH, TEAM_CODE_MINUTES).
 */
export const TELEGRAM_LINK_PREFIX = "own_";
/** "/start own_<code>" (or "/start@Bot own_<code>"): the code, upper-cased; anything else: null. */
export function telegramLinkCode(text: string | null | undefined): string | null {
  const m = /^\/start(?:@\w+)?\s+own_([A-Za-z0-9]{4,16})\s*$/.exec((text ?? "").trim());
  return m ? m[1]!.toUpperCase() : null;
}
export const TEAM_TELEGRAM_REPLIES: Record<MessageLocale, { linked: string; badCode: string }> = {
  en: { linked: "Connected, {{name}}! {{salon}} will send you low-stock alerts here.", badCode: "This link isn't valid or has run out. Get a new one in Settings → Notifications." },
  fr: { linked: "Connecté, {{name}} ! {{salon}} vous enverra ici les alertes de stock bas.", badCode: "Ce lien n'est pas valide ou a expiré. Demandez-en un nouveau dans Paramètres → Notifications." },
  es: { linked: "¡Conectado, {{name}}! {{salon}} te enviará aquí los avisos de stock bajo.", badCode: "Este enlace no es válido o ha caducado. Pide uno nuevo en Ajustes → Notificaciones." },
  pt: { linked: "Conectado, {{name}}! {{salon}} vai enviar aqui os avisos de estoque baixo.", badCode: "Este link não é válido ou expirou. Peça um novo em Configurações → Notificações." },
  it: { linked: "Collegato, {{name}}! {{salon}} ti invierà qui gli avvisi di scorte basse.", badCode: "Questo link non è valido o è scaduto. Chiedine uno nuovo in Impostazioni → Notifiche." },
  hi: { linked: "जुड़ गए, {{name}}! {{salon}} आपको यहाँ कम स्टॉक की सूचनाएँ भेजेगा।", badCode: "यह लिंक मान्य नहीं है या इसकी समय-सीमा खत्म हो गई है। सेटिंग्स → सूचनाएँ में नया लें।" },
};
