// The capture page: type a note, check what the app read from it, save.
// All parsing lives in parser.js (window.TekParser) and runs in the browser;
// note text only ever goes to this app's own /api/entries.

const { analyze } = window.TekParser;

const form = document.getElementById("capture");
const note = document.getElementById("note");
const preview = document.getElementById("preview");
const categorySelect = document.getElementById("category");
const fields = {
  category: document.getElementById("category-field"),
  date: document.getElementById("date-field"),
  time: document.getElementById("time-field"),
};
// Labels shown to the user; the parser's "Low" is presented as "Review"
const LEVELS = { High: "High confidence", Low: "Review", Unclassified: "Unclassified" };
const badge = document.getElementById("confidence");
const catReason = document.getElementById("cat-reason");
const dueDate = document.getElementById("due-date");
const dueTime = document.getElementById("due-time");
const colorInput = document.getElementById("entry-color");
const autoColorCheckbox = document.getElementById("auto-color");
const colorNote = document.getElementById("color-note");
const dateSource = document.getElementById("date-source");
const timeSource = document.getElementById("time-source");
const warning = document.getElementById("when-warning");
const resetBtn = document.getElementById("reset");
const status = document.getElementById("status");
const repeatBox = document.querySelector(".repeat-opts");
const repeatBtns = repeatBox.querySelectorAll("[data-repeat]");
const repeatWeekly = document.getElementById("repeat-weekly");
const repeatNote = document.getElementById("repeat-note");
const REPEAT_WEEKS = Number(repeatBox.dataset.weeks) || 12;   // set by the server, which makes the copies

const PAUSE_MS = 350;          // wait for a typing pause before updating the preview
const UNDO_MS = 10000;         // how long the undo button stays up

// Fields the user has set by hand. Live parsing never overwrites those.
let edited = { category: false, date: false, time: false };
let repeat = "once";           // once | twice | weekly; only the user sets this
let latest = analyze("");      // the newest prediction, sent along as what was predicted
let pauseTimer = null;
let undoTimer = null;
let saving = false;

// ---------- preview ----------

function refresh() {
  clearTimeout(pauseTimer);
  const text = note.value;
  latest = analyze(text, new Date());

  if (!edited.category) categorySelect.value = latest.category || "";
  if (!edited.date) dueDate.value = latest.when.date || "";
  if (!edited.time) dueTime.value = latest.when.time || "";
  describe();
}

// The words beside each field: how sure the guess is, and where it came from
function describe() {
  const w = latest.when;
  const quote = s => `“${s}”`;

  const empty = !note.value.trim();
  if (empty && !edited.category) {
    setBadge("", "");
    catReason.textContent = "";
  } else if (edited.category) {
    setBadge("Confirmed by you", "user");
    catReason.textContent = latest.category && selected() !== latest.category
      ? `Suggested: ${latest.category}` : "";
  } else {
    setBadge(LEVELS[latest.confidence], latest.confidence.toLowerCase());
    if (latest.confidence === "Unclassified") {
      catReason.textContent = latest.candidates.length > 1
        ? `Could be ${latest.candidates.join(" or ")}. Pick one.`
        : "No clear category. Pick one.";
    } else {
      const why = latest.reasons.map(r => (r === "has a date" ? "it has a date" : quote(r))).join(", ");
      catReason.textContent = `From ${why}`;
    }
  }

  // Empty fields read as a neutral "None"; a friendly day name sits beside a date
  const day = dueDate.value ? dayName(dueDate.value) : "";
  if (!dueDate.value) dateSource.textContent = "None";
  else if (edited.date) dateSource.textContent = `${day} · set by you`;
  else if (w.fixes.length) dateSource.textContent = `${day} · read ${quote(w.fixes[0].from)} as ${quote(w.fixes[0].to)}`;
  else if (w.dateText) dateSource.textContent = `${day} · from ${quote(w.dateText)}${w.dateAssumed ? ", approximate" : ""}`;
  else dateSource.textContent = `${day} · assumed from the time`;

  if (!dueTime.value) timeSource.textContent = "None";
  else if (edited.time) timeSource.textContent = "Set by you";
  else if (w.timeText) timeSource.textContent = `From ${quote(w.timeText)}${w.timeAssumed ? ", AM/PM assumed" : ""}`;

  if (colorNote) {
    colorNote.textContent = (!autoColorCheckbox || autoColorCheckbox.checked)
      ? "Unique color on save"
      : "Custom (unique enforced)";
  }

  // Suggested (dashed) versus confirmed (solid) versus nothing (muted)
  mark(fields.category, categorySelect.value, edited.category);
  mark(fields.date, dueDate.value, edited.date);
  mark(fields.time, dueTime.value, edited.time);

  describeRepeat();

  warning.hidden = !w.invalid;
  warning.textContent = w.invalid ? `${w.invalid}, so no date was set. Choose one below if you meant one.` : "";
  resetBtn.hidden = !(edited.category || edited.date || edited.time);
  preview.classList.remove("needs-category");
}

