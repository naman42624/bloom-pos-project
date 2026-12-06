const OCCASIONS = [
  { key: 'birthday', label: 'Birthday', kind: 'yearly', chip: true },
  { key: 'anniversary', label: 'Anniversary', kind: 'yearly', chip: true },
  { key: 'valentines', label: "Valentine's Day", kind: 'festival', fixed: '02-14', chip: true },
  { key: 'mothers_day', label: "Mother's Day", kind: 'festival', chip: true },
  { key: 'karwa_chauth', label: 'Karwa Chauth', kind: 'festival' },
  { key: 'rakhi', label: 'Rakhi', kind: 'festival' },
  { key: 'diwali', label: 'Diwali', kind: 'festival' },
  { key: 'new_year', label: 'New Year', kind: 'festival', fixed: '01-01' },
  { key: 'sympathy', label: 'Condolence', kind: 'once', chip: true },
  { key: 'get_well', label: 'Get well soon', kind: 'once' },
  { key: 'congratulations', label: 'Congratulations', kind: 'once' },
  { key: 'new_baby', label: 'New baby', kind: 'once' },
  { key: 'other', label: 'Other', kind: 'once' },
];

function occasionByKey(key) {
  return OCCASIONS.find((o) => o.key === key) || null;
}

// 'other' repeats yearly only when the flag is set.
function isYearly(key, yearlyFlag) {
  const o = occasionByKey(key);
  if (!o) return false;
  if (o.key === 'other') return Number(yearlyFlag) === 1 || yearlyFlag === true;
  return o.kind === 'yearly';
}

const pad = (n) => String(n).padStart(2, '0');

// festivalDates: parsed settings JSON, e.g. { '2027': { diwali: '2027-10-29' } }
function festivalDate(key, year, festivalDates) {
  const o = occasionByKey(key);
  if (!o || o.kind !== 'festival') return null;
  if (o.fixed) return `${year}-${o.fixed}`;
  if (key === 'mothers_day') {
    const first = new Date(Date.UTC(year, 4, 1)).getUTCDay();
    const firstSunday = 1 + ((7 - first) % 7);
    return `${year}-05-${pad(firstSunday + 7)}`;
  }
  const v = festivalDates && festivalDates[String(year)] && festivalDates[String(year)][key];
  return v || null;
}

const GUESSES = [
  ['birthday', /\b(bday|birthday|b'day|janamdin)\b/i],
  ['anniversary', /\banniv(ersary)?\b/i],
  ['valentines', /valentine/i],
  ['mothers_day', /mother'?s\s*day/i],
  ['karwa_chauth', /karwa/i],
  ['rakhi', /rakhi|raksha/i],
  ['diwali', /diwali|deepawali/i],
  ['new_year', /new\s*year/i],
  ['sympathy', /\brip\b|condolence|sympathy|shraddhanjali/i],
  ['get_well', /get\s*well|speedy\s*recovery/i],
  ['congratulations', /congrat/i],
  ['new_baby', /baby|newborn/i],
];

function guessOccasion(text) {
  const t = String(text == null ? '' : text);
  for (const [key, re] of GUESSES) if (re.test(t)) return key;
  return null;
}

module.exports = { OCCASIONS, occasionByKey, isYearly, festivalDate, guessOccasion };
