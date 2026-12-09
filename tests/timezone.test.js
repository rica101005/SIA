// Runs tz_worker.js under different TZ settings: the parser reads local time, so the
// same instant must give each timezone its own local answer.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function runIn(tz) {
  const out = spawnSync(process.execPath, [path.join(__dirname, "tz_worker.js")], {
    env: { ...process.env, TZ: tz },
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test("New York (behind UTC, has DST)", () => {
  const r = runIn("America/New_York");
  assert.equal(r.today, "2026-12-02");
  assert.equal(r.tomorrow, "2026-12-03");
  // 01:30 EST + 2 real hours = 04:30 EDT, because 02:00–03:00 is skipped
  assert.equal(r.inTwoHours, "2026-03-08T04:30");
  assert.equal(r.inOneDay, "2026-03-09");
  assert.equal(r.tomorrowAcrossDst, "2026-03-09T09:00");
});

test("Tokyo (ahead of UTC, no DST)", () => {
  const r = runIn("Asia/Tokyo");
  assert.equal(r.today, "2026-12-03");
  assert.equal(r.tomorrow, "2026-12-04");
  assert.equal(r.inTwoHours, "2026-03-08T17:30");
});

test("UTC", () => {
  const r = runIn("UTC");
  assert.equal(r.today, "2026-12-02");
  assert.equal(r.inTwoHours, "2026-03-08T08:30");
});
