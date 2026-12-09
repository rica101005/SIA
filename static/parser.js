// tekAnote's note reader: pure functions that guess a category and a due date/time.
//
// Everything here is explicit rules, no network and no ML. The same file runs in the
// browser (as window.TekParser) and in Node (require), so the rules are unit-tested.
// Every function takes `now` so results don't depend on when the tests run.
// All dates are local time: "YYYY-MM-DD" and "HH:MM", like the rest of the app.

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TekParser = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const CATEGORIES = ["Idea", "To remember", "Schedule", "Quiz", "Task", "Exam", "Activity"];

  // ---------- small helpers ----------

  const pad = n => String(n).padStart(2, "0");
  const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  // Calendar arithmetic (not 24h steps), so DST changes never shift the day
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const daysIn = (year, month) => new Date(year, month + 1, 0).getDate();
  // Longest spellings first, so "thursday" is tried before "thu"
  const alternation = obj => Object.keys(obj).sort((a, b) => b.length - a.length).join("|");

  function normalize(text) {
    return String(text || "").toLowerCase().replace(/[\u2018\u2019]/g, "'");
  }

  // ---------- vocabulary ----------

  const DAY_WORDS = {
    sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tues: 2, tue: 2,
    wednesday: 3, wednes: 3, weds: 3, wed: 3, thursday: 4, thurs: 4, thur: 4, thrs: 4, thr: 4, thu: 4,
    friday: 5, fri: 5, saturday: 6, sat: 6,
    // Tagalog
    lunes: 1, martes: 2, miyerkules: 3, miyerkoles: 3, miercoles: 3, huwebes: 4,
    biyernes: 5, sabado: 6, linggo: 0,
  };
  // Also ordinary English words ("we sat down", "the sun"), so they only count as days
  // with a word in front that says so ("on sat", "next sun") or a time right after
  // ("sat 3pm"). "wed" is everyday shorthand in notes, so it always counts.
  const AMBIGUOUS_DAYS = new Set(["sun", "sat"]);
  const TIME_RIGHT_AFTER = /^\s*(?:at\s+|@\s*)?\d{1,2}(?::\d{2}|\s*[ap]\.?m\b)/;
  const DAY_QUALIFIERS = "susunod na|susunod|next|this|on|by|until|till|due|every|before|coming|sa|tuwing|hanggang|bago|ngayong";
  // "linggo" is Sunday, but also "week" ("isang linggo", "ngayong linggo", "linggo-linggo"):
  // those are not days, so they are skipped.
  const WEEK_BEFORE = /(?:isang|ilang|ngayong|nakaraang|buong|dalawang|tatlong|susunod na)\s+$/;

  const MONTH_WORDS = {
    january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3, may: 4,
    june: 5, jun: 5, july: 6, jul: 6, august: 7, aug: 7, september: 8, sept: 8, sep: 8,
    october: 9, oct: 9, november: 10, nov: 10, december: 11, dec: 11,
  };
  const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const NUMBER_WORDS = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  };

  const DAY_RE = alternation(DAY_WORDS);
  const MONTH_RE = alternation(MONTH_WORDS);
  const NUM_RE = `\\d{1,3}|${alternation(NUMBER_WORDS)}`;
  const ORDINAL = "(?:st|nd|rd|th)?";
  const NOT_TIME_AFTER = "(?![\\d:]|\\s*[ap]\\.?m\\b)";   // "may 5pm" is a time, not May 5

  // ---------- typos ----------

  // Day names get a looser check than the other date words, because people misspell them
  // all the time ("mondey", "tusday", "wensday", "satordey", "fridya"): one wrong, missing or
  // extra letter is accepted from 5 letters up, and two for the long names ("satordey").
  // Real words one letter away from a day name are listed so they stay words.
  // Tagalog: only the long names are checked. "lunes" and "martes" sit one letter from the
  // English words "lines", "mates" and "mares", and "linggo" from "lingo", so they must be exact.
  const DAY_TARGETS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
    "miyerkules", "huwebes", "biyernes", "sabado"];
  const NOT_TYPOS = new Set(["sundae", "sundry"]);

  // Long date words are often misspelled ("tommorow", "wensday", "thrusday"). A word that is
  // close enough to one of these (see fixTypos) is read as it, and the fix is reported so the
  // UI can say so. Only words of 6+ letters, starting with the same letter: short words like
  // "money" (vs "monday") or "fridge" (vs "friday") are too close to real words to risk.
  const TYPO_TARGETS = ["tomorrow", "tonight", "monday", "tuesday", "wednesday", "thursday", "friday",
    "saturday", "sunday", "miyerkules", "huwebes", "biyernes", "sabado", "january", "february", "august", "september", "october", "november", "december"];

  // Edit distance counting a swap of two neighbouring letters as one edit
  function distance(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
          d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
        }
      }
    }
    return d[a.length][b.length];
  }

  function fixTypos(t) {
    const fixes = [];
    const text = t.replace(/[a-z]{5,}/g, word => {
      if (TYPO_TARGETS.includes(word) || DAY_WORDS[word] !== undefined || MONTH_WORDS[word] !== undefined) return word;
      if (NOT_TYPOS.has(word)) return word;
      for (const target of TYPO_TARGETS) {
        if (word[0] !== target[0] || Math.abs(word.length - target.length) > 2) continue;
        const d = distance(word, target);
        let close;
        if (DAY_TARGETS.includes(target)) {
          // "mondey", "tusday", "sundya"; two edits for the long names ("wensday", "satordey")
          close = d <= (target.length >= 8 ? 2 : 1);
        } else if (word.length < 6) {
          close = false;   // the other date words need 6+ letters ("money", "tonic" stay words)
        } else {
          // Long words may be off by two edits. Shorter ones only by two swapped letters.
          close = target.length >= 8
            ? d <= 2
            : d === 1 && [...word].sort().join() === [...target].sort().join();
        }
        if (close) {
          fixes.push({ from: word, to: target });
          return target;
        }
      }
      return word;
    });
    return { text, fixes };
  }

  // ---------- time ----------

  /** The first time of day in the text, or {invalid} for something like "13pm". */
  function findTime(t) {
    const evening = /\b(tonight|tonite|evening|afternoon)\b/.test(t);
    let m;

    // 3pm, 3 pm, 3:30pm, 3.30 p.m.
    m = /(?<![\w:\/.])(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m\b\.?/.exec(t);
    if (m) {
      const h = Number(m[1]), min = Number(m[2] || 0);
      if (h < 1 || h > 12 || min > 59) return { invalid: `"${m[0].trim()}" isn't a valid time` };
      return { time: `${pad((h % 12) + (m[3] === "p" ? 12 : 0))}:${pad(min)}`, text: m[0].trim(), assumed: false };
    }

    m = /\b(noon|midday|midnight)\b/.exec(t);
    if (m) {
      // "due midnight" means the end of that day, not its first minute
      return m[1] === "midnight"
        ? { time: "23:59", text: m[0], assumed: true }
        : { time: "12:00", text: m[0], assumed: false };
    }

    // 24-hour clock: 14:30, 09:15. "3:30" without am/pm is read as afternoon.
    m = /(?<![\w:\/.])(\d{1,2}):(\d{2})(?![\d:\/])/.exec(t);
    if (m) {
      let h = Number(m[1]);
      const min = Number(m[2]);
      if (h > 23 || min > 59) return { invalid: `"${m[0]}" isn't a valid time` };
      let assumed = false;
      const leadingZero = m[1].length === 2 && m[1][0] === "0";
      if (!leadingZero && h >= 1 && h < 12 && (evening || h <= 6)) { h += 12; assumed = true; }
      return { time: `${pad(h)}:${pad(min)}`, text: m[0], assumed };
    }

    // "at 5", "@ 9": an hour on its own, so am/pm is a guess
    m = /(?:\bat|@)\s*(\d{1,2})(?![\d:\/.%]|\s*(?:st|nd|rd|th)\b)/.exec(t);
    if (m) {
      let h = Number(m[1]);
      if (h > 23) return null;  // "at 30 degrees": not a time at all
      if (h >= 1 && h <= 11 && (evening || h <= 7)) h += 12;
      return { time: `${pad(h)}:00`, text: m[0].trim(), assumed: true };
    }
    return null;
  }

  // ---------- relative ("in 2 hours") ----------

  function findRelative(t, now) {
    let m = /\bin\s+half\s+an?\s+hour\b/.exec(t);
    if (m) return relativeResult(new Date(now.getTime() + 30 * 60000), m[0], true);

    m = new RegExp(`\\bin\\s+(${NUM_RE})\\s+(minute|min|hour|hr|day|week|month)s?\\b`).exec(t);
    if (!m) return null;
    const n = /\d/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1]];
    const unit = m[2];
    if (unit === "minute" || unit === "min" || unit === "hour" || unit === "hr") {
      // Real elapsed time, so "in 2 hours" across a DST change is still 2 hours away
      const ms = n * (unit.startsWith("h") ? 3600000 : 60000);
      return relativeResult(new Date(now.getTime() + ms), m[0], true);
    }
    const today = startOfDay(now);
    if (unit === "day") return relativeResult(addDays(today, n), m[0], false);
    if (unit === "week") return relativeResult(addDays(today, 7 * n), m[0], false);
    // Months: same day number, clamped to the end of shorter months (Jan 31 + 1 → Feb 28)
    const target = new Date(today.getFullYear(), today.getMonth() + n, 1);
    target.setDate(Math.min(today.getDate(), daysIn(target.getFullYear(), target.getMonth())));
    return relativeResult(target, m[0], false);
  }

  function relativeResult(d, text, withTime) {
    return { date: isoDate(d), time: withTime ? hhmm(d) : null, text };
  }

  // ---------- date ----------

  function makeDate(year, month, day, label) {
    if (month < 0 || month > 11 || day < 1 || day > daysIn(year, month)) {
      return { invalid: `${label} isn't a real date` };
    }
    return { date: new Date(year, month, day) };
  }

  // A date without a year: this year's, or next year's if it has already gone by
  function upcoming(today, month, day, label) {
    const made = makeDate(today.getFullYear(), month, day, label);
    if (made.invalid && month === 1 && day === 29) {
      // Feb 29 is only real in leap years; try the next one that has it
      for (let y = today.getFullYear() + 1; y <= today.getFullYear() + 4; y++) {
        if (daysIn(y, 1) === 29) return makeDate(y, 1, 29, label);
      }
    }
    if (made.date && made.date < today) {
      return makeDate(today.getFullYear() + 1, month, day, label);
    }
    return made;
  }

  function fullYear(y) {
    if (y === undefined) return undefined;
    const n = Number(y);
    return y.length === 2 ? 2000 + n : n;
  }

  function dated(made, text, assumed = false) {
    return made.invalid ? { invalid: made.invalid, text } : { date: made.date, text, assumed };
  }

  /** The first date in the text. `time` is the time already found, used for "has it passed". */
  function findDate(t, now, time) {
    const today = startOfDay(now);
    const passed = Boolean(time) && time <= hhmm(now);
    let m;

    // 2026-12-05
    m = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(t);
    if (m) return dated(makeDate(Number(m[1]), Number(m[2]) - 1, Number(m[3]), m[0]), m[0]);

    // 12/5, 12/5/26, 12/5/2026 — month first; 21/9 is read day-first since 21 can't be a month
    m = /(?<![\w\/.:-])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\w\/])/.exec(t);
    if (m) {
      let month = Number(m[1]), day = Number(m[2]);
      if (month > 12 && day <= 12) [month, day] = [day, month];
      const year = fullYear(m[3]);
      const made = year ? makeDate(year, month - 1, day, m[0]) : upcoming(today, month - 1, day, m[0]);
      return dated(made, m[0]);
    }

    // "sep 21", "september 21st, 2027" — a month name only counts next to a day number,
    // so the words "may" and "march" stay words
    m = new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})${ORDINAL}(?:,?\\s+(\\d{4}))?\\b${NOT_TIME_AFTER}`).exec(t);
    if (m) return monthDay(today, MONTH_WORDS[m[1]], Number(m[2]), fullYear(m[3]), m[0]);

    // "21 sep", "21st of september 2027"
    m = new RegExp(`(?<![\\d:])\\b(\\d{1,2})${ORDINAL}\\s+(?:of\\s+)?(${MONTH_RE})\\b\\.?(?:,?\\s+(\\d{4})\\b)?`).exec(t);
    if (m) return monthDay(today, MONTH_WORDS[m[2]], Number(m[1]), fullYear(m[3]), m[0]);

    m = /\bday after (?:tomorrow|tmrw)\b/.exec(t);
    if (m) return { date: addDays(today, 2), text: m[0] };

    m = /\b(today|tonight|tonite|this (?:morning|afternoon|evening))\b/.exec(t);
    if (m) return { date: today, text: m[0] };

    m = /\b(tomorrow|tomorow|tmrw|tmr|tmw)\b/.exec(t);
    if (m) return { date: addDays(today, 1), text: m[0] };

    // Weeks start on Monday, matching the schedule page
    const mondayOffset = (8 - today.getDay()) % 7 || 7;    // days until next Monday

    // "all week", "whole week": the note belongs to every day of this week, Monday to Sunday.
    // The date is the week's Monday and allWeek tells the capture page to save all seven days.
    m = /\b(?:all|whole|entire|the whole)\s+week(?:\s+long)?\b/.exec(t);
    if (m) return { date: addDays(today, -((today.getDay() + 6) % 7)), text: m[0], allWeek: true };

    m = /\b(?:next week|susunod na linggo)\b/.exec(t);
    if (m) return { date: addDays(today, mondayOffset), text: m[0], assumed: true };

    m = /\b(next|this)?\s*weekend\b/.exec(t);
    if (m) {
      let diff = (6 - today.getDay() + 7) % 7;                 // upcoming Saturday
      if (today.getDay() === 0) diff = m[1] === "next" ? 6 : 0; // Sunday is still "this weekend"
      else if (m[1] === "next") diff += 7;
      return { date: addDays(today, diff), text: m[0].trim(), assumed: true };
    }

    m = /\bnext month\b/.exec(t);
    if (m) return { date: new Date(today.getFullYear(), today.getMonth() + 1, 1), text: m[0], assumed: true };

    m = /\bend of (?:the )?month\b/.exec(t);
    if (m) return { date: new Date(today.getFullYear(), today.getMonth() + 1, 0), text: m[0] };

    m = /\bend of (?:the )?week\b/.exec(t);
    if (m) return { date: addDays(today, (5 - today.getDay() + 7) % 7), text: m[0], assumed: true };

    // Weekdays. \b on both sides, so "friendly", "monkey" or "wedding" never match.
    const dayRe = new RegExp(`\\b(?:(${DAY_QUALIFIERS})\\s+)?(${DAY_RE})\\b\\.?`, "g");
    while ((m = dayRe.exec(t))) {
      const qualifier = m[1], word = m[2];
      if (word === "linggo") {
        const before = t.slice(0, m.index + m[0].indexOf(word));
        const after = t.slice(dayRe.lastIndex);
        if (WEEK_BEFORE.test(before) || /-$/.test(before) || /^-/.test(after)) continue;
      }
      if (AMBIGUOUS_DAYS.has(word) && !qualifier && !TIME_RIGHT_AFTER.test(t.slice(dayRe.lastIndex))) continue;
      let diff = (DAY_WORDS[word] - today.getDay() + 7) % 7;
      if (diff === 0 && passed) diff = 7;
      // "next fri" on a Tuesday is the Friday of next week, not this one
      const daysLeftInWeek = (7 - today.getDay()) % 7;
      if ((qualifier === "next" || (qualifier && qualifier.startsWith("susunod"))) && diff <= daysLeftInWeek) diff += 7;
      return { date: addDays(today, diff), text: m[0].trim() };
    }
    return null;
  }

  function monthDay(today, month, day, year, text) {
    const label = `${MONTH_NAMES[month]} ${day}`;
    return dated(year ? makeDate(year, month, day, label) : upcoming(today, month, day, label), text);
  }

  /**
   * Read a due date and time out of a note.
   * Returns { date, time, due, dateText, timeText, dateAssumed, timeAssumed, invalid }:
   * fixes lists misspellings that were read as date words ([{from, to}]).
   * date "YYYY-MM-DD" | null, time "HH:MM" | null, due is what the API stores,
   * *Text is the part of the note each came from, invalid explains a date that can't exist.
   */
  function parseWhen(text, now = new Date()) {
    const { text: t, fixes } = fixTypos(normalize(text));
    const out = {
      date: null, time: null, due: null, dateText: null, timeText: null,
      dateAssumed: false, timeAssumed: false, invalid: null, fixes: [], allWeek: false,
    };

    const rel = findRelative(t, now);
    if (rel) {
      out.date = rel.date;
      out.dateText = rel.text;
      if (rel.time) { out.time = rel.time; out.timeText = rel.text; }
    }

    if (!out.time) {
      const time = findTime(t);
      if (time && time.invalid) out.invalid = time.invalid;
      else if (time) { out.time = time.time; out.timeText = time.text; out.timeAssumed = time.assumed; }
    }

    if (!out.date) {
      const found = findDate(t, now, out.time);
      if (found && found.invalid) out.invalid = out.invalid || found.invalid;
      else if (found) {
        out.date = isoDate(found.date);
        out.dateText = found.text;
        out.dateAssumed = Boolean(found.assumed);
        out.allWeek = Boolean(found.allWeek);
      }
    }

    // A time with no day: today, or tomorrow if that time has already gone by
    if (!out.date && out.time && !out.invalid) {
      const today = startOfDay(now);
      out.date = isoDate(out.time <= hhmm(now) ? addDays(today, 1) : today);
      out.dateAssumed = true;
    }

    if (out.date) out.due = out.time ? `${out.date}T${out.time}` : out.date;
    // Only report the spelling fixes that actually produced the date
    out.fixes = fixes.filter(f => out.dateText && out.dateText.includes(f.to));
    return out;
  }

  // ---------- category ----------

  // strong: one of these alone settles it. weak: a hint, never enough for High confidence.
  // Whole words/phrases only, so "ideal" isn't "idea" and "testing" isn't "test".
  const RULES = {
    Quiz: {
      strong: ["quiz", "quizzes", "long test", "test", "tests", "recitation"],
      weak: ["review", "reviewer", "study", "reviewing", "studying"],
    },
    // Exams are their own category, separate from quizzes.
    Exam: {
      strong: ["exam", "exams", "examination", "midterm", "midterms", "finals", "final exam",
               "final exams", "oral exam", "prelim", "prelims", "periodical", "board exam",
               "entrance exam"],
      weak: ["review", "reviewer", "study", "reviewing", "studying"],
    },
    // Class activities, kept apart from quizzes, exams and tasks.
    Activity: {
      strong: ["activity", "activities", "lab activity", "group activity", "class activity",
               "seatwork", "performance task", "laboratory activity"],
      weak: ["participate", "participation", "workshop"],
    },
    Task: {
      strong: ["todo", "to-do", "to do", "submit", "finish", "deadline", "homework", "assignment",
               "buy", "pay", "call", "email", "send", "fix", "clean", "return", "renew", "pick up",
               "turn in", "due"],
      weak: ["do", "make", "need to", "have to", "must", "get", "pass", "write", "prepare", "print"],
    },
    Idea: {
      strong: ["idea", "ideas", "what if", "brainstorm", "concept", "how about"],
      weak: ["maybe", "could", "might", "perhaps", "wonder", "imagine"],
    },
    "To remember": {
      strong: ["remember", "don't forget", "dont forget", "note to self", "password", "fyi",
               "keep in mind", "reminder"],
      weak: ["note", "recall"],
    },
    Schedule: {
      strong: ["meeting", "meet", "appointment", "appt", "class", "lecture", "event", "party",
               "interview", "dentist", "doctor", "flight", "reservation", "schedule", "seminar",
               "practice", "rehearsal"],
      weak: [],
    },
  };
  const STRONG = 3, WEAK = 1;

  const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const COMPILED = Object.entries(RULES).map(([category, rule]) => ({
    category,
    strong: rule.strong.map(w => [w, new RegExp(`(?<![\\w'])${escapeRe(w).replace(/ /g, "\\s+")}(?![\\w'])`)]),
    weak: rule.weak.map(w => [w, new RegExp(`(?<![\\w'])${escapeRe(w).replace(/ /g, "\\s+")}(?![\\w'])`)]),
  }));

  /**
   * Score each category and say how sure the rules are.
   * Returns { category, confidence, candidates, reasons }:
   *  - High: a strong keyword, clearly ahead of any other category.
   *  - Low: some signal, but weak or only narrowly ahead; shown to the user as a guess.
   *  - Unclassified: no signal, or a tie. category is null; the user has to choose.
   */
  function suggestCategory(text, hasDate = false) {
    const t = normalize(text);
    const scores = [];
    for (const rule of COMPILED) {
      let score = 0, strong = false;
      const reasons = [];
      for (const [word, re] of rule.strong) if (re.test(t)) { score += STRONG; strong = true; reasons.push(word); }
      for (const [word, re] of rule.weak) if (re.test(t)) { score += WEAK; reasons.push(word); }
      if (rule.category === "Schedule" && hasDate) { score += WEAK; reasons.push("has a date"); }
      scores.push({ category: rule.category, score, strong, reasons });
    }
    scores.sort((a, b) => b.score - a.score);
    const [top, second] = scores;

    if (top.score === 0) {
      return { category: null, confidence: "Unclassified", candidates: [], reasons: [] };
    }
    if (top.score === second.score) {
      const tied = scores.filter(s => s.score === top.score);
      return {
        category: null,
        confidence: "Unclassified",
        candidates: tied.map(s => s.category),
        reasons: tied.flatMap(s => s.reasons),
      };
    }
    const confidence = top.strong && top.score - second.score >= 2 ? "High" : "Low";
    return { category: top.category, confidence, candidates: [top.category], reasons: top.reasons };
  }

  /** Both suggestions for one note, as the capture page shows them. */
  function analyze(text, now = new Date()) {
    const when = parseWhen(text, now);
    return { ...suggestCategory(text, Boolean(when.date)), when };
  }

  return { CATEGORIES, parseWhen, suggestCategory, analyze, findTime, isoDate };
});