// Repeating needs a date to count from, so without one the buttons wait
function effectiveRepeat() {
  return dueDate.value ? repeat : "once";
}

function shiftDay(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d + days);
}

function shortDay(date) {
  return date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function describeRepeat() {
  const hasDate = Boolean(dueDate.value);
  const mode = effectiveRepeat();
  const weekday = hasDate ? shiftDay(dueDate.value, 0).toLocaleDateString(undefined, { weekday: "long" }) : "";
  repeatWeekly.textContent = hasDate ? `Every ${weekday}` : "Every week";

  repeatBtns.forEach(btn => {
    const on = btn.dataset.repeat === mode;
    btn.disabled = !hasDate;
    btn.classList.toggle("primary", on);
    btn.setAttribute("aria-pressed", String(on));
  });

  if (!hasDate) repeatNote.textContent = "Add a date to repeat";
  else if (mode === "once") repeatNote.textContent = "";
  else if (mode === "twice") repeatNote.textContent = `${shortDay(shiftDay(dueDate.value, 0))} and ${shortDay(shiftDay(dueDate.value, 7))}`;
  else repeatNote.textContent = `${REPEAT_WEEKS} weeks, until ${shortDay(shiftDay(dueDate.value, 7 * (REPEAT_WEEKS - 1)))}`;
}

function mark(field, value, confirmed) {
  field.dataset.state = !value ? "none" : confirmed ? "confirmed" : "suggested";
}

function dayName(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

function setBadge(label, level) {
  badge.hidden = !label;
  badge.textContent = label;
  badge.dataset.level = level;
}

function selected() {
  return categorySelect.value || null;
}

note.addEventListener("input", () => {
  clearTimeout(pauseTimer);
  pauseTimer = setTimeout(refresh, PAUSE_MS);
});

categorySelect.addEventListener("change", () => { edited.category = true; describe(); });
dueDate.addEventListener("input", () => { edited.date = true; describe(); });
dueTime.addEventListener("input", () => { edited.time = true; describe(); });
repeatBtns.forEach(btn => btn.addEventListener("click", () => {
  repeat = btn.dataset.repeat;
  describe();
}));
if (colorInput) {
  colorInput.addEventListener("input", () => {
    if (autoColorCheckbox) autoColorCheckbox.checked = false;
    describe();
  });
}
if (autoColorCheckbox) {
  autoColorCheckbox.addEventListener("change", describe);
}

resetBtn.addEventListener("click", () => {
  edited = { category: false, date: false, time: false };
  refresh();
  note.focus();
});

// ---------- saving ----------

async function save() {
  if (saving) return;
  stopVoice();                                 // saving ends listening
  refresh();                                   // never save a stale preview
  const text = note.value.trim();
  if (!text) return;

  const category = selected();
  if (!category) {
    // Ambiguous notes are never filed silently: the user picks
    preview.classList.add("needs-category");
    say("Choose a category for this note, then press Enter to save.", "error");
    categorySelect.focus();
    return;
  }
  if (dueTime.value && !dueDate.value) {
    say("Add a date for that time, or clear the time.", "error");
    dueDate.focus();
    return;
  }

  const due_at = dueDate.value ? (dueTime.value ? `${dueDate.value}T${dueTime.value}` : dueDate.value) : null;
  const chosenColor = (autoColorCheckbox && autoColorCheckbox.checked)
    ? null
    : (colorInput ? colorInput.value : null);
  const mode = effectiveRepeat();
  const snapshot = { text: note.value, category, date: dueDate.value, time: dueTime.value, repeat: mode };

  saving = true;
  let res;
  try {
    res = await fetch("/api/entries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        category,
        due_at,
        color: chosenColor,
        repeat: mode,
        predicted_category: latest.category,     // null when it was unclassified
        predicted_due_at: latest.when.due,
      }),
    });
  } catch {
    res = null;
  } finally {
    saving = false;
  }

  if (!res || !res.ok) {
    // The note stays in the box exactly as it was
    const body = res ? await res.json().catch(() => ({})) : {};
    if (res && (res.status === 409 || res.status === 422) && body.error) {
      say(body.error, "error");              // a date in the past, or a time that is already taken
    } else {
      say(res ? `Not saved: ${body.error || "the server refused it"}. Your note is still here.`
              : "Not saved: couldn't reach tekAnote. Your note is still here.", "error");
    }
    note.classList.add("failed");
    setTimeout(() => note.classList.remove("failed"), 1200);
    note.focus();
    return;
  }

  const { id } = await res.json();
  note.value = "";
  edited = { category: false, date: false, time: false };
  repeat = "once";                             // each new note starts as a one-off
  refresh();
  note.focus();
  offerUndo(id, snapshot, due_at);
}

