// Prints the timezone-sensitive parses as JSON. timezone.test.js runs this once per TZ.
const { parseWhen } = require("../static/parser.js");

// Instants given in UTC, so each run starts from the same moment but a different local clock
const at = iso => new Date(iso);

console.log(JSON.stringify({
  // 2026-12-02 23:30 UTC: still Dec 2 in New York, already Dec 3 in Tokyo
  tomorrow: parseWhen("tomorrow", at("2026-12-02T23:30:00Z")).date,
  today: parseWhen("today", at("2026-12-02T23:30:00Z")).date,
  // US clocks spring forward at 2026-03-08 02:00 local (07:00 UTC); 06:30 UTC is 01:30 in New York
  inTwoHours: parseWhen("in 2 hours", at("2026-03-08T06:30:00Z")).due,
  // Calendar days across the same change stay on midnight-to-midnight days
  inOneDay: parseWhen("in 1 day", at("2026-03-08T06:30:00Z")).date,
  tomorrowAcrossDst: parseWhen("tomorrow 9am", at("2026-03-08T06:30:00Z")).due,
}));
