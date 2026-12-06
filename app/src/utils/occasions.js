// Mirrors server/utils/occasions.js (keys, labels, kinds). The app needs no guessOccasion.
// Change both files together; app/scripts/test-customer-history.js checks they agree.
export const OCCASIONS = [
  { key: 'birthday', label: 'Birthday', kind: 'yearly', chip: true },
  { key: 'anniversary', label: 'Anniversary', kind: 'yearly', chip: true },
  { key: 'valentines', label: "Valentine's Day", kind: 'festival', chip: true },
  { key: 'mothers_day', label: "Mother's Day", kind: 'festival', chip: true },
  { key: 'karwa_chauth', label: 'Karwa Chauth', kind: 'festival' },
  { key: 'rakhi', label: 'Rakhi', kind: 'festival' },
  { key: 'diwali', label: 'Diwali', kind: 'festival' },
  { key: 'new_year', label: 'New Year', kind: 'festival' },
  { key: 'sympathy', label: 'Condolence', kind: 'once', chip: true },
  { key: 'get_well', label: 'Get well soon', kind: 'once' },
  { key: 'congratulations', label: 'Congratulations', kind: 'once' },
  { key: 'new_baby', label: 'New baby', kind: 'once' },
  { key: 'other', label: 'Other', kind: 'once' },
];

export const occasionByKey = (key) => OCCASIONS.find((o) => o.key === key) || null;

// Shorter text for the one-row chips only.
const CHIP_TEXT = { valentines: "Valentine's", sympathy: 'Sympathy' };
export const chipText = (o) => CHIP_TEXT[o.key] || o.label;

export const OCCASION_LABEL_MAX = 60;

// Same words as OTHER_LABEL_COPY in slipForm.js (kept as its own constant so this file stays import-free).
const OTHER_LABEL_PROBLEM = 'Type what the occasion is, or switch off Every year.';

// Fields to spread into a POST /sales body. Empty object when no occasion is picked.
export function occasionPayload(o) {
  if (!o || !o.occasion) return {};
  if (o.occasion !== 'other') return { occasion: o.occasion };
  return {
    occasion: 'other',
    occasion_label: String(o.occasion_label || '').trim(),
    occasion_yearly: o.occasion_yearly ? 1 : 0,
  };
}

// Plain-language copy when the picked occasion cannot be saved, else null.
export function occasionProblem(o) {
  if (o && o.occasion === 'other' && o.occasion_yearly && !String(o.occasion_label || '').trim()) return OTHER_LABEL_PROBLEM;
  return null;
}