function offerUndo(id, snapshot, due_at) {
  clearTimeout(undoTimer);
  status.className = "status ok";
  const again = snapshot.repeat === "twice" ? " · twice"
    : snapshot.repeat === "weekly" ? ` · every ${shiftDay(snapshot.date, 0).toLocaleDateString(undefined, { weekday: "long" })}, ${REPEAT_WEEKS} weeks`
    : "";
  status.textContent = `Saved to ${snapshot.category}${due_at ? ` · ${friendly(due_at)}` : ""}${again}. `;
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "btn link";
  undo.textContent = "Undo";
  undo.addEventListener("click", () => takeBack(id, snapshot));
  status.append(undo);
  undoTimer = setTimeout(() => { status.textContent = ""; status.className = "status"; }, UNDO_MS);
}

async function takeBack(id, snapshot) {
  clearTimeout(undoTimer);
  let ok = false;
  try {
    ok = (await fetch(`/api/entries/${id}?undo=1`, { method: "DELETE" })).ok;
  } catch { /* reported below */ }
  if (!ok) {
    say("Couldn't undo. The note is still saved; you can delete it on the Notes page.", "error");
    return;
  }
  // Put the note back as it was when saved, including the user's own choices
  note.value = snapshot.text;
  refresh();
  repeat = snapshot.repeat || "once";
  edited = { category: true, date: true, time: true };
  categorySelect.value = snapshot.category;
  dueDate.value = snapshot.date;
  dueTime.value = snapshot.time;
  describe();
  say(snapshot.repeat && snapshot.repeat !== "once"
    ? "Undone. All the repeats were removed and your note is back in the box."
    : "Undone. Your note is back in the box.", "ok");
  note.focus();
}

