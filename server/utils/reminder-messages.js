// Default WhatsApp wording for customer reminders. The owner can change each
// one in Settings; these are what the settings rows are seeded with.
const DEFAULT_TEMPLATES = {
  sender: 'Hi {sender}, {receiver_part}{occasion} is coming up on {date}. Would you like us to prepare flowers again? – {shop}',
  receiver: 'Hi {receiver}, wishing you a very happy {occasion}! 🌸 – {shop}',
  quiet: "Hi {sender}, it's been a while! We have fresh flowers and new designs this season. Reply here if you'd like to see some. – {shop}",
};

module.exports = { DEFAULT_TEMPLATES };
