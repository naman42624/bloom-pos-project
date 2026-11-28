// Day list and edit sheet helpers for the Payroll tab (change attendance while paying).
// Plain functions, no React, so they can be tested in node.

export const DAY_TIMES_MESSAGE = 'Type a start and end time, with the end after the start.';

const range = (d) => (d.clock_in ? (d.clock_out ? `${d.clock_in}–${d.clock_out}` : d.clock_in) : '');

export function dayLabel(day) {
  let text;
  if (day.status === 'none') text = 'No record — counts as absent';
  else if (day.status === 'on_leave') text = 'Leave';
  else if (day.status === 'absent') text = 'Absent';
  else {
    const name = day.status === 'half_day' ? 'Half day' : 'Present';
    if ((day.sessions || 0) >= 2) text = `${name} · ${day.sessions} clock-ins`;
    else text = range(day) ? `${name} ${range(day)}` : name;
  }
  return day.edited ? `${text} · changed` : text;
}

export function daysToShow(days, showAll) {
  const list = days || [];
  if (showAll) return list;
  return list.filter((d) => !(d.status === 'present' && (d.sessions || 0) < 2 && !d.edited));
}

function parseHHMM(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const h = Number(m[1]); const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
const pad = (text) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
  return `${m[1].padStart(2, '0')}:${m[2]}`;
};

export function checkTimes(inText, outText) {
  const a = parseHHMM(inText); const b = parseHHMM(outText);
  if (a == null || b == null || b <= a) return { ok: false, message: DAY_TIMES_MESSAGE };
  return { ok: true, message: '' };
}

export function buildDayBody({ userId, date, status, inText, outText, sessions }) {
  const body = { user_id: userId, date, status };
  const wantsTimes = status === 'present' || status === 'half_day';
  if (wantsTimes && !((sessions || 0) >= 2) && parseHHMM(inText) != null && parseHHMM(outText) != null) {
    body.clock_in = pad(inText);
    body.clock_out = pad(outText);
  }
  return body;
}

export function isEditable(day, today) {
  return !!day && !!today && day.date < today;
}

// Which chip starts selected: the row's own status, Present for a day with no record.
export function chipFor(day) {
  return day.status === 'none' ? 'present' : day.status;
}

// Start/End pre-fill: the row's own times, else the person's usual times.
export function startingTimes(day, defaults) {
  return {
    inText: day.clock_in || (defaults && defaults.clock_in) || '09:00',
    outText: day.clock_out || (defaults && defaults.clock_out) || '18:00',
  };
}

// True when Save would change nothing (so the screen can quietly do nothing).
export function isNoChange(day, { status, inText, outText }) {
  if (day.status === 'none') return status === 'absent';
  if (status !== day.status) return false;
  if (status === 'present' || status === 'half_day') {
    if ((day.sessions || 0) >= 2) return true;
    return pad(inText || '0:00') === (day.clock_in || '') && pad(outText || '0:00') === (day.clock_out || '');
  }
  return true;
}
