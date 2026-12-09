// Notes page: while you type in a note's Edit box, read it the same way the capture page does
// (parser.js, in the browser) and fill Category, Date and Time at once. Schedule shows what
// "Auto" would pick (asked of the app, nothing is saved). A field you change by hand is left
// alone for the rest of that edit.

(() => {
  const { analyze } = window.TekParser;
  const PAUSE_MS = 200;
  const quote = s => `“${s}”`;

  function dayName(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  }

  document.querySelectorAll("details.edit form").forEach(form => {
    const text = form.querySelector('textarea[name="text"]');
    const category = form.querySelector('select[name="category"]');
    const block = form.querySelector('select[name="block"]');
    const date = form.querySelector('input[name="date"]');
    const time = form.querySelector('input[name="time"]');
    const id = form.querySelector('input[name="id"]');
    const hint = form.querySelector(".edit-hint");
    if (!text || !category || !date || !time) return;
    const autoOption = block ? block.querySelector('option[value="auto"]') : null;

    const touched = { category: false, block: false, date: false, time: false };   // set by hand in this edit
    // What the words of the note gave before you started typing. A date or time still holding
    // that value may be cleared when the words go away; one you picked yourself never is.
    const first = analyze(text.value, new Date()).when;
    const auto = { date: first.date || "", time: first.time || "" };
    const autoLabel = autoOption ? autoOption.textContent : "Auto";
    const cancel = form.querySelector(".cancel-edit");
    let timer = null;
    let asked = 0;           // only the newest answer about the schedule is used
    let scheduleHint = "";

    function refresh() {
      clearTimeout(timer);
      const got = analyze(text.value, new Date());
      const w = got.when;

      if (!touched.date) {
        if (w.date) { date.value = w.date; auto.date = w.date; }
        else if (date.value === auto.date) { date.value = ""; auto.date = ""; }
      }
      if (!touched.time) {
        if (w.time) { time.value = w.time; auto.time = w.time; }
        else if (time.value === auto.time) { time.value = ""; auto.time = ""; }
      }
      // No clear category: keep the one the note has rather than blank it
      if (!touched.category && got.category) category.value = got.category;

      describe(got);
      lookUpSchedule();
    }

    function describe(got) {
      if (!hint) return;
      const w = got.when;
      const parts = [];
      if (w.invalid) {
        parts.push(`${w.invalid}, so no date was set`);
      } else if (!touched.date && w.date) {
        parts.push(w.fixes.length
          ? `Date ${dayName(w.date)} (read ${quote(w.fixes[0].from)} as ${quote(w.fixes[0].to)})`
          : `Date ${dayName(w.date)} (from ${quote(w.dateText)}${w.dateAssumed ? ", approximate" : ""})`);
      }
      if (!w.invalid && !touched.time && w.time) {
        parts.push(`Time from ${quote(w.timeText)}${w.timeAssumed ? ", AM/PM assumed" : ""}`);
      }
      if (!touched.category && got.category) {
        const why = got.reasons.map(r => (r === "has a date" ? "it has a date" : quote(r))).join(", ");
        parts.push(`Category ${got.category}${why ? ` (from ${why})` : ""}`);
      }
      if (scheduleHint) parts.push(scheduleHint);
      hint.textContent = parts.join(" · ");
    }

    // Schedule matching lives in the app (it knows every class and shift), so ask it
    async function lookUpSchedule() {
      if (!block || !autoOption || touched.block || !id) return;
      const mine = ++asked;
      if (!text.value.trim()) {      // nothing typed, nothing to match
        autoOption.textContent = autoLabel;
        scheduleHint = "";
        return;
      }
      const due = date.value ? (time.value ? `${date.value}T${time.value}` : date.value) : "";
      let found = null;
      try {
        const res = await fetch(`/api/entries/${id.value}/block?` + new URLSearchParams({ text: text.value, due_at: due }));
        if (res.ok) found = await res.json();
      } catch { /* the label simply stays as it was */ }
      if (mine !== asked || touched.block || !found) return;
      autoOption.textContent = found.title ? `Auto (${found.title})` : "Auto";
      scheduleHint = found.title ? `Schedule ${found.title}` : "";
      describe(analyze(text.value, new Date()));
    }

    // Cancel: put every field back as it was saved, forget what was typed, close Edit
    if (cancel) cancel.addEventListener("click", () => {
      clearTimeout(timer);
      asked++;                       // ignore any answer still on its way
      form.reset();                  // text, category, schedule, date and time as saved
      Object.keys(touched).forEach(k => { touched[k] = false; });
      auto.date = first.date || "";
      auto.time = first.time || "";
      if (autoOption) autoOption.textContent = autoLabel;
      scheduleHint = "";
      if (hint) hint.textContent = "";
      const details = form.closest("details");
      if (details) details.removeAttribute("open");
    });

    text.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, PAUSE_MS);
    });
    category.addEventListener("change", () => { touched.category = true; refresh(); });
    if (block) block.addEventListener("change", () => {
      touched.block = true;          // picked by hand (or back to Auto): stop guessing
      scheduleHint = "";
      describe(analyze(text.value, new Date()));
    });
    date.addEventListener("input", () => { touched.date = true; refresh(); });
    time.addEventListener("input", () => { touched.time = true; refresh(); });
  });
})();