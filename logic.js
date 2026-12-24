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
    return !!r && !hasRanges(r) && (r.unit === 'months' || r.unit === 'years');
  }

  // ---------- Repeats that change by date range ----------
  // {from, ranges: [{label, start: '05-01', end: '09-30', every: 1, unit: 'weeks'}, ...]}
  // start and end are "MM-DD", repeat every year, include both days, and may cross New Year.
  // Days outside every range are a pause: nothing is due until the next range starts.

  function hasRanges(r) { return !!r && !!(r.ranges || r.seasons); }

  // The date ranges of a repeat. Also reads the older {seasons: [{months: [...]}]} format.
  function rangesOf(r) {
    if (r.ranges) return r.ranges;
    const out = [];
    for (const s of r.seasons) {
      const range = (first, last) => out.push({ label: s.label || '', start: monthDay(first, 1), end: monthDay(last, daysInMonth(2027, last)), every: s.every, unit: s.unit });
      if (s.months.length === 12) { range(1, 12); continue; }
      const has = m => s.months.includes(m);
      const after = m => (m % 12) + 1;
      for (const m of s.months) {
        if (has(((m + 10) % 12) + 1)) continue; // the month before is in this season too
        let last = m;
        while (has(after(last))) last = after(last);
        range(m, last);
      }
    }
    return sortRanges(out);
  }

  function monthDay(m, d) { return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }

  function sortRanges(ranges) { return ranges.slice().sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)); }

  // Feb 29 counts as Feb 28, so a range ending Feb 28 has no gap in leap years.
  function monthDayOf(d) { const md = d.slice(5); return md === '02-29' ? '02-28' : md; }

  function inRange(x, d) {
    const md = monthDayOf(d);
    return x.start <= x.end ? md >= x.start && md <= x.end : md >= x.start || md <= x.end;
  }

  function rangeFor(r, d) { return rangesOf(r).find(x => inRange(x, d)) || null; }

  // First day after `d` that a range starts.
  function nextStartOf(x, d) {
    const y = parse(d).y;
    const thisYear = `${y}-${x.start}`;
    return thisYear > d ? thisYear : `${y + 1}-${x.start}`;
  }

  // One interval after `ref`. Monthly intervals land on month end when that is still in the same range.
  function stepInRange(r, x, ref) {
    const next = addInterval(ref, x.every, x.unit);
    if (x.unit !== 'months') return next;
    const home = rangeFor(r, next);
    return home && inRange(home, endOfMonth(next)) ? endOfMonth(next) : next;
  }

  // Next due date counted from `ref`. Uses the frequency of the range `ref` is in. When a new range
  // starts before then, its frequency takes over, but never before the new range has begun.
  function nextInRanges(r, ref) {
    const ranges = rangesOf(r);
    const options = [];
    const cur = rangeFor(r, ref);
    if (cur) {
      const next = stepInRange(r, cur, ref);
      if (rangeFor(r, next)) options.push(next);
    }
    const starts = ranges.map(x => ({ x, start: nextStartOf(x, ref) }));
    for (const { x, start } of starts) {
      const counted = stepInRange(r, x, ref);
      const next = counted > start ? counted : start;
      if (inRange(x, next)) options.push(next);
    }
    if (!options.length) options.push(...starts.map(s => s.start));
    return options.sort()[0];
  }

  // Problems and pauses in a set of ranges, for the task editor.
  // Returns {overlap: [rangeA, rangeB] or null, gaps: [{start, end}, ...]}.
  function checkRanges(ranges) {
    const days = [];
    for (let d = '2027-01-01'; d <= '2027-12-31'; d = addDays(d, 1)) days.push(d);
    let overlap = null;
    const covered = days.map(d => {
      const hits = ranges.filter(x => inRange(x, d));
      if (hits.length > 1 && !overlap) overlap = [hits[0], hits[1]];
      return hits.length > 0;
    });
    const gaps = [];
    days.forEach((d, i) => {
      if (covered[i]) return;
      if (i > 0 && !covered[i - 1]) gaps[gaps.length - 1].end = d.slice(5);
      else gaps.push({ start: d.slice(5), end: d.slice(5) });
    });
    // A pause that runs through New Year is one gap, not two.
    if (gaps.length > 1 && gaps[0].start === '01-01' && gaps[gaps.length - 1].end === '12-31') {
      gaps[0].start = gaps.pop().start;
    }
    return { overlap, gaps };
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
    if (hasRanges(r)) {
      if (r.from === 'completion' || !task.due) return nextInRanges(r, doneDate);
      let due = nextInRanges(r, task.due);
      while (due <= doneDate) due = nextInRanges(r, due);
      return due;
    }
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
    if (hasRanges(r)) {
      let occ = task.due;
      for (let i = 0; occ <= end && i < 2000; i++) {
        if (occ >= start) out.push(occ);
        occ = nextInRanges(r, occ);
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

  function cap(str) { return str.charAt(0).toUpperCase() + str.slice(1); }

  function describeRepeat(r, today) {
    if (!r) return 'One time';
    if (hasRanges(r)) {
      if (!today) return 'Changes by date';
      const cur = rangeFor(r, today);
      if (cur) return `${cap(describeEvery(cur.every, cur.unit))} (${cur.label || 'changes by date'})`;
      return `Paused until ${describeMonthDay(rangesOf(r).map(x => nextStartOf(x, today)).sort()[0].slice(5))}`;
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

  // "05-01" as "May 1".
  function describeMonthDay(md) {
    const [m, d] = md.split('-').map(Number);
    return `${MONTHS[m - 1]} ${d}`;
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

  // ---------- Undo ----------
  // Done, Skip and Delay only touch these fields of a task, so Undo only puts these back.
  const UNDO_FIELDS = ['due', 'start', 'done', 'doneDate'];

  function pickUndoFields(task) {
    const out = {};
    for (const k of UNDO_FIELDS) if (k in task) out[k] = task[k];
    return out;
  }

  // Runs change(task) on one task. Returns what undoChange needs to reverse it, or null if the task is gone.
  // `change` may return a history entry to add.
  function changeTask(data, id, change) {
    const task = data.tasks.find(x => x.id === id);
    if (!task) return null;
    const before = pickUndoFields(task);
    const entry = change(task) || null;
    if (entry) data.history.push(entry);
    return { taskId: id, before, after: pickUndoFields(task), historyId: entry ? entry.id : null };
  }

  // Reverses changeTask. Returns false, changing nothing, if the task was deleted or
  // its dates were changed again since (for example on another device).
  function undoChange(data, undo) {
    const task = data.tasks.find(x => x.id === undo.taskId);
    if (!task || UNDO_FIELDS.some(k => task[k] !== undo.after[k])) return false;
    for (const k of UNDO_FIELDS) {
      if (k in undo.before) task[k] = undo.before[k];
      else delete task[k];
    }
    if (undo.historyId) data.history = data.history.filter(h => h.id !== undo.historyId);
    return true;
  }

  // From the recommended list, and not yet marked as a keeper.
  function isSuggested(task) {
    return task.source === 'recommended' && !task.kept && !task.done;
  }

  const api = {
    defaultDueForPriority, nextDueAfterSkip, changeTask, undoChange, isSuggested,
    DUE_SOON_DAYS, todayStr, addDays, addMonths, addInterval, diffDays, daysInMonth,
    endOfMonth, snapsToMonthEnd, hasRanges, rangesOf, sortRanges, rangeFor, checkRanges, monthDay, describeMonthDay,
    nextOccurrenceAfter, nextDueAfterCompletion, occurrencesBetween, statusOf,
    describeRepeat, describeDue, newId, parse, fmt,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(typeof window !== 'undefined' ? window : this);
