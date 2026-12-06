const SLIP_FIELDS = ['sender_name', 'sender_phone', 'receiver_name', 'receiver_phone', 'address', 'relation',
  'occasion', 'date', 'card_message', 'items_text', 'amount', 'note'];

function headerKey(headers) {
  return (headers || []).map((h) => String(h == null ? '' : h).trim().toLowerCase()).join('|');
}

// Most specific rules first; a header takes the first rule whose field is still free.
const RULES = [
  ['receiver_phone', /(receiver|recipient|\bto\b)\W*(phone|mob|mobile|no|contact)/],
  ['sender_phone', /phone|\bmob|mobile|contact|whatsapp|\bcell\b/],
  ['address', /address|\baddr|deliver\w*\s*at|location|\barea\b/],
  ['receiver_name', /receiver|recipient|\bto\b|send\s*to/],
  ['relation', /relation/],
  ['occasion', /occasion|event|reason/],
  ['date', /date|\bdt\b|\bday\b/],
  ['card_message', /message|\bmsg\b|\bcard\b|remark|wish/],
  ['items_text', /item|product|flower|bouquet|order|description|particular/],
  ['amount', /amount|\bamt\b|\brate\b|price|total|\brs\b|₹|cost/],
  ['note', /note|comment/],
  ['sender_name', /name|customer|\bcust\b|client|sender|\bfrom\b|buyer/],
];

function guessMapping(headers) {
  const used = new Set();
  const out = {};
  (headers || []).forEach((h, i) => {
    const t = String(h == null ? '' : h).trim().toLowerCase();
    out[i] = 'skip';
    if (!t) return;
    for (const [field, re] of RULES) {
      if (!used.has(field) && re.test(t)) {
        used.add(field);
        out[i] = field;
        break;
      }
    }
  });
  return out;
}

module.exports = { SLIP_FIELDS, headerKey, guessMapping };
