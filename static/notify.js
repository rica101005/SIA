// tekAnote reminders: a system notification for errands and events that are today or tomorrow.
// Runs on every page (base.html loads it). It asks the app for open notes dated today or
// tomorrow (/api/upcoming) and notifies once per note and stage:
//   tomorrow  - the day before
//   today     - the first time it is seen on the day itself
//   soon      - within SOON_MIN minutes of its time
// Notes whose time has already passed, and notes marked done, are never notified.
// Notifications arrive while tekAnote is open in a browser tab (it can be in the background).

(() => {
  if (!("Notification" in window)) return;

  const POLL_MS = 60 * 1000;      // how often to look
  const SOON_MIN = 30;            // "starting soon" window
  const STORE = "tekanote.notified";
  const ASKED = "tekanote.notify-asked";
  const ASK_AGAIN_MS = 3 * 24 * 60 * 60 * 1000;   // after "Not now", wait this long

  const pad = n => String(n).padStart(2, "0");
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  function clock(hhmm) {
    const [h, m] = hhmm.split(":").map(Number);
    return `${h % 12 || 12}${m ? ":" + pad(m) : ""} ${h < 12 ? "AM" : "PM"}`;
  }

  // ---- what has already been shown (kept for a few days, then forgotten) ----

  function load() {
    try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
  }
  function save(seen) {
    const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
    for (const key of Object.keys(seen)) if (seen[key] < cutoff) delete seen[key];
    try { localStorage.setItem(STORE, JSON.stringify(seen)); } catch { /* storage full or off */ }
  }

  // ---- showing them ----

  function show(title, body, tag) {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      if (location.pathname !== "/reminders") location.href = "/reminders";
      n.close();
    };
  }

  async function check() {
    if (Notification.permission !== "granted") return;
    let items;
    try {
      const res = await fetch("/api/upcoming", { cache: "no-store" });
      if (!res.ok) return;
      items = (await res.json()).items || [];
    } catch { return; }

    const now = new Date();
    const today = isoDay(now);
    const tomorrow = isoDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    const seen = load();
    const fresh = { tomorrow: [], today: [], soon: [] };

    for (const e of items) {
      const day = e.due_at.slice(0, 10);
      const hhmm = e.due_at.includes("T") ? e.due_at.slice(11, 16) : "";
      let stage;
      let minutes = null;

      if (day === tomorrow) {
        stage = "tomorrow";
      } else if (day === today) {
        if (hhmm) {
          const [h, m] = hhmm.split(":").map(Number);
          minutes = (new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m) - now) / 60000;
          if (minutes < 0) continue;                       // already started
          stage = minutes <= SOON_MIN ? "soon" : "today";
        } else {
          stage = "today";
        }
      } else {
        continue;
      }

      const key = `${e.id}|${e.due_at}|${stage}`;
      if (seen[key]) continue;
      seen[key] = Date.now();
      // "soon" replaces "today": no point telling someone twice within the hour
      if (stage === "soon") seen[`${e.id}|${e.due_at}|today`] = Date.now();
      fresh[stage].push({ e, key, hhmm, minutes });
    }
    save(seen);

    const heading = { tomorrow: "Tomorrow", today: "Today", soon: "Starting soon" };
    for (const stage of ["soon", "today", "tomorrow"]) {
      const list = fresh[stage];
      if (!list.length) continue;
      if (list.length > 3) {                               // many at once: one summary
        const names = list.slice(0, 3).map(x => x.e.text).join(" · ");
        show(`${heading[stage]}: ${list.length} things`, `${names} …`, `tekanote-${stage}`);
        continue;
      }
      for (const { e, key, hhmm, minutes } of list) {
        const title = stage === "soon" ? `In ${Math.max(1, Math.round(minutes))} min` : heading[stage];
        const when = stage !== "soon" && hhmm ? `${clock(hhmm)} · ` : "";
        show(title, `${when}${e.text}  (${e.category})`, key);
      }
    }
  }

  // ---- asking permission (browsers only allow it after a click) ----

  function askBanner() {
    if (Notification.permission !== "default") return;
    const last = Number(localStorage.getItem(ASKED) || 0);
    if (Date.now() - last < ASK_AGAIN_MS) return;

    const bar = document.createElement("div");
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Notifications");
    bar.style.cssText = "position:fixed;left:50%;bottom:1rem;transform:translateX(-50%);z-index:50;" +
      "display:flex;gap:.75rem;align-items:center;flex-wrap:wrap;justify-content:center;" +
      "max-width:calc(100vw - 2rem);padding:.7rem 1rem;border-radius:12px;font-size:.9rem;" +
      "background:Canvas;color:CanvasText;border:1px solid rgba(128,128,128,.4);" +
      "box-shadow:0 6px 24px rgba(0,0,0,.18)";
    const text = document.createElement("span");
    text.textContent = "Get a notification for errands and events today and tomorrow?";
    const on = document.createElement("button");
    on.type = "button"; on.className = "btn primary"; on.textContent = "Turn on";
    const later = document.createElement("button");
    later.type = "button"; later.className = "btn"; later.textContent = "Not now";
    bar.append(text, on, later);
    document.body.append(bar);

    on.addEventListener("click", async () => {
      bar.remove();
      const result = await Notification.requestPermission();
      if (result === "granted") {
        show("tekAnote reminders are on", "You'll be told about errands and events today and tomorrow.", "tekanote-on");
        check();
      }
    });
    later.addEventListener("click", () => {
      try { localStorage.setItem(ASKED, String(Date.now())); } catch { /* ignore */ }
      bar.remove();
    });
  }

  askBanner();
  check();
  setInterval(check, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
})();
