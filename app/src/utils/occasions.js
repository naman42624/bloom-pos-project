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
