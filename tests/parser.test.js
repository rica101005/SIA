// Parser rules. Run with: node --test tests/
// Dates are built with local-time constructors, so these pass in any timezone;
// tests/timezone.test.js re-runs the timezone-sensitive cases under several TZ values.
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseWhen, suggestCategory, analyze } = require("../static/parser.js");

// Wednesday 2026-12-02, 10:00 local
const NOW = new Date(2026, 11, 2, 10, 0);
const when = text => parseWhen(text, NOW);

test("today, tonight, tomorrow", () => {
  assert.equal(when("call mom today").date, "2026-12-02");
  assert.equal(when("party tonight").date, "2026-12-02");
  assert.equal(when("tonight at 9").due, "2026-12-02T21:00");
  assert.equal(when("dentist tomorrow").date, "2026-12-03");
  assert.equal(when("dentist tmrw 3pm").due, "2026-12-03T15:00");
  assert.equal(when("day after tomorrow").date, "2026-12-04");
});

test("weekdays and next/this", () => {
  assert.equal(when("quiz fri").date, "2026-12-04");
  assert.equal(when("quiz friday 1pm").due, "2026-12-04T13:00");
  assert.equal(when("next fri").date, "2026-12-11");   // Friday of next week
  assert.equal(when("mon").date, "2026-12-07");
  assert.equal(when("next mon").date, "2026-12-07");  // already in next week
  assert.equal(when("thurs").date, "2026-12-03");
  // Today's weekday: today, unless the stated time has passed
  assert.equal(when("wednesday 3pm").date, "2026-12-02");
  assert.equal(when("wednesday 9am").date, "2026-12-09");
});

test("ambiguous weekday words need a qualifier", () => {
  assert.equal(when("we sat down and talked").date, null);
  assert.equal(when("the sun is out").date, null);
  assert.equal(when("on sat").date, "2026-12-05");
  assert.equal(when("next sun").date, "2026-12-13");
  assert.equal(when("by wed").date, "2026-12-02");
});

test("words that contain day or month names do not match", () => {
  for (const text of ["be friendly", "monkey business", "wedding plans", "satisfy the client",
                      "sunny side", "thunder", "decide later", "a marching band", "maybe", "junk",
                      "augment the dataset", "octopus", "novel idea", "the mayor"]) {
    assert.equal(when(text).date, null, text);
    assert.equal(when(text).invalid, null, text);
  }
  // Month names only count next to a day number
  assert.equal(when("may I borrow it").date, null);
  assert.equal(when("march on").date, null);
});

test("next week, weekend, month", () => {
  assert.equal(when("finish report next week").date, "2026-12-07");
  assert.equal(when("next week").dateAssumed, true);
  assert.equal(when("hike this weekend").date, "2026-12-05");
  assert.equal(when("hike next weekend").date, "2026-12-12");
  assert.equal(when("rent next month").date, "2027-01-01");
  assert.equal(when("end of month").date, "2026-12-31");
});

test("month names", () => {
  assert.equal(when("exam dec 15").date, "2026-12-15");
  assert.equal(when("exam December 15th").date, "2026-12-15");
  assert.equal(when("15 dec").date, "2026-12-15");
  assert.equal(when("the 3rd of january").date, "2027-01-03");   // already passed this year
  assert.equal(when("sep 21, 2027").date, "2027-09-21");
  assert.equal(when("may 5pm").date, "2026-12-02");               // a time, not May 5
  assert.equal(when("may 5pm").time, "17:00");
  assert.equal(when("may 5").date, "2027-05-05");
});

test("numeric dates", () => {
  assert.equal(when("due 12/24").date, "2026-12-24");
  assert.equal(when("due 1/5").date, "2027-01-05");
  assert.equal(when("due 12/24/2027").date, "2027-12-24");
  assert.equal(when("due 12/24/27").date, "2027-12-24");
  assert.equal(when("due 24/12").date, "2026-12-24");             // day-first when it must be
  assert.equal(when("due 2026-12-20").date, "2026-12-20");
});

