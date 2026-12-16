'use strict';
// ─── Duty Reminders Cron ─────────────────────────────────────────────────────
// Sends Telegram DMs to members 5 days and 1 day before their duty slot.
// Requires: grammy bot instance, Supabase configured.
// Run via: startReminderCron(bot) in server.js
// ─────────────────────────────────────────────────────────────────────────────

let cron;
try { cron = require('node-cron'); }
catch { console.warn('[Reminders] node-cron not installed — run npm install node-cron. Reminders disabled.'); }

const { InlineKeyboard } = require('grammy');
const db = require('./supabase');
const commsNotify = require('./commsNotify');

// ─── Reliable Telegram sends (added 15 Dec 2026) ─────────────────────────────
// On 15 Dec 2026 Brendon's 5-day reminder failed with "Network request for
// 'sendMessage' failed" (a one-off network blip on the first send of the day)
// and was never retried. Every send in this file now goes through
// sendWithRetry: transient failures (network errors, 429 rate limits, 5xx)
// are retried with backoff; permanent ones (400 chat not found, 403 bot
// blocked) are not, since retrying can't fix them.
const RETRY_DELAYS_MS = [2000, 5000, 15000];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function isPermanentTelegramError(err) {
  const code = err && err.error_code;
  return code === 400 || code === 403;
}

async function sendWithRetry(fn, label) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isPermanentTelegramError(err) || attempt === RETRY_DELAYS_MS.length) break;
      let wait = RETRY_DELAYS_MS[attempt];
      const retryAfter = err && err.parameters && err.parameters.retry_after;
      if (retryAfter) wait = Math.max(wait, retryAfter * 1000);
      console.warn(`[Reminders] ${label} failed (attempt ${attempt + 1}): ${err.message}. Retrying in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
  throw lastErr;
}

// Drop-in for bot.api with retries on sendMessage/sendPhoto.
function reliable(bot) {
  return {
    sendMessage: (...args) => sendWithRetry(() => bot.api.sendMessage(...args), `sendMessage to ${args[0]}`),
    sendPhoto:   (...args) => sendWithRetry(() => bot.api.sendPhoto(...args),   `sendPhoto to ${args[0]}`),
  };
}

// Looks up a member by exact (case-insensitive) name. Returns
// { member } or { problem } — never guesses between duplicates.
async function findMember(supa, name) {
  const { data, error } = await supa.from('members')
    .select('name, telegram_id, remind_on')
    .ilike('name', name)
    .limit(2);
  if (error) return { problem: `lookup failed (${error.message})` };
  if (!data || !data.length) return { problem: 'no bot member with this name (not registered, or name spelt differently)' };
  if (data.length > 1) return { problem: 'more than one bot member has this name' };
  if (!data[0].telegram_id) return { problem: 'member has no Telegram chat ID' };
  // Inactive members are never messaged (Brendon, 16 Dec 2026). Reported as a
  // problem so a rostered inactive member shows up in the health check.
  if (await db.isInactiveName(name)) return { problem: 'member is marked inactive' };
  return { member: data[0] };
}

async function getSetting(supa, key) {
  const { data } = await supa.from('bot_settings').select('value').eq('key', key).maybeSingle();
  return data ? data.value : null;
}

async function setSetting(supa, key, value) {
  const { error } = await supa.from('bot_settings')
    .upsert({ key, value: String(value), updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) console.warn(`[Reminders] Could not save setting ${key}:`, error.message);
}

async function getCcIds(supa) {
  const out = [];
  for (const ccName of REMINDER_CC_NAMES) {
    const { member } = await findMember(supa, ccName);
    if (member) out.push({ name: ccName, telegram_id: member.telegram_id });
    else console.warn(`[Reminders] CC recipient ${ccName} can't be messaged`);
  }
  return out;
}

async function sendToCc(bot, supa, msg, label) {
  for (const cc of await getCcIds(supa)) {
    try {
      await reliable(bot).sendMessage(cc.telegram_id, msg, { parse_mode: 'HTML' });
      console.log(`[Reminders] Sent ${label} to ${cc.name}`);
    } catch (err) {
      console.error(`[Reminders] ${label} to ${cc.name} failed:`, err.message);
    }
    await sleep(200);
  }
}

const escapeHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Start reminder cron. Fires daily at 09:00 SGT (01:00 UTC).
 * @param {import('grammy').Bot} bot
 */
function startReminderCron(bot) {
  if (!cron) return;

  // Daily at 01:00 UTC (09:00 SGT)
  cron.schedule('0 1 * * *', () => runDailyJobs(bot, 'schedule').catch(err =>
    console.error('[Reminders] Daily run failed:', err.message)), { timezone: 'UTC' });

  // Catch-up: if the bot was down or restarting at 01:00 UTC, the daily run
  // is missed entirely. Twice an hour between 09:15 and 21:45 SGT, run it if
  // it hasn't run yet today. runDailyJobs records the date, so it never
  // runs twice in one day.
  cron.schedule('15,45 1-13 * * *', () => runDailyJobs(bot, 'catch-up').catch(err =>
    console.error('[Reminders] Catch-up run failed:', err.message)), { timezone: 'UTC' });

  initLastRun().catch(err => console.warn('[Reminders] initLastRun failed:', err.message));

  // Every 5 minutes — checks for comms posts whose TL-scheduled "time to
  // post" has arrived. Much finer-grained than the daily digest above,
  // since a TL might pick e.g. 6:30pm for a specific post.
  cron.schedule('*/5 * * * *', () => checkScheduledCommsPosts(bot));

  console.log('[Reminders] Cron scheduled: daily at 09:00 SGT, comms schedule check every 5 min');
}


const LAST_RUN_KEY    = 'daily_reminders_last_run';
const LAST_RESULT_KEY = 'daily_reminders_last_result';
const utcDay = (d = new Date()) => d.toISOString().split('T')[0];

// First start with this code: mark today as already run if 01:00 UTC has
// passed (the old code ran it), so deploying doesn't send a second round.
async function initLastRun() {
  const supa = db.getClient();
  if (!supa) return;
  if (await getSetting(supa, LAST_RUN_KEY)) return;
  const now = new Date();
  const ranToday = now.getUTCHours() >= 1;
  const day = ranToday ? utcDay(now) : utcDay(new Date(now.getTime() - 86400000));
  await setSetting(supa, LAST_RUN_KEY, day);
  console.log(`[Reminders] Initialised ${LAST_RUN_KEY}=${day}`);
}

async function runDailyJobs(bot, trigger) {
  const supa = db.getClient();
  if (!supa) return;
  const today = utcDay();
  if ((await getSetting(supa, LAST_RUN_KEY)) === today) return;
  await setSetting(supa, LAST_RUN_KEY, today); // claim the day before sending

  console.log(`[Reminders] Running daily duty check... (${trigger})`);
  const crashed = [];
  let duty = { sent: 0, problems: [] };
  try { duty = await sendDutyReminders(bot); }
  catch (err) { crashed.push(`duty reminders: ${err.message}`); console.error('[Reminders] Duty reminders crashed:', err); }

  // Each job is isolated so one crash can't skip the rest.
  for (const [name, fn] of [
    ['birthday reminders',     sendBirthdayReminders],
    ['comms reminders',        sendCommsReminders],
    ['availability reminders', sendAvailabilityReminders],
    ['duty health check',      runDutyHealthCheck],
  ]) {
    try { await fn(bot); }
    catch (err) { crashed.push(`${name}: ${err.message}`); console.error(`[Reminders] ${name} crashed:`, err); }
  }

  const failedNames = duty.problems.map(p => p.memberName);
  console.log(`[Reminders] SUMMARY date=${today} trigger=${trigger} sent=${duty.sent} failed=${failedNames.length} crashed=${crashed.length}`);
  await setSetting(supa, LAST_RESULT_KEY, JSON.stringify({
    date: today, ranAt: new Date().toISOString(), trigger,
    sent: duty.sent, failed: failedNames, crashed,
  }));

  if (crashed.length) {
    await sendToCc(bot, supa,
      `🚨 <b>Bot daily job error</b>\n\nPart of today's 9am run crashed, so some reminders may not have gone out:\n` +
      crashed.map(c => `  • ${escapeHtml(c)}`).join('\n'),
      'crash alert');
  }
}

