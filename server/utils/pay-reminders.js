// Staff pay account: the "ran ahead" notice and payday reminders (PR 4 Task 5).
// Both go to the owner only for now (managers get pay access in a follow-up).
// Async DB layer only. A failure here is logged and swallowed: it must never
// break the advance or the server.
const pc = require('./pay-cycle');
const pa = require('./pay-account');
const { todayStr, nowTimeStr } = require('./time');
const { createNotification } = require('../routes/notifications');

const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const REMIND_AFTER_HOUR = 8; // shop time

// Active owners, minus anyone who must not be told (the person who did it).
async function notifyOwners(db, { excludeUserId, title, body, type, data }) {
  const owners = await db.prepare("SELECT id FROM users WHERE role = 'owner' AND is_active = 1").all();
  const ids = owners.map((o) => Number(o.id)).filter((id) => id !== Number(excludeUserId));
  if (ids.length) await createNotification({ userIds: ids, title, body, type, data });
  return ids.length;
}

async function loadAccountCard(db, userId) {
  return db.prepare(`
    SELECT s.cycle_start_day, s.payday, to_char(s.pay_account_from, 'YYYY-MM-DD') AS pay_account_from, u.name
    FROM employee_salaries s JOIN users u ON u.id = s.user_id
    WHERE s.user_id = ? AND s.salary_type = 'monthly' AND s.pay_account_from IS NOT NULL AND u.is_active = 1
    ORDER BY s.id LIMIT 1
  `).get(userId);
}

// After a committed advance: tells the owner when the person has been given
// and paid more than they have earned so far. An advance lands in the cycle
// holding its date (today), or the first open one after it. Never throws.
async function checkRanAhead(db, userId, giverId, today = todayStr()) {
  try {
    const card = await loadAccountCard(db, userId);
    if (!card) return false;
    const cycleDay = Number(card.cycle_start_day) || 1;
    let start = pc.cycleFor(today, cycleDay).start;
    let r = await pa.computeCycle(db, userId, start, { today });
    for (let i = 0; r.locked && i < 12; i++) {
      start = pc.nextCycleStart(start, cycleDay);
      r = await pa.computeCycle(db, userId, start, { today });
    }
    const over = Math.round((Number(r.given_total) + Number(r.paid_total) - Number(r.earned_to_date)) * 100) / 100;
    if (!(over > 0)) return false;
    await notifyOwners(db, {
      excludeUserId: giverId,
      title: 'Advance ahead of pay',
      body: `${card.name} has been given ${inr(over)} more than earned so far this month.`,
      type: 'pay_ran_ahead',
      data: { screen: 'PayAccount', userId: Number(userId) },
    });
    return true;
  } catch (err) {
    console.error('pay ran-ahead notice failed:', err.message);
    return false;
  }
}

// Payday reminders. For everyone on the account, looks at the cycle before,
// the current one and the next one that is still open; one whose payday is
// tomorrow or today gets one note to the owner, recorded in audit_logs so a
// second run (or a restart) sends nothing more. Returns how many were sent.
async function runPayReminders(db, today = todayStr(), opts = {}) {
  let sent = 0;
  const tomorrow = pc.addDays(today, 1);
  const people = await db.prepare(`
    SELECT s.user_id FROM employee_salaries s JOIN users u ON u.id = s.user_id
    WHERE s.salary_type = 'monthly' AND s.pay_account_from IS NOT NULL AND u.is_active = 1
  `).all();
  const only = Array.isArray(opts.userIds) ? new Set(opts.userIds.map(Number)) : null; // tests
  for (const p of people) {
    if (only && !only.has(Number(p.user_id))) continue;
    try {
      const userId = Number(p.user_id);
      const card = await loadAccountCard(db, userId);
      if (!card) continue;
      const cycleDay = Number(card.cycle_start_day) || 1;
      const payday = card.payday == null ? null : Number(card.payday);
      const cur = pc.cycleFor(today, cycleDay);
      const cycles = [
        pc.cycleFor(pc.addDays(cur.start, -1), cycleDay), cur,
        pc.cycleFor(pc.nextCycleStart(cur.start, cycleDay), cycleDay),
      ];
      for (const cycle of cycles) {
        if (cycle.start < card.pay_account_from) continue;
        const day = pc.paydayFor(cycle, payday, cycleDay);
        const when = day === today ? 'today' : (day === tomorrow ? 'tomorrow' : null);
        if (!when) continue;
        const action = `${when}:${cycle.start}`;
        const done = await db.prepare("SELECT 1 AS x FROM audit_logs WHERE entity_type = 'pay_reminder' AND entity_id = ? AND action = ?").get(userId, action);
        if (done) continue;
        const r = await pa.computeCycle(db, userId, cycle.start, { today });
        if (r.locked) continue; // already closed, nothing to pay
        if (when === 'today' && !(Number(r.due) > 0)) continue;
        const body = when === 'tomorrow' ? `${card.name}'s pay is due tomorrow` : `${card.name}'s pay is due today: ${inr(r.due)}`;
        await notifyOwners(db, { title: 'Pay due', body, type: 'pay_reminder', data: { screen: 'PayAccount', userId, cycleStart: cycle.start } });
        await db.prepare(`
          INSERT INTO audit_logs (entity_type, entity_id, user_id, action, previous_state, new_state, created_at)
          VALUES ('pay_reminder', ?, NULL, ?, NULL, ?, CURRENT_TIMESTAMP)
        `).run(userId, action, JSON.stringify({ cycle_start: cycle.start, payday: day }));
        sent++;
      }
    } catch (err) {
      console.error('pay reminder failed for user', p.user_id, err.message);
    }
  }
  return sent;
}

// Run once at boot and every 60 minutes; only after 08:00 shop time.
function schedulePayReminders(getDb) {
  const tick = async () => {
    try {
      if (Number(nowTimeStr().slice(0, 2)) < REMIND_AFTER_HOUR) return;
      await runPayReminders(await getDb());
    } catch (err) { console.error('pay reminders failed:', err.message); }
  };
  tick();
  return setInterval(tick, 60 * 60 * 1000);
}

module.exports = { checkRanAhead, runPayReminders, schedulePayReminders };