test("invalid dates are reported, not guessed", () => {
  for (const text of ["due feb 30", "due 2/31", "2026-02-30", "13/45", "apr 31"]) {
    const r = when(text);
    assert.equal(r.date, null, text);
    assert.equal(r.due, null, text);
    assert.match(r.invalid, /isn't a real date/, text);
  }
  assert.match(when("call at 13pm").invalid, /isn't a valid time/);
  assert.match(when("meet 25:00").invalid, /isn't a valid time/);
  assert.equal(when("meet 25:00").due, null);
  // Feb 29 goes to the next leap year rather than failing
  assert.equal(when("feb 29").date, "2028-02-29");
});

test("times: am/pm, 24-hour, noon, at N", () => {
  assert.equal(when("3pm").time, "15:00");
  assert.equal(when("3:30 p.m.").time, "15:30");
  assert.equal(when("7 AM").time, "07:00");
  assert.equal(when("12am").time, "00:00");
  assert.equal(when("12pm").time, "12:00");
  assert.equal(when("14:45").time, "14:45");
  assert.equal(when("09:15").time, "09:15");
  assert.equal(when("8:30").time, "08:30");
  assert.equal(when("3:30").time, "15:30");          // afternoon assumed
  assert.equal(when("3:30").timeAssumed, true);
  assert.equal(when("lunch noon").time, "12:00");
  assert.equal(when("at 5").time, "17:00");
  assert.equal(when("at 9").time, "09:00");
  assert.equal(when("at 18").time, "18:00");
  assert.equal(when("@ 4").time, "16:00");
  // Numbers that aren't times
  assert.equal(when("chapter 3").time, null);
  assert.equal(when("that 5 is wrong").time, null);
  assert.equal(when("at 30 degrees").time, null);
  assert.equal(when("score 3.5").time, null);
});

test("a time alone lands today, or tomorrow once it has passed", () => {
  assert.equal(when("call 3pm").due, "2026-12-02T15:00");
  assert.equal(when("call 8am").due, "2026-12-03T08:00");
  assert.equal(when("call 3pm").dateAssumed, true);
});

test("in N minutes/hours/days/weeks/months", () => {
  assert.equal(when("in 2 hours").due, "2026-12-02T12:00");
  assert.equal(when("in 90 minutes").due, "2026-12-02T11:30");
  assert.equal(when("in an hour").due, "2026-12-02T11:00");
  assert.equal(when("in half an hour").due, "2026-12-02T10:30");
  assert.equal(when("in 3 days").date, "2026-12-05");
  assert.equal(when("in two weeks").date, "2026-12-16");
  assert.equal(when("in 1 month").date, "2027-01-02");
  assert.equal(when("in 20 hours").due, "2026-12-03T06:00");   // rolls into tomorrow
  assert.equal(parseWhen("in 1 month", new Date(2027, 0, 31)).date, "2027-02-28");
});

test("no date at all", () => {
  const r = when("buy milk");
  assert.deepEqual([r.date, r.time, r.due, r.invalid], [null, null, null, null]);
  assert.equal(when("").due, null);
  assert.equal(when(null).due, null);
});

test("matched text is reported so the UI can explain itself", () => {
  const r = when("quiz SIA Mon 1pm");
  assert.equal(r.dateText, "mon");
  assert.equal(r.timeText, "1pm");
});

// ---------- categories ----------

test("clear categories are High", () => {
  const cases = {
    "quiz SIA Mon 1pm": "Quiz",
    "midterm exam on bio": "Quiz",
    "buy milk": "Task",
    "submit essay": "Task",
    "idea: app for plants": "Idea",
    "what if we used sqlite": "Idea",
    "remember the wifi password": "To remember",
    "meeting with Ana fri 3pm": "Schedule",
    "dentist appointment tomorrow": "Schedule",
  };
  for (const [text, category] of Object.entries(cases)) {
    const r = analyze(text, NOW);
    assert.equal(r.category, category, text);
    assert.equal(r.confidence, "High", text);
  }
});

test("weak signals give a Low guess", () => {
  let r = suggestCategory("maybe paint the room blue");
  assert.equal(r.category, "Idea");
  assert.equal(r.confidence, "Low");
  r = analyze("pizza with Leo fri", NOW);           // only the date suggests anything
  assert.equal(r.category, "Schedule");
  assert.equal(r.confidence, "Low");
});

test("ambiguous or empty notes are Unclassified, never silently assigned", () => {
  let r = suggestCategory("hello there");
  assert.equal(r.category, null);
  assert.equal(r.confidence, "Unclassified");

  r = suggestCategory("remember to submit the essay");   // To remember vs Task, a tie
  assert.equal(r.category, null);
  assert.equal(r.confidence, "Unclassified");
  assert.deepEqual(r.candidates.sort(), ["Task", "To remember"]);

  r = suggestCategory("idea for the quiz");
  assert.equal(r.category, null);
  assert.equal(r.confidence, "Unclassified");
});

test("category words inside other words don't count", () => {
  for (const text of ["ideal weather", "testing my luck", "classic movie", "a doable plan",
                      "remembering is hard", "meetings are long", "contest results"]) {
    const r = suggestCategory(text);
    assert.equal(r.confidence, "Unclassified", text);
  }
  assert.equal(suggestCategory("don't forget keys").category, "To remember");  // not Task's "do"
});

test("reasons name the matched rule", () => {
  assert.deepEqual(suggestCategory("quiz tomorrow", true).reasons, ["quiz"]);
});

test("common misspellings of date words are read, and reported", () => {
  const r = when("exam SAM tommorow tommorow");
  assert.equal(r.date, "2026-12-03");
  assert.deepEqual(r.fixes, [{ from: "tommorow", to: "tomorrow" }, { from: "tommorow", to: "tomorrow" }]);
  assert.equal(when("tomorow").date, "2026-12-03");
  assert.equal(when("tomrrow 3pm").due, "2026-12-03T15:00");
  assert.equal(when("tonihgt").date, "2026-12-02");
  assert.equal(when("wensday").date, "2026-12-02");
  assert.equal(when("thrusday").date, "2026-12-03");
  assert.equal(when("fridya").date, "2026-12-04");
  assert.equal(when("septmber 21").date, "2027-09-21");
  assert.deepEqual(when("quiz friday").fixes, []);      // correct spelling: nothing to report
});

test("real words close to date words are not 'fixed'", () => {
  for (const text of ["money", "fridge", "sundae", "sundry", "sorrow", "tomato soup", "together",
                      "mondo", "toning", "octopus", "fridays", "mondays", "augustine"]) {
    assert.equal(when(text).date, null, text);
  }
});