// Daily look 14 days ahead: every Sat/Sun has a roster entry with a team,
// and every rostered name is a bot member the bot can message. Only DMs the
// CC list when something is wrong.
const HEALTH_LOOKAHEAD_DAYS = 14;

async function runDutyHealthCheck(bot) {
  const supa = db.getClient();
  if (!supa) return;

  const days = [];
  for (let i = 1; i <= HEALTH_LOOKAHEAD_DAYS; i++) days.push(utcDay(new Date(Date.now() + i * 86400000)));
  const { data: slots, error } = await supa.from('roster_slots')
    .select('date, session, team').gte('date', days[0]).lte('date', days[days.length - 1]).order('date');
  if (error) throw new Error(`roster read failed: ${error.message}`);

  const issues = [];
  for (const d of days) {
    const dow = new Date(d + 'T00:00:00Z').getUTCDay();
    if ((dow === 0 || dow === 6) && !(slots || []).some(s => s.date === d)) {
      issues.push(`${d} (${dow === 6 ? 'Sat' : 'Sun'}): no roster entry`);
    }
  }

  const checked = {};
  for (const slot of slots || []) {
    if (!slot.team || !slot.team.length) { issues.push(`${slot.date} (${slot.session}): team is empty`); continue; }
    for (const name of slot.team) {
      if (!(name in checked)) {
        const { member, problem } = await findMember(supa, name);
        let p = problem || null;
        if (member && !member.remind_on) p = 'has reminders turned off';
        if (member && !p) {
          try { await sendWithRetry(() => bot.api.getChat(member.telegram_id), `getChat ${name}`); }
          catch (err) { p = `bot can't reach their chat (${err.message})`; }
        }
        checked[name] = p;
      }
      if (checked[name]) issues.push(`${slot.date} (${slot.session}) ${name}: ${checked[name]}`);
    }
  }

  if (!issues.length) { console.log(`[Reminders] Health check OK for next ${HEALTH_LOOKAHEAD_DAYS} days`); return; }
  console.warn(`[Reminders] Health check found ${issues.length} issue(s)`);
  await sendToCc(bot, supa,
    `🩺 <b>Roster check — next ${HEALTH_LOOKAHEAD_DAYS} days</b>\n\nThese will stop serving reminders reaching the right people:\n` +
    issues.map(i => `  • ${escapeHtml(i)}`).join('\n') +
    `\n\nFix them in the portal roster or members list. I'll check again tomorrow at 9am.`,
    'health check alert');
}

// TLs who get birthday heads-up DMs (same list the bot uses for admin access)
const BIRTHDAY_TL_NAMES = (process.env.TL_NAMES || 'Brendon,Judy,Wee Shing').split(',').map(n => n.trim());

// Who gets a CC digest whenever duty reminders actually go out. Defaults to
// just Brendon; set REMINDER_CC_NAMES on Railway (comma-separated) to add
// others without a redeploy.
const REMINDER_CC_NAMES = (process.env.REMINDER_CC_NAMES || 'Brendon').split(',').map(n => n.trim());

// Sends a single digest DM (not a per-member duplicate) to REMINDER_CC_NAMES
// listing everything sendDutyReminders just sent out. Skipped entirely if
// nothing was sent that day (expected on most days — only fires when a slot
// is exactly 5 or 1 day out).
async function ccDutyReminders(bot, sentLog) {
  if (!sentLog.length) return;
  const supa = db.getClient();
  if (!supa) return;

  const lines = sentLog.map(s =>
    `  • <b>${s.memberName}</b> — ${s.daysUntil}d reminder for ${s.date} (${s.session})`
  ).join('\n');
  const msg = `📋 <b>Duty Reminder Digest</b>\n\n${lines}`;

  for (const ccName of REMINDER_CC_NAMES) {
    if (await db.isInactiveName(ccName)) continue; // never message inactive members
    const { data: cc } = await supa.from('members').select('telegram_id').ilike('name', ccName).single();
    if (!cc?.telegram_id) continue;
    try {
      await reliable(bot).sendMessage(cc.telegram_id, msg, { parse_mode: 'HTML' });
      console.log(`[Reminders] Sent CC digest to ${ccName}`);
    } catch (err) {
      console.warn(`[Reminders] CC digest to ${ccName} failed:`, err.message);
    }
    await new Promise(r => setTimeout(r, 200));
  }
}

