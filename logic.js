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
    if (r.from === 'completion' || !task.due) {
      return addInterval(doneDate, r.every, r.unit);
    }
    const anchor = anchorOf(task);
    const ref = task.due > doneDate ? task.due : doneDate;
    return nextOccurrenceAfter(anchor, r.every, r.unit, ref);
  }

  // All due dates of a task between start and end (inclusive), for the calendar.
  function occurrencesBetween(task, start, end) {
    if (!task.due || task.done) return [];
    if (!task.repeat) return task.due >= start && task.due <= end ? [task.due] : [];
    const r = task.repeat;
    const out = [];
    const anchor = task.repeat.from === 'schedule' ? anchorOf(task) : task.due;
    let k = 0;
    let occ = anchor;
    // Skip forward to the current due date.
    while (occ < task.due && k < 100000) { k += 1; occ = addInterval(anchor, r.every, r.unit, k); }
    while (occ <= end && k < 100000) {
      if (occ >= start) out.push(occ);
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

  function describeRepeat(r) {
    if (!r) return 'One time';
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

  const api = {
    DUE_SOON_DAYS, todayStr, addDays, addMonths, addInterval, diffDays, daysInMonth,
    nextOccurrenceAfter, nextDueAfterCompletion, occurrencesBetween, statusOf,
    describeRepeat, describeDue, newId, parse, fmt,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(typeof window !== 'undefined' ? window : this);