function friendly(due) {
  const [y, m, d] = due.slice(0, 10).split("-").map(Number);
  const day = new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  if (!due.includes("T")) return day;
  const [h, min] = due.slice(11).split(":").map(Number);
  return `${day}, ${new Date(y, m - 1, d, h, min).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

function say(message, kind) {
  clearTimeout(undoTimer);
  status.className = `status ${kind}`;
  status.textContent = message;
}

// ---------- voice ----------

// A mic button beside the note box: speak and the words appear in the box, English only.
// Uses the browser's own speech recognition (Chrome and Edge; needs localhost or https).
// It never saves by itself: the note is read like typed text, and Enter still saves.

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const mic = document.createElement("button");
mic.type = "button";
mic.className = "btn mic";
mic.textContent = "🎤";
mic.setAttribute("aria-pressed", "false");
mic.setAttribute("aria-label", "Speak a note");
mic.title = SpeechRec ? "Speak a note" : "Voice input works in Chrome or Edge";
mic.disabled = !SpeechRec;

const micStyle = document.createElement("style");
micStyle.textContent = `
  .mic { position: absolute; width: 2.75rem; height: 2.75rem; padding: 0; font-size: 1.15rem; line-height: 1; border-radius: 12px; }
  .mic.listening { color: #c2255c; border-color: currentColor; animation: mic-pulse 1.2s ease-in-out infinite; }
  @keyframes mic-pulse { 50% { box-shadow: 0 0 0 .35rem rgba(194, 37, 92, .18); } }
  @media (prefers-reduced-motion: reduce) { .mic.listening { animation: none; } }`;
document.head.append(micStyle);

// The button floats beside the note box without touching the page's layout: it is placed
// from the box's own position, to its right, or inside its top-right corner when the box
// already fills the width.
note.after(mic);
function placeMic() {
  if (getComputedStyle(form).position === "static") form.style.position = "relative";
  const gap = 8;
  const right = note.offsetLeft + note.offsetWidth;
  const wide = 52;                               // px, the button beside the box
  if (form.clientWidth - right >= wide + gap) {
    // Beside the box: exactly as tall as the box, with the same rounded corners
    note.style.paddingRight = "";
    mic.style.width = `${wide}px`;
    mic.style.height = `${note.offsetHeight}px`;
    mic.style.borderRadius = getComputedStyle(note).borderRadius;
    mic.style.left = `${right + gap}px`;
    mic.style.top = `${note.offsetTop}px`;
  } else {
    // The box fills the width: a small button inside its top-right corner
    const size = 44;
    note.style.paddingRight = `${size + gap * 2}px`;
    mic.style.width = mic.style.height = `${size}px`;
    mic.style.borderRadius = "12px";
    mic.style.left = `${right - size - gap}px`;
    mic.style.top = `${note.offsetTop + gap}px`;
  }
}
placeMic();
if (window.ResizeObserver) new ResizeObserver(placeMic).observe(note);
window.addEventListener("resize", placeMic);
window.addEventListener("load", placeMic);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(placeMic);

let recognizer = null;

function setListening(on) {
  mic.classList.toggle("listening", on);
  mic.setAttribute("aria-pressed", String(on));
  mic.textContent = on ? "⏹" : "🎤";
  mic.title = on ? "Stop listening" : "Speak a note";
}

function stopVoice() {
  if (recognizer) { recognizer.stop(); recognizer = null; }
  setListening(false);
}

function startVoice() {
  const rec = new SpeechRec();
  rec.lang = "en-PH";
  rec.continuous = true;
  rec.interimResults = true;

  let base = note.value;                         // what was already typed stays
  if (base && !/\s$/.test(base)) base += " ";
  let spoken = "";

  rec.onresult = e => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const piece = e.results[i][0].transcript;
      if (e.results[i].isFinal) spoken += piece; else interim += piece;
    }
    note.value = (base + spoken + interim).replace(/ {2,}/g, " ");
    note.dispatchEvent(new Event("input", { bubbles: true }));   // read it like typed text
  };
  rec.onerror = e => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      say("The microphone is blocked. Allow it in the address bar, then try again.", "error");
    } else if (e.error === "network") {
      say("Voice input needs an internet connection.", "error");
    } else if (e.error !== "no-speech" && e.error !== "aborted") {
      say("Couldn't hear that. Try again.", "error");
    }
  };
  rec.onend = () => { if (recognizer === rec) recognizer = null; setListening(false); note.focus(); };

  recognizer = rec;
  try { rec.start(); setListening(true); } catch { recognizer = null; setListening(false); }
}

mic.addEventListener("click", () => { if (recognizer) stopVoice(); else startVoice(); });

// ---------- keys ----------

// Enter saves from the note and from any field in the preview; Shift+Enter is a new line.
form.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  if (e.target.tagName === "BUTTON") return;   // let buttons (Undo, Save) click as usual
  e.preventDefault();
  save();
});
form.addEventListener("submit", e => { e.preventDefault(); save(); });

// Escape anywhere on the page puts the cursor back in the box
document.addEventListener("keydown", e => {
  if (e.key === "Escape") note.focus();
});

// Show the empty "None" state before anything is typed
refresh();