/**
 * DMs the TLs when a member's birthday is today, or exactly 7 days away —
 * mirrors the 5-day/1-day pattern used for duty reminders. Runs as part of
 * the daily cron; only sends a message on days where something's actually
 * upcoming, so it doesn't repeat for the same birthday every day.
 */
async function sendBirthdayReminders(bot) {
  const supa = db.getClient();
  if (!supa) return;

  const { data: rows } = await supa.from('member_roster')
    .select('name, date_of_birth')
    .eq('is_active', true)
    .not('date_of_birth', 'is', null);
  if (!rows?.length) return;

  const today = new Date(); today.setHours(0, 0, 0, 0);
  const fmtMD = (d) => d.toLocaleDateString('en-SG', { day: 'numeric', month: 'short' });

  const todayList = [];
  const weekList  = [];

  for (const r of rows) {
    const dob = new Date(r.date_of_birth + 'T00:00:00');
    let next = new Date(today.getFullYear(), dob.getMonth(), dob.getDate());
    if (next < today) next = new Date(today.getFullYear() + 1, dob.getMonth(), dob.getDate());
    const daysUntil = Math.round((next - today) / 86400000);

    if (daysUntil === 0) todayList.push({ name: r.name, display: fmtMD(dob) });
    else if (daysUntil === 7) weekList.push({ name: r.name, display: fmtMD(dob) });
  }

  if (!todayList.length && !weekList.length) return;

  let msg = `🎂 <b>Birthday Reminder</b>\n\n`;
  if (todayList.length) {
    msg += `🎉 <b>Today:</b>\n${todayList.map(u => `  • ${u.name} (${u.display})`).join('\n')}\n\n`;
  }
  if (weekList.length) {
    msg += `📅 <b>In 7 days:</b>\n${weekList.map(u => `  • ${u.name} (${u.display})`).join('\n')}\n\n`;
  }
  msg += `<i>Worth factoring into next month's roster.</i>`;

  for (const tlName of BIRTHDAY_TL_NAMES) {
    if (await db.isInactiveName(tlName)) continue; // never message inactive members
    const { data: tl } = await supa.from('members').select('telegram_id').ilike('name', tlName).single();
    if (!tl?.telegram_id) continue;
    try {
      await reliable(bot).sendMessage(tl.telegram_id, msg, { parse_mode: 'HTML' });
      console.log(`[Reminders] Sent birthday reminder to ${tlName}`);
    } catch (err) {
      console.warn(`[Reminders] Birthday DM to ${tlName} failed:`, err.message);
    }
    await new Promise(r => setTimeout(r, 200));
  }
}

