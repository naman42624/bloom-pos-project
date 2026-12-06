// Mirrors server/utils/reminder-messages.js (default WhatsApp wording and the filler).
// Change both files together; app/scripts/test-customer-history.js checks they agree.
export const DEFAULT_TEMPLATES = {
  sender: 'Hi {sender}, {receiver_part}{occasion} is coming up on {date}. Would you like us to prepare flowers again? – {shop}',
  receiver: 'Hi {receiver}, wishing you a very happy {occasion}! 🌸 – {shop}',
  quiet: "Hi {sender}, it's been a while! We have fresh flowers and new designs this season. Reply here if you'd like to see some. – {shop}",
};

export function fillTemplate(template, vars) {
  const v = vars || {};
  const who = v.relation || v.receiver || '';
  const all = { ...v, receiver_part: who ? `${who}'s ` : '' };
  return String(template == null ? '' : template)
    .replace(/\{(\w+)\}/g, (_, k) => (all[k] == null ? '' : String(all[k])))
    .replace(/ {2,}/g, ' ')
    .replace(/ ,/g, ',')
    .trim();
}
