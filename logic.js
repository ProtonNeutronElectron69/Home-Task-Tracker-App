/*
 * Date and scheduling logic for Home Task Tracker.
 * Shared by the web app (loaded as a plain script) and the tests (Node).
 * Dates are always plain "YYYY-MM-DD" strings so time zones never shift a due date.
 */
(function (root) {
  'use strict';

  const DUE_SOON_DAYS = 14;

  function parse(d) {
    const [y, m, day] = d.split('-').map(Number);
    return { y, m, d: day };
  }

  function fmt(y, m, d) {
    return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }

  function toUTC(d) {
    const p = parse(d);
    return Date.UTC(p.y, p.m - 1, p.d);
  }

  function fromUTC(ms) {
    const dt = new Date(ms);
    return fmt(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }

  function todayStr(now) {
    const n = now || new Date();
    return fmt(n.getFullYear(), n.getMonth() + 1, n.getDate());
  }

  function addDays(d, n) {
    return fromUTC(toUTC(d) + n * 86400000);
  }

  function addMonths(d, n) {
    const p = parse(d);
    const total = p.y * 12 + (p.m - 1) + n;
    const y = Math.floor(total / 12);
    const m = (total % 12) + 1;
    return fmt(y, m, Math.min(p.d, daysInMonth(y, m)));
  }

  // Add `n` repeats of an interval like {every: 6, unit: 'months'}.
  function addInterval(d, every, unit, n) {
    const k = (n === undefined ? 1 : n) * every;
    switch (unit) {
      case 'days': return addDays(d, k);
      case 'weeks': return addDays(d, k * 7);
      case 'months': return addMonths(d, k);
      case 'years': return addMonths(d, k * 12);
      default: throw new Error('Unknown unit ' + unit);
    }
  }

  function endOfMonth(d) {
    const p = parse(d);
    return fmt(p.y, p.m, daysInMonth(p.y, p.m));
  }

  // Monthly-or-longer repeats are due on the last day of their month.
  function snapsToMonthEnd(r) {
    return !!r && !r.seasons && (r.unit === 'months' || r.unit === 'years');
  }

  function dayOfWeek(d) {
    return new Date(toUTC(d)).getUTCDay(); // 0 = Sunday
  }

  // Nearest given weekday (default Sunday) within 3 days either side.
  function nearestWeekday(d, dow) {
    const diff = (((dow || 0) - dayOfWeek(d)) % 7 + 7) % 7; // days forward to target
    return diff <= 3 ? addDays(d, diff) : addDays(d, diff - 7);
  }

  function nextWeekdayOnOrAfter(d, dow) {
    const diff = (((dow || 0) - dayOfWeek(d)) % 7 + 7) % 7;
    return addDays(d, diff);
  }

  function monthOf(d) { return parse(d).m; }

  // Seasonal repeats: {seasons: [{months: [5,6,7,8,9], every: 1, unit: 'weeks'}, ...], weekday: 0}
  function seasonFor(r, d) {
    const m = monthOf(d);
    return r.seasons.find(x => x.months.includes(m)) || null;
  }

  // Next seasonal due date after a watering on `ref`.
  function nextSeasonal(r, ref) {
    const dow = r.weekday === undefined ? 0 : r.weekday;
    const cur = seasonFor(r, ref);
    // First day of the next month whose season differs from the current one.
    let boundary = null;
    let probe = ref;
    for (let i = 0; i < 13; i++) {
      probe = addMonths(fmt(parse(probe).y, parse(probe).m, 1), 1);
      if (seasonFor(r, probe) !== cur) { boundary = probe; break; }
    }
    let next = null;
    if (cur) next = nearestWeekday(addInterval(ref, cur.every, cur.unit), dow);
    if (next && !seasonFor(r, next)) next = null; // would land in a month with no watering
    if (boundary) {
      // Skip months with no watering at all (e.g. rye grass in summer).
      let start = boundary;
      for (let i = 0; i < 13 && !seasonFor(r, start); i++) start = addMonths(start, 1);
      const firstOfNew = nextWeekdayOnOrAfter(start, dow);
      if (!next || firstOfNew < next) next = firstOfNew;
    }
    if (!next || next <= ref) next = nextWeekdayOnOrAfter(addDays(ref, 1), dow);
    return next;
  }

  function diffDays(a, b) {
    return Math.round((toUTC(b) - toUTC(a)) / 86400000);
  }

  // The schedule's anchor: occurrences fall on anchor + k * interval.
  function anchorOf(task) {
    return task.repeat && task.repeat.from === 'schedule' && task.start ? task.start : task.due;
  }

  // First occurrence strictly after `after`.
  function nextOccurrenceAfter(anchor, every, unit, after) {
    let k = 0;
    let occ = anchor;
    while (occ <= after && k < 100000) {
      k += 1;
      occ = addInterval(anchor, every, unit, k);
    }
    return occ;
  }

  // Work out the new due date after a task is completed on `doneDate`.
  // "schedule" tasks stay on their calendar rhythm (e.g. every June and December);
  // "completion" tasks restart the clock from the day you did them.
  function nextDueAfterCompletion(task, doneDate) {
    const r = task.repeat;
    if (!r) return null;
    const ref = task.due && task.due > doneDate ? task.due : doneDate;
    if (r.seasons) return nextSeasonal(r, ref);
    let next;
    if (r.from === 'completion' || !task.due) {
      next = addInterval(doneDate, r.every, r.unit);
    } else {
      next = nextOccurrenceAfter(anchorOf(task), r.every, r.unit, ref);
    }
    if (snapsToMonthEnd(r)) {
      next = endOfMonth(next);
      if (next <= ref) next = endOfMonth(addInterval(next, r.every, r.unit));
    }
    return next;
  }

  // All due dates of a task between start and end (inclusive), for the calendar.
  function occurrencesBetween(task, start, end) {
    if (!task.due || task.done) return [];
    if (!task.repeat) return task.due >= start && task.due <= end ? [task.due] : [];
    const r = task.repeat;
    const out = [];
    if (r.seasons) {
      let occ = task.due;
      for (let i = 0; occ <= end && i < 2000; i++) {
        if (occ >= start) out.push(occ);
        occ = nextSeasonal(r, occ);
      }
      return out;
    }
    const snap = snapsToMonthEnd(r) ? endOfMonth : (x => x);
    const anchor = task.repeat.from === 'schedule' ? anchorOf(task) : task.due;
    let k = 0;
    let occ = anchor;
    // Skip forward to the current due date.
    while (occ < task.due && k < 100000) { k += 1; occ = addInterval(anchor, r.every, r.unit, k); }
    while (snap(occ) <= end && k < 100000) {
      if (snap(occ) >= start) out.push(snap(occ));
      k += 1;
      occ = addInterval(anchor, r.every, r.unit, k);
    }
    return out;
  }

  // overdue | soon | upcoming | nodate | done
  function statusOf(task, today, soonDays) {
    if (task.done) return 'done';
    if (!task.due) return 'nodate';
    const days = diffDays(today, task.due);
    if (days < 0) return 'overdue';
    if (days <= (soonDays === undefined ? DUE_SOON_DAYS : soonDays)) return 'soon';
    return 'upcoming';
  }

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function describeEvery(every, unit) {
    const u = every === 1 ? unit.replace(/s$/, '') : unit;
    return every === 1 ? `every ${u}` : `every ${every} ${u}`;
  }

  function describeRepeat(r, today) {
    if (!r) return 'One time';
    if (r.seasons) {
      const cur = today ? seasonFor(r, today) : null;
      return 'Seasonal: ' + (cur ? `${describeEvery(cur.every, cur.unit)} now` : 'not watering now');
    }
    const unit = r.every === 1 ? r.unit.replace(/s$/, '') : r.unit;
    const named = { '1 day': 'Daily', '1 week': 'Weekly', '1 month': 'Monthly', '1 year': 'Yearly', '6 months': 'Twice a year', '3 months': 'Quarterly' };
    const key = `${r.every} ${unit}`;
    return named[key] || `Every ${r.every} ${unit}`;
  }

  function describeDue(task, today) {
    if (task.done) return task.doneDate ? `Done ${task.doneDate}` : 'Done';
    if (!task.due) return 'No due date';
    const days = diffDays(today, task.due);
    if (days === 0) return 'Due today';
    if (days === 1) return 'Due tomorrow';
    if (days === -1) return '1 day overdue';
    if (days < 0) return `${-days} days overdue`;
    return `Due in ${days} days`;
  }

  function newId(prefix) {
    return (prefix || 'id') + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // Full seasonal schedule in words, e.g. for the task editor.
  function describeSeasons(r) {
    const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][r.weekday || 0];
    return r.seasons.map(x => `${x.label ? x.label + ' (' : ''}${x.months.map(m => MONTHS[m - 1]).join(', ')}${x.label ? ')' : ''}: ${describeEvery(x.every, x.unit)}, by ${day}`).join('. ') + '.';
  }

  // Default due date for a new task by priority: P1 one week, P2 two weeks, P3 one month, P4 none.
  function defaultDueForPriority(priority, today) {
    switch (Number(priority)) {
      case 1: return addDays(today, 7);
      case 2: return addDays(today, 14);
      case 3: return addMonths(today, 1);
      default: return null;
    }
  }

  // Skipping a repeat moves it to the occurrence after its current due date.
  function nextDueAfterSkip(task) {
    return nextDueAfterCompletion(task, task.due);
  }

  const api = {
    defaultDueForPriority, nextDueAfterSkip,
    DUE_SOON_DAYS, todayStr, addDays, addMonths, addInterval, diffDays, daysInMonth,
    endOfMonth, snapsToMonthEnd, nextSeasonal, seasonFor, describeSeasons, dayOfWeek,
    nextOccurrenceAfter, nextDueAfterCompletion, occurrencesBetween, statusOf,
    describeRepeat, describeDue, newId, parse, fmt,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(typeof window !== 'undefined' ? window : this);