async function sendDutyReminders(bot) {
  const supa = db.getClient();
  if (!supa) return { sent: 0, problems: [] };

  const today    = new Date();
  const in5Days  = new Date(today); in5Days.setDate(today.getDate() + 5);
  const in1Day   = new Date(today); in1Day.setDate(today.getDate() + 1);

  const fmt = (d) => d.toISOString().split('T')[0];

  // Get slots on both target dates
  const { data: slots, error } = await supa.from('roster_slots')
    .select('*')
    .in('date', [fmt(in5Days), fmt(in1Day)]);
  if (error) throw new Error(`roster read failed: ${error.message}`);

  if (!slots?.length) return { sent: 0, problems: [] };

  const sentLog  = []; // { memberName, daysUntil, date, session } — for the CC digest below
  const problems = []; // { memberName, daysUntil, date, session, reason } — reminders that did NOT go out

  for (const slot of slots) {
    const daysUntil = slot.date === fmt(in1Day) ? 1 : 5;

    for (const memberName of (slot.team || [])) {
      const base = { memberName, daysUntil, date: slot.date, session: slot.session };
      const { member, problem } = await findMember(supa, memberName);
      if (problem) {
        console.error(`[Reminders] Can't remind ${memberName}: ${problem}`);
        problems.push({ ...base, reason: problem });
        continue;
      }
      if (!member.remind_on) {
        console.log(`[Reminders] ${memberName} has reminders turned off, skipped`);
        continue;
      }

      const msg = daysUntil === 1
        ? oneDayMsg(slot, memberName)
        : fiveDayMsg(slot, memberName);
      const kb = confirmKb(slot.id);

      try {
        await reliable(bot).sendMessage(member.telegram_id, msg, { parse_mode: 'HTML', reply_markup: kb });
        console.log(`[Reminders] Sent ${daysUntil}d reminder to ${memberName}`);
        sentLog.push(base);
      } catch (err) {
        console.error(`[Reminders] Failed to DM ${memberName} after retries:`, err.message);
        problems.push({ ...base, reason: err.message });
      }

      // Small delay to avoid Telegram rate limits
      await sleep(200);
    }
  }

  await ccDutyReminders(bot, sentLog);

  if (problems.length) {
    const lines = problems.map(p =>
      `  • <b>${escapeHtml(p.memberName)}</b> — ${p.daysUntil}d reminder for ${p.date} (${p.session}): ${escapeHtml(p.reason)}`
    ).join('\n');
    await sendToCc(bot, supa,
      `⚠️ <b>Duty reminders NOT delivered</b>\n\n${lines}\n\nThese people haven't been reminded. Please message them directly.`,
      'failed-reminder alert');
  }

  return { sent: sentLog.length, problems };
}

function fiveDayMsg(slot, name) {
  const partners = (slot.team || []).filter(n => n !== name).join(' & ') || '—';
  return (
    `⏰ <b>W2R Reminder — 5 Days to Go!</b>\n\n` +
    `Hi <b>${name}</b> 👋\n\n` +
    `You're rostered to serve W2R on:\n` +
    `📅 <b>${slot.date}</b> (${slot.session})\n` +
    `👥 Serving with: ${partners}\n\n` +
    `Can you still make it? Tap below to confirm, or use Roster → Request Swap if not.\n\n` +
    `— Sustainability Ministry 🌿`
  );
}

function oneDayMsg(slot, name) {
  const partners = (slot.team || []).filter(n => n !== name).join(' & ') || '—';
  return (
    `🌿 <b>W2R Reminder — Serving Tomorrow!</b>\n\n` +
    `Hi <b>${name}</b>!\n\n` +
    `You're on duty <b>tomorrow</b>:\n` +
    `📅 <b>${slot.date}</b> (${slot.session})\n` +
    `👥 With: ${partners}\n\n` +
    `Please confirm you're all set below!\n\n` +
    `— Sustainability Ministry 🌿`
  );
}

// Inline confirm / can't-make-it buttons attached to each DM reminder.
// slotId lets the bot's callback handler (bot/index.js, remind:confirm /
// remind:cantmake) know which duty this was about.
function confirmKb(slotId) {
  return new InlineKeyboard()
    .text('✅ I\'ll be there', `remind:confirm:${slotId}`)
    .text('⚠️ Can\'t make it', `remind:cantmake:${slotId}`);
}

// Post a session summary to the group after a duty day
async function postSessionSummary(bot, slotDate) {
  const supa = db.getClient();
  if (!supa || !process.env.TELEGRAM_CHAT_ID) return;

  const { data: logs } = await supa.from('data_logs')
    .select('*').eq('session_date', slotDate);

  if (!logs?.length) return;

  const cb    = logs.filter(l => l.type === 'cardboard').reduce((s, l) => s + Number(l.kg), 0);
  const pl    = logs.filter(l => l.type === 'plastic').reduce((s, l) => s + Number(l.kg), 0);
  const by    = [...new Set(logs.map(l => l.logged_by))].join(', ');
  const pics  = logs.filter(l => l.image_url || l.file_id).length;

  const { calcCO2e } = require('./carbon');
  const impact = calcCO2e(cb, pl);

  const msg =
    `📊 <b>Session Summary — ${slotDate}</b>\n\n` +
    `📦 Cardboard: <b>${cb.toFixed(1)} kg</b>\n` +
    `🍶 Plastic:   <b>${pl.toFixed(1)} kg</b>\n` +
    `🌍 CO₂e avoided: <b>${impact.co2eKg} kg</b>\n` +
    `📷 ${pics} photo${pics !== 1 ? 's' : ''} logged\n` +
    `👥 Logged by: ${by}\n\n` +
    `Great work team! 💪🌿`;

  await reliable(bot).sendMessage(process.env.TELEGRAM_CHAT_ID, msg, { parse_mode: 'HTML' }).catch(() => {});
}

