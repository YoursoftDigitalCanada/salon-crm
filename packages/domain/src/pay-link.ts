// "Pay balance" (PLAN.md §2I "Deposits/payments in chat", review log #61): the message that carries a sale's payment
// link to the client, by WhatsApp (inside Meta's 24 hours), text message or email, in the client's language.
import type { MessageLocale } from "./message-templates";

export const PAY_LINK_TEXT: Record<MessageLocale, { subject: string; body: string }> = {
  en: { subject: "{{salon}}: {{amount}} left to pay", body: "Hi {{first_name}}, {{amount}} is still to pay for your visit to {{salon}}. Pay securely here: {{link}}" },
  fr: { subject: "{{salon}} : {{amount}} restant à payer", body: "Bonjour {{first_name}}, il reste {{amount}} à payer pour votre visite chez {{salon}}. Payez en toute sécurité ici : {{link}}" },
  es: { subject: "{{salon}}: quedan {{amount}} por pagar", body: "Hola {{first_name}}, quedan {{amount}} por pagar de tu visita a {{salon}}. Paga de forma segura aquí: {{link}}" },
  pt: { subject: "{{salon}}: {{amount}} a pagar", body: "Olá {{first_name}}, ainda faltam {{amount}} da sua visita ao {{salon}}. Pague com segurança aqui: {{link}}" },
  it: { subject: "{{salon}}: {{amount}} da pagare", body: "Ciao {{first_name}}, restano {{amount}} da pagare per la tua visita da {{salon}}. Paga in sicurezza qui: {{link}}" },
  hi: { subject: "{{salon}}: {{amount}} बाकी है", body: "नमस्ते {{first_name}}, {{salon}} में आपकी विज़िट के {{amount}} अभी बाकी हैं। यहाँ सुरक्षित रूप से भुगतान करें: {{link}}" },
};
