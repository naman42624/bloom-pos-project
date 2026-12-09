// Shop WhatsApp number for the gallery Ask price button.
// Digits only. 10 digits get India's 91 in front. 11 to 15 digits are kept.
function normalizeWhatsapp(input) {
  const digits = String(input === null || input === undefined ? '' : input).replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return null;
}

module.exports = { normalizeWhatsapp };