/**
 * Comms post-planning reminders — runs as part of the daily cron alongside
 * duty/birthday reminders. Three separate nudges, all opt-in via what's
 * actually due (skips silently if nothing qualifies, same pattern as the
 * duty reminders):
 *   1. Owner nudge — post is scheduled for tomorrow but still idea/draft/
 *      planned (never submitted for review).
 *   2. TL nudge — any post currently sitting in pending_review, so approvals
 *      don't get missed.
 *   3. TL nudge — approved posts due today/tomorrow, ready to actually publish.
 */
async function sendCommsReminders(bot) {
  const supa = db.getClient();
  if (!supa) return;

  const today     = new Date(); today.setHours(0, 0, 0, 0);
  const tomorrow  = new Date(today); tomorrow.setDate(today.getDate() + 1);
  const in2Days   = new Date(today); in2Days.setDate(today.getDate() + 2);
  const in5Days   = new Date(today); in5Days.setDate(today.getDate() + 5);
  const fmt = (d) => d.toISOString().split('T')[0];

  const { data: posts } = await supa.from('comms_posts')
    .select('*')
    .in('status', ['idea', 'draft', 'planned', 'pending_review', 'needs_changes', 'approved'])
    .gte('date', fmt(today));
  if (!posts?.length) return;

  // 1. Assignee nudge — post is due in 5 days OR tomorrow. Two reasons to
  // nudge (9 Jul 2026, per Brendon — a post that's actually been worked on
  // shouldn't keep nagging just because it hasn't been submitted yet):
  //  - Not started at all: idea/planned (bare, nothing written) or
  //    needs_changes (TL sent it back, always worth a nudge).
  //  - Has been worked on (draft/pending_review/approved) but has an
  //    unresolved comment waiting on a reply — comms_comments.resolved=false.
  // A draft that's simply "not submitted yet" but has no open comments is
  // left alone — it's been worked on, no need to nag.
  const upcoming = posts.filter(p => p.date === fmt(tomorrow) || p.date === fmt(in5Days));
  let unresolvedCommentPostIds = new Set();
  if (upcoming.length) {
    const { data: unresolved } = await supa.from('comms_comments')
      .select('post_id').eq('resolved', false).in('post_id', upcoming.map(p => p.id));
    unresolvedCommentPostIds = new Set((unresolved || []).map(c => c.post_id));
  }

  const NOT_STARTED_STATUSES = ['idea', 'planned'];
  const needsAction = upcoming.filter(p =>
    p.status === 'needs_changes' ||
    NOT_STARTED_STATUSES.includes(p.status) ||
    unresolvedCommentPostIds.has(p.id)
  );
  for (const p of needsAction) {
    const daysOut = p.date === fmt(tomorrow) ? 1 : 5;
    const names = commsNotify.recipientNames(p);
    const hasUnresolvedComments = unresolvedCommentPostIds.has(p.id);
    const action = p.status === 'needs_changes'
      ? `still has TL feedback to address${p.rejected_reason ? ` — "${p.rejected_reason}"` : ''}`
      : hasUnresolvedComments
        ? `has a comment waiting on a reply`
        : `hasn't been started yet`;
    const msg =
      `⏰ <b>Comms reminder — ${daysOut} day${daysOut > 1 ? 's' : ''} to go!</b>\n\n` +
      `📅 "${p.theme}" is scheduled for ${commsNotify.fmtDate(p.date)} but ${action}.\n\n` +
      (hasUnresolvedComments
        ? `Check the comments in the portal Comms tab and reply, or mark it resolved.`
        : `Finish it up in the portal Comms tab and tap Submit for Review.`);
    for (const name of names) {
      const id = await commsNotify.getTelegramIdForName(name);
      if (!id) continue;
      try {
        await reliable(bot).sendMessage(id, msg, { parse_mode: 'HTML' });
        console.log(`[Reminders] Sent comms nudge (${daysOut}d) to ${name}`);
      } catch (err) {
        console.warn(`[Reminders] Comms nudge to ${name} failed:`, err.message);
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }

  // 2. TL nudge — pending approvals
  const pendingReview = posts.filter(p => p.status === 'pending_review');
  if (pendingReview.length) {
    const lines = pendingReview.map(p => `  • ${commsNotify.fmtDate(p.date)} — ${p.theme}`).join('\n');
    const msg = `✅ <b>Comms — Pending Your Approval</b>\n\n${lines}\n\nOpen the bot's 📢 Comms menu to review.`;
    const tls = await commsNotify.getTLTelegramIds();
    for (const tl of tls) {
      try {
        await reliable(bot).sendMessage(tl.telegram_id, msg, { parse_mode: 'HTML' });
      } catch (err) {
        console.warn(`[Reminders] Comms approval nudge to ${tl.name} failed:`, err.message);
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }

  // 3. TL nudge — approved posts due in 2 days, tomorrow, or today, ready to publish
  const readyToPost = posts.filter(p =>
    p.status === 'approved' && (p.date === fmt(today) || p.date === fmt(tomorrow) || p.date === fmt(in2Days))
  );
  if (readyToPost.length) {
    const lines = readyToPost.map(p => `  • ${commsNotify.fmtDate(p.date)} — ${p.theme}`).join('\n');
    const msg = `📮 <b>Comms — Ready to Post</b>\n\n${lines}\n\nOpen the bot's 📢 Comms menu → Ready to Post, publish it, then tap Mark as Posted.`;
    const tls = await commsNotify.getTLTelegramIds();
    for (const tl of tls) {
      try {
        await reliable(bot).sendMessage(tl.telegram_id, msg, { parse_mode: 'HTML' });
      } catch (err) {
        console.warn(`[Reminders] Comms ready-to-post nudge to ${tl.name} failed:`, err.message);
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }
}

/**
 * Fires the exact-time "post now" ping for comms posts a TL scheduled via
 * the bot's ⏰ Schedule Reminder flow (comms_posts.scheduled_post_time).
 * Runs every 5 minutes (see startReminderCron); picks up anything whose
 * scheduled time has passed in the last 10 minutes and hasn't been pinged
 * yet (scheduled_reminder_sent guards against re-firing every tick).
 * DMs whoever approved the post (falls back to all TLs) with a one-tap
 * "▶️ Post Now" button — same `comms:postnow` callback bot/index.js uses
 * elsewhere, which publishes straight to COMMS_CHANNEL_ID when configured
 * (added 9 Jul 2026) and falls back to reminder-only if it isn't.
 */
async function checkScheduledCommsPosts(bot) {
  const supa = db.getClient();
  if (!supa) return;

  const now = new Date();
  const windowStart = new Date(now.getTime() - 10 * 60 * 1000); // last 10 min, matches the 5-min poll with overlap

  const { data: due } = await supa.from('comms_posts')
    .select('*')
    .eq('status', 'approved')
    .eq('scheduled_reminder_sent', false)
    .not('scheduled_post_time', 'is', null)
    .lte('scheduled_post_time', now.toISOString())
    .gte('scheduled_post_time', windowStart.toISOString());

  if (!due?.length) return;

  for (const p of due) {
    const kb = new InlineKeyboard().text('▶️ Post Now', `comms:postnow:${p.id}`);
    const msg =
      `🔔 <b>Time to post!</b>\n\n📅 ${commsNotify.fmtDate(p.date)}\n📝 ${p.theme}\n\n` +
      (commsNotify.COMMS_CHANNEL_ID
        ? `Tap below and I'll post it to the channel and mark it done.`
        : `Publish it now, then tap the button below once it's live.`);

    const approverName = p.approved_by;
    const recipients = approverName ? [approverName] : (await commsNotify.getTLTelegramIds()).map(t => t.name);

    for (const name of recipients) {
      const id = await commsNotify.getTelegramIdForName(name);
      if (!id) continue;
      try {
        if (p.image_url) await reliable(bot).sendPhoto(id, p.image_url, { caption: msg, parse_mode: 'HTML', reply_markup: kb });
        else await reliable(bot).sendMessage(id, msg, { parse_mode: 'HTML', reply_markup: kb });
        console.log(`[Reminders] Sent scheduled post-time ping for post ${p.id} to ${name}`);
      } catch (err) {
        console.warn(`[Reminders] Scheduled comms ping to ${name} failed:`, err.message);
      }
      await new Promise(r => setTimeout(r, 200));
    }

    await supa.from('comms_posts').update({ scheduled_reminder_sent: true }).eq('id', p.id);
  }
}

// ─── Availability request reminders (added 18 Jul 2026, per Brendon) ──────
// Members get a max-3-day response window. Day 1 = gentle nudge, day 3 =
// final call — both driven off `requested_at` (set once when the request
// DM is sent) vs `submitted_at` (only set on a real submission), so this
// never double-counts someone who's genuinely unavailable every date as
// "hasn't responded" (the old dates_unavail=all-dates placeholder was
// ambiguous that way). reminder1_sent_at/reminder3_sent_at stop each tier
// from re-firing on the next day's cron run.
// Deliberately text-only, not a re-send of the toggle keyboard — the
// original request message's buttons are still fully live (session state
// now persists across restarts, see bot/index.js's Supabase-backed session
// storage), so members can just scroll back up to it rather than needing a
// fresh copy.
async function sendAvailabilityReminders(bot) {
  const supa = db.getClient();
  if (!supa) return;

  const outstanding = await db.getOutstandingAvailability();
  if (!outstanding.length) return;

  const DAY = 86400000;
  const now = Date.now();
  const idCache = {};
  async function telegramIdFor(name) {
    if (name in idCache) return idCache[name];
    const { data } = await supa.from('members').select('telegram_id').ilike('name', name).single();
    idCache[name] = data?.telegram_id || null;
    return idCache[name];
  }

  let day1Sent = 0, day3Sent = 0;

  for (const row of outstanding) {
    if (!row.requested_at) continue;
    const daysSince = (now - new Date(row.requested_at).getTime()) / DAY;

    if (daysSince >= 1 && !row.reminder1_sent_at) {
      const id = await telegramIdFor(row.member_name);
      if (id) {
        const msg =
          `📅 <b>Reminder</b> — you haven't submitted your availability for <b>${row.month}</b> yet.\n\n` +
          `Scroll up to the "Unavailability Check — ${row.month}" message and tap through it when you get a chance.`;
        try {
          await reliable(bot).sendMessage(id, msg, { parse_mode: 'HTML' });
          await db.markAvailabilityReminderSent(row.month, row.member_name, 'reminder1_sent_at');
          day1Sent++;
        } catch (err) {
          console.warn(`[Reminders] Availability day-1 nudge to ${row.member_name} failed:`, err.message);
        }
        await new Promise(r => setTimeout(r, 200));
      }
    }

    if (daysSince >= 3 && !row.reminder3_sent_at) {
      const id = await telegramIdFor(row.member_name);
      if (id) {
        const msg =
          `⏰ <b>Final call</b> — your availability for <b>${row.month}</b> was due today and we still don't have your response.\n\n` +
          `Please submit as soon as you can so the roster isn't held up. Scroll up to the "Unavailability Check — ${row.month}" message to answer.`;
        try {
          await reliable(bot).sendMessage(id, msg, { parse_mode: 'HTML' });
          await db.markAvailabilityReminderSent(row.month, row.member_name, 'reminder3_sent_at');
          day3Sent++;
        } catch (err) {
          console.warn(`[Reminders] Availability day-3 final call to ${row.member_name} failed:`, err.message);
        }
        await new Promise(r => setTimeout(r, 200));
      }
    }
  }

  if (day1Sent || day3Sent) {
    console.log(`[Reminders] Availability: ${day1Sent} day-1 nudge(s), ${day3Sent} day-3 final call(s).`);
  }
}

module.exports = {
  startReminderCron, postSessionSummary, sendBirthdayReminders, sendDutyReminders,
  sendCommsReminders, checkScheduledCommsPosts, sendAvailabilityReminders,
  runDailyJobs, runDutyHealthCheck, sendWithRetry,
};
