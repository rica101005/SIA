import os
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime, timedelta

from urllib.parse import parse_qsl, urlsplit

from flask import Flask, Response, g, jsonify, redirect, render_template, request, url_for

app = Flask(__name__)
DATABASE = os.environ.get("TEKANOTE_DB", "tekanote.db")
CATEGORIES = sorted(["Idea", "To remember", "Schedule", "Quiz", "Task", "Exam", "Activity"], key=str.lower)  # A to Z in every dropdown
NOTE_COLORS = [
    "#3b5bdb", "#0ca678", "#e8590c", "#ae3ec9", "#d6336c",
    "#0096c7", "#5c7cfa", "#2f9e44", "#f08c00", "#7048e8",
    "#0c8599", "#e03131", "#1971c2", "#6741d9", "#099268",
    "#c2255c", "#1864ab", "#9c36b5", "#2b8a3e", "#d9480f",
]
KINDS = ["class", "work", "other"]
DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
ICS_DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
DEFAULT_SETTINGS = {"wake_time": "07:00", "bed_time": "23:00", "sleep_goal": "8"}
REMINDER_GROUPS = [("important", "Important"), ("overdue", "Overdue"), ("today", "Today"),
                   ("week", "Next 7 days"), ("later", "Later"), ("undated", "No date yet")]
REPEAT_COUNTS = {"once": 1, "twice": 2}   # "weekly" runs for REPEAT_WEEKS
REPEAT_WEEKS = 12       # how many weeks "every <day>" is filed ahead (about one term)
ENTRY_MINUTES = 60      # how long a timed note is assumed to take
MIN_SLOT_MINUTES = 30   # shorter gaps are not offered as free time
NOTE_FILTERS = ("q", "category", "when", "from", "to", "status")
# Words in a schedule name that say what kind of thing it is, not which one: "SIA Class
# Schedule" is recognised by "sia" alone, so a note saying "sia lab quiz" belongs to it.
GENERIC_WORDS = {"class", "classes", "schedule", "shift", "shifts", "work", "the", "and",
                 "of", "my", "for", "to", "in", "at", "on", "a", "an"}


# ---------- database ----------

def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DATABASE)
        g.db.row_factory = sqlite3.Row
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db():
    with closing(sqlite3.connect(DATABASE)) as db, db:  # commit, then close
        db.row_factory = sqlite3.Row
        db.execute("""
            CREATE TABLE IF NOT EXISTS entries (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                text        TEXT NOT NULL,
                category    TEXT NOT NULL,
                suggested   TEXT,                 -- what the app guessed
                due_at      TEXT,                 -- 'YYYY-MM-DDTHH:MM' or 'YYYY-MM-DD' (local time)
                status      TEXT NOT NULL DEFAULT 'planned',  -- planned | done
                created_at  TEXT NOT NULL,
                done_at     TEXT
            )
        """)
        # Recurring parts of the week that cannot be moved: classes, work shifts
        db.execute("""
            CREATE TABLE IF NOT EXISTS fixed_blocks (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                title       TEXT NOT NULL,
                kind        TEXT NOT NULL DEFAULT 'class',    -- class | work | other
                weekdays    TEXT NOT NULL,        -- '0,2,4' with Monday = 0
                start_time  TEXT NOT NULL,        -- 'HH:MM'
                end_time    TEXT NOT NULL,
                color       TEXT,
                active_from TEXT,                 -- 'YYYY-MM-DD', optional
                active_to   TEXT
            )
        """)
        # Added after the first release, so existing databases need the column bolted on
        columns = {r[1] for r in db.execute("PRAGMA table_info(entries)")}
        if "important" not in columns:
            db.execute("ALTER TABLE entries ADD COLUMN important INTEGER NOT NULL DEFAULT 0")
        if "block_group" not in columns:  # the schedule block (its group_id) a note belongs to
            db.execute("ALTER TABLE entries ADD COLUMN block_group INTEGER")
        if "series_id" not in columns:  # notes made together by one Repeat choice share this (the first one's id)
            db.execute("ALTER TABLE entries ADD COLUMN series_id INTEGER")
        if "block_locked" not in columns:  # 1 once the user chose the link (or no link) by hand
            db.execute("ALTER TABLE entries ADD COLUMN block_locked INTEGER NOT NULL DEFAULT 0")

        # A block used to be one row covering several weekdays at a single time. The days of a
        # class rarely run at the same hour, so each weekday now gets its own row, and group_id
        # is what still makes those rows one block to edit.
        columns = {r[1] for r in db.execute("PRAGMA table_info(fixed_blocks)")}
        if "note" not in columns:
            db.execute("ALTER TABLE fixed_blocks ADD COLUMN note TEXT")
        if "color" not in columns:
            db.execute("ALTER TABLE fixed_blocks ADD COLUMN color TEXT")
        if "group_id" not in columns:
            db.execute("ALTER TABLE fixed_blocks ADD COLUMN group_id INTEGER")
            db.execute("UPDATE fixed_blocks SET group_id = id")
            for row in db.execute("SELECT * FROM fixed_blocks WHERE weekdays LIKE '%,%'").fetchall():
                days = row["weekdays"].split(",")
                db.execute("UPDATE fixed_blocks SET weekdays = ? WHERE id = ?", (days[0], row["id"]))
                for day in days[1:]:
                    db.execute(
                        """INSERT INTO fixed_blocks (title, kind, weekdays, start_time, end_time,
                           active_from, active_to, group_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                        (row["title"], row["kind"], day, row["start_time"], row["end_time"],
                         row["active_from"], row["active_to"], row["group_id"]),
                    )

        # What the capture page guessed versus what the user actually saved, kept so the
        # rules can be improved later. Only rows where the two differ are stored.
        db.execute("""
            CREATE TABLE IF NOT EXISTS suggestion_corrections (
                id                 INTEGER PRIMARY KEY AUTOINCREMENT,
                entry_id           INTEGER,       -- the saved note; NULL once that note is deleted
                original_text      TEXT NOT NULL,
                predicted_category TEXT,          -- NULL when the note was left unclassified
                actual_category    TEXT NOT NULL,
                predicted_due_at   TEXT,
                actual_due_at      TEXT,
                created_at         TEXT NOT NULL
            )
        """)

        db.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        db.execute("""
            CREATE TABLE IF NOT EXISTS sleep_log (
                wake_date TEXT PRIMARY KEY,       -- the morning the user woke up
                slept_at  TEXT NOT NULL,          -- 'HH:MM', usually the evening before
                woke_at   TEXT NOT NULL
            )
        """)
        for key, value in DEFAULT_SETTINGS.items():
            db.execute("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (key, value))
        relink_notes(db)  # notes written before their schedule existed


def settings():
    rows = get_db().execute("SELECT key, value FROM settings").fetchall()
    return {**DEFAULT_SETTINGS, **{r["key"]: r["value"] for r in rows}}


def pick_unique_block_color(db, requested=None, exclude_group=None):
    if exclude_group:
        rows = db.execute(
            "SELECT DISTINCT color FROM fixed_blocks WHERE group_id != ? AND color IS NOT NULL AND TRIM(color) != ''",
            (exclude_group,),
        ).fetchall()
    else:
        rows = db.execute(
            "SELECT DISTINCT color FROM fixed_blocks WHERE color IS NOT NULL AND TRIM(color) != ''"
        ).fetchall()

    used = {(r["color"] or "").strip().lower() for r in rows}

    if requested:
        req = requested.strip().lower()
        if req.startswith("#") and len(req) in (4, 7) and req not in used:
            return req

    for hex_color in NOTE_COLORS:
        if hex_color.lower() not in used:
            return hex_color

    seed = len(used) + 1
    while True:
        hue = (seed * 137) % 360
        c = (1 - abs(2 * 0.48 - 1)) * 0.72
        x = c * (1 - abs((hue / 60) % 2 - 1))
        m = 0.48 - c / 2
        if hue < 60:
            r1, g1, b1 = c, x, 0
        elif hue < 120:
            r1, g1, b1 = x, c, 0
        elif hue < 180:
            r1, g1, b1 = 0, c, x
        elif hue < 240:
            r1, g1, b1 = 0, x, c
        elif hue < 300:
            r1, g1, b1 = x, 0, c
        else:
            r1, g1, b1 = c, 0, x
        candidate = f"#{round((r1 + m) * 255):02x}{round((g1 + m) * 255):02x}{round((b1 + m) * 255):02x}"
        if candidate.lower() not in used:
            return candidate
        seed += 1


# ---------- time helpers ----------

def to_minutes(hhmm):
    hours, minutes = hhmm.split(":")
    return int(hours) * 60 + int(minutes)


def to_hhmm(total):
    return f"{total // 60:02d}:{total % 60:02d}"


def clock(hhmm):
    """'13:30' as people actually say it: 1:30 PM. On the hour, the :00 is dropped."""
    if not hhmm:
        return ""
    hours, minutes = int(hhmm[:2]), int(hhmm[3:5])
    suffix = "AM" if hours < 12 else "PM"
    hours = hours % 12 or 12
    return f"{hours}:{minutes:02d} {suffix}" if minutes else f"{hours} {suffix}"


def free_slots(busy, day_start, day_end):
    """Gaps left in the waking day once the busy periods are taken out."""
    slots = []
    cursor = day_start
    for start, end in sorted(busy):
        start, end = max(start, day_start), min(end, day_end)
        if start > cursor and start - cursor >= MIN_SLOT_MINUTES:
            slots.append((cursor, start))
        cursor = max(cursor, end)
    if day_end - cursor >= MIN_SLOT_MINUTES:
        slots.append((cursor, day_end))
    return slots


def _words(text):
    return re.findall(r"[a-z0-9]+", (text or "").lower())


def match_block(db, text, due_at=None):
    """The schedule block a note is about, as its group_id, or None.

    Case does not matter. A block matches when every distinctive word of its name is a whole
    word in the note. The most specific match wins; if blocks tie, the one that actually runs
    on the note's day wins, then the first one made.
    """
    note_words = set(_words(text))
    squashed = " " + " ".join(_words(text)) + " "
    weekday = None
    if due_at:
        try:
            weekday = str(date.fromisoformat(due_at[:10]).weekday())
        except ValueError:
            pass

    groups = {}
    for r in db.execute("SELECT id, group_id, title, weekdays FROM fixed_blocks ORDER BY id"):
        g = groups.setdefault(r["group_id"] or r["id"], {"title": r["title"], "days": set()})
        g["days"].add(r["weekdays"])

    best, best_key = None, None
    for gid, g in groups.items():
        words = _words(g["title"])
        # A number is part of the name: "Elect 3" and "Elect 4" are different schedules
        keys = [w for w in dict.fromkeys(words) if w not in GENERIC_WORDS and (len(w) > 1 or w.isdigit())]
        if keys:
            if not all(w in note_words for w in keys):
                continue
            score = (1, len(keys), sum(len(w) for w in keys))
        else:  # a name made only of generic words ("Work shift") must appear whole
            phrase = " " + " ".join(words) + " "
            if not words or phrase not in squashed:
                continue
            score = (0, len(words), len(phrase))
        key = score + (1 if weekday in g["days"] else 0,)
        if best_key is None or key > best_key:
            best, best_key = gid, key
    return best


def relink_notes(db):
    """Keep automatic links in step with the schedules.

    Looks at every note that has not been set by hand and links it to the block it names,
    or unlinks it when no block names it any more (a link made by an older, looser rule,
    or a schedule that was renamed). A note the user set by hand in Notes is left alone.
    """
    rows = db.execute(
        "SELECT id, text, due_at, block_group FROM entries WHERE block_locked = 0"
    ).fetchall()
    changed = 0
    for r in rows:
        group = match_block(db, r["text"], r["due_at"])
        if group != r["block_group"]:
            db.execute("UPDATE entries SET block_group = ? WHERE id = ?", (group, r["id"]))
            changed += 1
    if changed:
        db.commit()
    return changed


def block_titles(db):
    """{group_id: (title, color)} for every schedule block."""
    out = {}
    for r in db.execute("SELECT id, group_id, title, color FROM fixed_blocks ORDER BY id"):
        out.setdefault(r["group_id"] or r["id"], (r["title"], r["color"] or ""))
    return out


def linked_notes(db):
    """Notes tied to a block that fall in the current week: {group_id: [note]}.

    Same rule as the Schedule page (every open note dated this week; done notes are hidden), so the
    "My week" setup page always shows the same notes under each class as the schedule does.
    """
    start = week_start(None)
    rows = entries_between(start, start + timedelta(days=7))
    out = {}
    for r in rows:
        if r["block_group"] is not None:
            out.setdefault(r["block_group"], []).append(dict(r, when=when_label(r["due_at"])))
    return out


def other_notes(db, limit=15):
    """Open notes that belong to no schedule block: the "Others" row of My week.

    Any date, or none: a note about nothing in the timetable (\"buy milk\") is never
    claimed by a class, so it would otherwise appear nowhere on this page.
    Returns (the first `limit` notes, how many more there are).
    """
    rows = db.execute(
        """SELECT * FROM entries WHERE block_group IS NULL AND status != 'done'
           ORDER BY due_at IS NULL, due_at, created_at DESC"""
    ).fetchall()
    shown = [dict(r, when=when_label(r["due_at"])) for r in rows[:limit]]
    return shown, max(len(rows) - limit, 0)


def loose_notes(db, blocks):
    """The "Others" strip under the My week timetable.

    Open notes of the shown week that are not under a class or shift meeting on their day
    (the same rule the Schedule page uses), one list per weekday Mon..Sun, plus the open
    notes that have no date at all. Done notes never appear.
    """
    start = week_start(None)
    rows = entries_between(start, start + timedelta(days=7))
    titles = block_titles(db)
    per_day = []
    for i in range(7):
        day = start + timedelta(days=i)
        on_day = {b["group_id"] or b["id"] for b in blocks_on(blocks, day)}
        per_day.append([
            dict(r, when=when_label(r["due_at"]), block=titles.get(r["block_group"], ("", ""))[0])
            for r in rows
            if r["due_at"][:10] == day.isoformat() and r["block_group"] not in on_day
        ])
    undated = [dict(r, block=titles.get(r["block_group"], ("", ""))[0]) for r in db.execute(
        "SELECT * FROM entries WHERE due_at IS NULL AND status != 'done' ORDER BY created_at DESC LIMIT 10"
    ).fetchall()]
    return per_day, undated


def blocks_on(blocks, day):
    result = []
    for b in blocks:
        if str(day.weekday()) not in b["weekdays"].split(","):
            continue
        if b["active_from"] and day.isoformat() < b["active_from"]:
            continue
        if b["active_to"] and day.isoformat() > b["active_to"]:
            continue
        result.append(b)
    return sorted(result, key=lambda b: b["start_time"])


# ---------- pages ----------

@app.route("/")
def capture():
    rows = get_db().execute(
        """
        SELECT * FROM entries
        WHERE status != 'done' AND due_at IS NOT NULL
        ORDER BY due_at ASC, important DESC, created_at DESC
        LIMIT 5
        """
    ).fetchall()
    upcoming = [
        dict(r, when=when_label(r["due_at"]))
        for r in rows
    ]
    return render_template("index.html", categories=CATEGORIES, upcoming=upcoming, repeat_weeks=REPEAT_WEEKS)


@app.route("/schedule")
def schedule():
    start = week_start(request.args.get("week"))
    end = start + timedelta(days=7)
    rows = entries_between(start, end)
    blocks = get_db().execute("SELECT * FROM fixed_blocks").fetchall()
    titles = block_titles(get_db())

    cfg = settings()
    day_start = to_minutes(cfg["wake_time"])
    day_end = to_minutes(cfg["bed_time"])
    if day_end <= day_start:
        day_end = 24 * 60

    days = []
    for i in range(7):
        day = start + timedelta(days=i)
        day_blocks = blocks_on(blocks, day)
        entries = [r for r in rows if r["due_at"][:10] == day.isoformat()]
        # A note about a class that meets that day sits under the class; any other note
        # stays in the day's list, tagged with the class it is about
        on_day = {b["group_id"] or b["id"] for b in day_blocks}
        under = {}
        for e in entries:
            if e["block_group"] in on_day:
                under.setdefault(e["block_group"], []).append(e)
        entries = [e for e in entries if e["block_group"] not in on_day]

        busy = [(to_minutes(b["start_time"]), to_minutes(b["end_time"])) for b in day_blocks]
        for e in entries:
            if "T" in e["due_at"]:
                at = to_minutes(e["due_at"][11:16])
                busy.append((at, at + ENTRY_MINUTES))

        slots = free_slots(busy, day_start, day_end)
        rows_out = [{"type": "block", "start": b["start_time"], "end": b["end_time"],
                  "title": b["title"], "kind": b["kind"], "note": b["note"] or "",
                  "color": b["color"] or "",
                  "notes": under.get(b["group_id"] or b["id"], [])} for b in day_blocks]
        rows_out += [{"type": "entry", "start": e["due_at"][11:16] if "T" in e["due_at"] else "",
                   "entry": e, "block": titles.get(e["block_group"], ("", ""))[0]} for e in entries]
        rows_out += [{"type": "free", "start": to_hhmm(s), "end": to_hhmm(t),
                   "label": human_length(t - s)} for s, t in slots]

        days.append({
            "date": day,
            "is_today": day == date.today(),
            "rows": sorted(rows_out, key=lambda i: i["start"]),
            "free_minutes": sum(t - s for s, t in slots),
        })

    last = end - timedelta(days=1)
    return render_template(
        "schedule.html",
        days=days,
        start=start,
        end=last,
        month_label=month_label(start, last),
        prev_week=(start - timedelta(days=7)).isoformat(),
        next_week=end.isoformat(),
        free_total=human_length(sum(d["free_minutes"] for d in days)),
        has_blocks=bool(blocks),
        undated=get_db().execute(
            "SELECT * FROM entries WHERE due_at IS NULL AND status != 'done' ORDER BY created_at DESC"
        ).fetchall(),
    )


@app.route("/reminders", methods=["GET", "POST"])
def reminders():
    db = get_db()
    if request.method == "POST":
        action = request.form.get("action")
        entry_id = request.form.get("id")

        if action == "star":
            db.execute("UPDATE entries SET important = 1 - important WHERE id = ?", (entry_id,))
            db.commit()

        elif action == "delete" and entry_id and entry_id.isdigit():
            delete_note(int(entry_id))

        elif action == "done":
            row = db.execute("SELECT status FROM entries WHERE id = ?", (entry_id,)).fetchone()
            if row and row["status"] == "done":
                db.execute("UPDATE entries SET status = 'planned', done_at = NULL WHERE id = ?", (entry_id,))
            elif row:
                db.execute(
                    "UPDATE entries SET status = 'done', done_at = ? WHERE id = ?",
                    (datetime.now().isoformat(timespec="seconds"), entry_id),
                )
            db.commit()

        return redirect(url_for("reminders", show=request.args.get("show") or None))   # keep the filter

    # Filter: all (default) | open (unfinished) | done (finished) | overdue
    show = request.args.get("show")
    show = show if show in ("open", "done", "overdue") else "all"
    open_rows = db.execute("SELECT * FROM entries WHERE status != 'done'").fetchall()
    today = date.today().isoformat()
    is_overdue = lambda r: bool(r["due_at"]) and r["due_at"][:10] < today
    counts = {
        "all": len(open_rows) + db.execute("SELECT COUNT(*) FROM entries WHERE status = 'done'").fetchone()[0],
        "open": len(open_rows),
        "done": db.execute("SELECT COUNT(*) FROM entries WHERE status = 'done'").fetchone()[0],
        "overdue": sum(1 for r in open_rows if is_overdue(r)),
    }
    if show == "done":
        open_rows = []
    elif show == "overdue":
        open_rows = [r for r in open_rows if is_overdue(r)]
    done_sql = "SELECT * FROM entries WHERE status = 'done' ORDER BY done_at DESC" + (" LIMIT 5" if show == "all" else "")
    done_rows = [] if show in ("open", "overdue") else db.execute(done_sql).fetchall()
    groups = {key: [] for key, _ in REMINDER_GROUPS}
    for row in sorted(open_rows, key=reminder_order):
        groups[reminder_group(row)].append(dict(row, when=when_label(row["due_at"])))

    return render_template(
        "reminders.html",
        groups=[(label, groups[key], key) for key, label in REMINDER_GROUPS if groups[key]],
        nothing_open=not open_rows,
        show=show,
        counts=counts,
        empty=not open_rows and not done_rows,
        overdue_count=len(groups["overdue"]),
        today_count=len(groups["today"]),
        starred_count=len(groups["important"]),
        done=[dict(r, when=when_label(r["due_at"])) for r in done_rows],
    )


@app.route("/notes", methods=["GET", "POST"])
def notes():
    """Every note, searchable, with editing and deleting."""
    if request.method == "POST":
        entry_id = request.form.get("id", type=int)
        action = request.form.get("action")
        # Return to the same search; only its filters are carried, never an outside URL
        kept = {k: v for k, v in parse_qsl(urlsplit(request.form.get("back") or "").query)
                if k in NOTE_FILTERS and v}
        error = None
        if action == "delete" and entry_id:
            delete_note(entry_id)
        elif action == "delete_all":
            # Only with the explicit confirmation the page asks for; clears every note,
            # never the classes and shifts in My week
            if request.form.get("confirm") == "yes":
                db = get_db()
                db.execute("UPDATE suggestion_corrections SET entry_id = NULL")
                db.execute("DELETE FROM entries")
                db.commit()
            return redirect(url_for("notes"))
        elif action == "save" and entry_id:
            day = request.form.get("date") or ""
            time = request.form.get("time") or ""
            if time and not day:
                error = "Add a date for that time, or clear the time."
            else:
                edit = {
                    "text": request.form.get("text"),
                    "category": request.form.get("category"),
                    "due_at": f"{day}T{time}" if day and time else day or None,
                }
                choice = request.form.get("block") or "auto"
                if choice == "none":
                    edit["block_group"] = None
                elif choice.isdigit():
                    edit["block_group"] = int(choice)
                else:
                    edit["block_auto"] = True
                failed = apply_edit(entry_id, edit)
                error = failed[0] if failed else None
        if error:
            return redirect(url_for("notes", **kept, error=error, edit=entry_id))
        return redirect(url_for("notes", **kept))

    rows = search_entries(request.args)
    titles = block_titles(get_db())
    filters = {k: request.args.get(k, "") for k in NOTE_FILTERS}
    return render_template(
        "notes.html",
        notes=[dict(r, when=when_label(r["due_at"]), block=titles.get(r["block_group"], ("", ""))[0])
               for r in rows],
        block_options=[(g, t[0]) for g, t in titles.items()],
        categories=CATEGORIES,
        total_notes=get_db().execute("SELECT COUNT(*) FROM entries").fetchone()[0],
        filters=filters,
        filtered=any(filters.values()),
        error=request.args.get("error"),
        editing=request.args.get("edit", type=int),
        back=url_for("notes", **{k: v for k, v in filters.items() if v}),
    )


@app.route("/setup", methods=["GET", "POST"])
def setup():
    db = get_db()
    if request.method == "POST":
        action = request.form.get("action")

        if action == "save_block":
            title = (request.form.get("title") or "").strip()
            kind = request.form.get("kind")
            kind = kind if kind in KINDS else "other"
            active_from = request.form.get("active_from") or None
            active_to = request.form.get("active_to") or None

            # Each ticked day carries its own start and end; a day with bad times is dropped
            days = []
            for day in request.form.getlist("weekdays"):
                start = request.form.get(f"start_{day}")
                end = request.form.get(f"end_{day}")
                note = (request.form.get(f"note_{day}") or "").strip() or None
                if day.isdigit() and 0 <= int(day) < 7 and start and end and start < end:
                    days.append((day, start, end, note))

            if title and days:
                raw_id = request.form.get("id")
                group = group_of(db, raw_id)
                if group is None and raw_id and str(raw_id).isdigit():
                    group = int(raw_id)

                raw_color = (request.form.get("color") or "").strip()
                auto_color = request.form.get("auto_color") == "1"
                existing_color = None
                if group:
                    existing_row = db.execute(
                        "SELECT color FROM fixed_blocks WHERE group_id = ? AND color IS NOT NULL LIMIT 1",
                        (group,),
                    ).fetchone()
                    if existing_row:
                        existing_color = existing_row["color"]
                    db.execute("DELETE FROM fixed_blocks WHERE group_id = ?", (group,))

                requested_color = existing_color if (auto_color and existing_color) else (None if auto_color else raw_color)
                block_color = pick_unique_block_color(db, requested=requested_color, exclude_group=group)

                for day, start, end, note in days:
                    cur = db.execute(
                        """INSERT INTO fixed_blocks (title, kind, weekdays, start_time, end_time,
                           note, color, active_from, active_to, group_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        (title, kind, day, start, end, note, block_color, active_from, active_to, group),
                    )
                    if group is None:  # the first row of a new block names the group
                        group = cur.lastrowid
                        db.execute("UPDATE fixed_blocks SET group_id = ? WHERE id = ?", (group, group))
                db.commit()
                relink_notes(db)  # earlier notes that name this schedule now belong to it

        elif action == "delete_block":
            group = group_of(db, request.form.get("id"))
            if group:
                db.execute("DELETE FROM fixed_blocks WHERE group_id = ?", (group,))
                db.execute("UPDATE entries SET block_group = NULL WHERE block_group = ?", (group,))
                db.commit()

        elif action == "save_day":
            for key in ("wake_time", "bed_time", "sleep_goal"):
                value = request.form.get(key)
                if value:
                    db.execute("UPDATE settings SET value = ? WHERE key = ?", (value, key))
            db.commit()

        return redirect(url_for("setup"))

    blocks = db.execute("SELECT * FROM fixed_blocks ORDER BY start_time").fetchall()
    cfg = settings()

    editing = None
    group = group_of(db, request.args.get("edit"))
    if group:
        rows = db.execute("SELECT * FROM fixed_blocks WHERE group_id = ?", (group,)).fetchall()
        if rows:
            editing = {
                "id": group,
                "title": rows[0]["title"],
                "kind": rows[0]["kind"],
                "color": rows[0]["color"] or "#3b5bdb",
                "active_from": rows[0]["active_from"],
                "active_to": rows[0]["active_to"],
                "times": {r["weekdays"]: (r["start_time"], r["end_time"], r["note"] or "") for r in rows},
            }

    span = "all" if request.args.get("hours") == "all" else "fit"
    ahead = linked_notes(db)
    others, others_more = other_notes(db)
    loose_days, loose_undated = loose_notes(db, blocks)
    return render_template(
        "setup.html",
        loose_days=loose_days,
        loose_undated=loose_undated,
        blocks=grouped_blocks(blocks, ahead),
        others=others,
        others_more=others_more,
        day_names=list(enumerate(DAY_NAMES)),
        kinds=KINDS,
        cfg=cfg,
        editing=editing,
        span=span,
        **timetable(blocks, cfg, span, ahead),
    )


@app.route("/setup/print")
def setup_print():
    """The timetable on its own, for printing or saving as a PDF."""
    db = get_db()
    blocks = db.execute("SELECT * FROM fixed_blocks").fetchall()
    cfg = settings()
    span = "all" if request.args.get("hours") == "all" else "fit"
    return render_template("timetable_print.html", span=span, **timetable(blocks, cfg, span))


@app.route("/timetable.ics")
def timetable_ics():
    """Every block as a weekly repeating event, for a real calendar app."""
    rows = get_db().execute("SELECT * FROM fixed_blocks ORDER BY weekdays, start_time").fetchall()
    stamp = datetime.now().strftime("%Y%m%dT%H%M%S")

    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//tekAnote//EN", "CALSCALE:GREGORIAN"]
    for r in rows:
        weekday = int(r["weekdays"])
        first = first_occurrence(r["active_from"], weekday)
        start = datetime.combine(first, datetime.strptime(r["start_time"], "%H:%M").time())
        end = datetime.combine(first, datetime.strptime(r["end_time"], "%H:%M").time())

        rule = f"RRULE:FREQ=WEEKLY;BYDAY={ICS_DAYS[weekday]}"
        if r["active_to"]:
            # UNTIL is exclusive of anything later that day, so run it to the last second
            rule += f";UNTIL={date.fromisoformat(r['active_to']):%Y%m%d}T235959"

        lines += ["BEGIN:VEVENT", f"UID:tekanote-block-{r['id']}@tekanote", f"DTSTAMP:{stamp}",
                  f"DTSTART:{start:%Y%m%dT%H%M%S}", f"DTEND:{end:%Y%m%dT%H%M%S}", rule,
                  f"SUMMARY:{ics_escape(r['title'])}"]
        if r["note"]:
            lines.append(f"LOCATION:{ics_escape(r['note'])}")
        lines += [f"CATEGORIES:{ics_escape(r['kind'])}", "END:VEVENT"]
    lines.append("END:VCALENDAR")

    return ics_file(lines, "tekanote-timetable.ics")


def first_occurrence(active_from, weekday):
    """The first day the block runs on, counting from today or from its start date."""
    anchor = date.today()
    if active_from:
        anchor = max(anchor, date.fromisoformat(active_from))
    return anchor + timedelta(days=(weekday - anchor.weekday()) % 7)


@app.route("/sleep", methods=["GET", "POST"])
def sleep():
    db = get_db()
    if request.method == "POST":
        wake_date = request.form.get("wake_date")
        slept_at = request.form.get("slept_at")
        woke_at = request.form.get("woke_at")
        if wake_date and slept_at and woke_at:
            db.execute(
                """INSERT INTO sleep_log (wake_date, slept_at, woke_at) VALUES (?, ?, ?)
                   ON CONFLICT(wake_date) DO UPDATE SET slept_at = excluded.slept_at, woke_at = excluded.woke_at""",
                (wake_date, slept_at, woke_at),
            )
            db.commit()
        return redirect(url_for("sleep"))

    cfg = settings()
    goal = float(cfg["sleep_goal"])
    logged = {r["wake_date"]: r for r in db.execute(
        "SELECT * FROM sleep_log ORDER BY wake_date DESC LIMIT 30").fetchall()}

    nights, recorded = [], []
    for i in range(6, -1, -1):
        day = date.today() - timedelta(days=i)
        row = logged.get(day.isoformat())
        hours = sleep_hours(row["slept_at"], row["woke_at"]) if row else None
        if hours is not None:
            recorded.append(hours)
        nights.append({
            "date": day,
            "label": DAY_NAMES[day.weekday()],
            "hours": hours,
            "slept_at": row["slept_at"] if row else "",
            "woke_at": row["woke_at"] if row else "",
            # Bars are drawn against a scale that always leaves the goal line visible
            "percent": min(hours / max(goal + 2, 10) * 100, 100) if hours else 0,
            "short": hours is not None and hours < goal,
        })

    return render_template(
        "sleep.html",
        nights=nights,
        goal=goal,
        goal_percent=goal / max(goal + 2, 10) * 100,
        average=round(sum(recorded) / len(recorded), 1) if recorded else None,
        nights_met=sum(1 for h in recorded if h >= goal),
        nights_logged=len(recorded),
        today=date.today().isoformat(),
        bed_time=cfg["bed_time"],
        wake_time=cfg["wake_time"],
    )


# ---------- API ----------

@app.post("/api/entries")
def create_entry():
    data = request.get_json(force=True, silent=True) or {}
    text = (data.get("text") or "").strip()
    category = data.get("category")
    due_at = data.get("due_at") or None

    if not text:
        return jsonify(error="Text is required."), 400
    if category not in CATEGORIES:
        return jsonify(error="Unknown category."), 400
    if due_at and not valid_due(due_at):
        return jsonify(error="Invalid date."), 400

    # What the page predicted. Older clients only send `suggested`, and garbage is dropped
    # rather than refused: a bad prediction must never cost the user their note.
    predicted = data.get("predicted_category", data.get("suggested"))
    predicted = predicted if predicted in CATEGORIES else None
    predicted_due = data.get("predicted_due_at") or None
    if predicted_due and not valid_due(predicted_due):
        predicted_due = None

    # Nothing is filed in the past: an earlier day, or a time that has already gone today
    if due_at:
        day = date.fromisoformat(due_at[:10])
        if day < date.today():
            return jsonify(error=f"Not saved: that date has already passed ({day.strftime('%a, %b')} {day.day}). "
                                 "Choose today or a later date."), 422
        if "T" in due_at and datetime.strptime(due_at, "%Y-%m-%dT%H:%M") < datetime.now():
            return jsonify(error=f"Not saved: {clock(due_at[11:16])} has already passed today. "
                                 "Choose a later time."), 422

    db = get_db()
    now = datetime.now().isoformat(timespec="seconds")
    block_group = match_block(db, text, due_at)  # "sia monday lab quiz" belongs to the SIA block

    # How many times: once, twice (this day and the same day next week), or every week on that
    # day. Repeating counts from the date, so a note without one is always a single note.
    repeat = data.get("repeat") or "once"
    count = REPEAT_WEEKS if repeat == "weekly" else REPEAT_COUNTS.get(repeat, 1)
    if not due_at:
        count = 1
    first_day, suffix = (date.fromisoformat(due_at[:10]), due_at[10:]) if due_at else (None, "")
    dues = [(first_day + timedelta(days=7 * i)).isoformat() + suffix for i in range(count)] if due_at else [None]

    # "all week": one note for each day of the week the date falls in, Monday to Sunday
    if due_at and repeat == "week":
        monday = first_day - timedelta(days=first_day.weekday())
        dues = [(monday + timedelta(days=i)).isoformat() + suffix for i in range(7)]

    # One thing at a time: another open note at the very same date and time is a conflict
    # (this includes every copy of a repeating note). A note with only a date never clashes.
    for due in dues:
        if due and "T" in due:
            taken = db.execute(
                "SELECT text FROM entries WHERE due_at = ? AND status != 'done' ORDER BY id LIMIT 1", (due,)
            ).fetchone()
            if taken:
                return jsonify(error=f"Not saved: {when_label(due)} is already taken by \u201c{taken['text']}\u201d. "
                                     "Choose another time."), 409

    ids = []
    for due in dues:
        cur = db.execute(
            "INSERT INTO entries (text, category, suggested, due_at, created_at, block_group) VALUES (?, ?, ?, ?, ?, ?)",
            (text, category, predicted, due, now, block_group),
        )
        ids.append(cur.lastrowid)
    if len(ids) > 1:
        db.execute(f"UPDATE entries SET series_id = ? WHERE id IN ({','.join('?' * len(ids))})", [ids[0], *ids])

    corrected = "predicted_category" in data and (predicted != category or predicted_due != due_at)
    if corrected:  # one correction per save, not one per copy
        db.execute(
            """INSERT INTO suggestion_corrections (entry_id, original_text, predicted_category,
               actual_category, predicted_due_at, actual_due_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (ids[0], text, predicted, category, predicted_due, due_at, now),
        )
    db.commit()
    block = block_titles(db).get(block_group, ("", ""))[0] or None
    return jsonify(id=ids[0], ids=ids, count=len(ids), corrected=corrected, block=block), 201


@app.get("/api/upcoming")
def upcoming():
    """Open notes dated today or tomorrow. notify.js in the browser turns these into notifications."""
    today = date.today()
    rows = entries_between(today, today + timedelta(days=2))
    return jsonify(items=[
        {"id": r["id"], "text": r["text"], "category": r["category"], "due_at": r["due_at"],
         "important": bool(r["important"])}
        for r in rows
    ])


@app.get("/api/entries")
def list_entries():
    rows = search_entries(request.args)
    return jsonify(entries=[dict(r) for r in rows])


@app.patch("/api/entries/<int:entry_id>")
def update_entry(entry_id):
    data = request.get_json(force=True, silent=True) or {}
    error = apply_edit(entry_id, data)
    if error:
        return jsonify(error=error[0]), error[1]
    row = get_db().execute("SELECT * FROM entries WHERE id = ?", (entry_id,)).fetchone()
    return jsonify(dict(row))


@app.get("/api/entries/<int:entry_id>/block")
def preview_block(entry_id):
    """What Schedule "Auto" would pick for the words and date being typed in Edit. Saves nothing."""
    db = get_db()
    row = db.execute("SELECT block_group, block_locked FROM entries WHERE id = ?", (entry_id,)).fetchone()
    if row is None:
        return jsonify(error="Not found."), 404
    due_at = request.args.get("due_at") or None
    if due_at and not valid_due(due_at):
        due_at = None
    # The same rule apply_edit follows for "Auto"
    found = match_block(db, request.args.get("text", ""), due_at)
    group = found or (None if row["block_locked"] else row["block_group"])
    title = block_titles(db).get(group, ("", ""))[0] or None
    return jsonify(group=group, title=title)


@app.delete("/api/entries/<int:entry_id>")
def delete_entry(entry_id):
    # ?undo=1 is the capture page taking back a save it just made, so the correction
    # recorded with it goes too. A note deleted later keeps its correction for the rules.
    if not delete_note(entry_id, undo=request.args.get("undo") == "1"):
        return jsonify(error="Not found."), 404
    return "", 204


def apply_edit(entry_id, data):
    """Change any of text, category and due_at. Returns (message, status) on failure."""
    db = get_db()
    row = db.execute("SELECT * FROM entries WHERE id = ?", (entry_id,)).fetchone()
    if row is None:
        return "Not found.", 404

    text = (data["text"] if "text" in data else row["text"]) or ""
    text = text.strip()
    category = data.get("category", row["category"])
    due_at = (data["due_at"] or None) if "due_at" in data else row["due_at"]
    if not text:
        return "Text is required.", 400
    if category not in CATEGORIES:
        return "Unknown category.", 400
    if due_at and not valid_due(due_at):
        return "Invalid date.", 400

    # An explicit block_group (or None to unlink) wins. Otherwise the link is kept, unless the
    # words of the note changed and now point at a block
    block_group, locked = row["block_group"], row["block_locked"]
    if "block_group" in data:  # chosen by hand: a schedule, or None for no schedule
        block_group = data["block_group"]
        if block_group is not None and block_group not in block_titles(db):
            block_group = None
        locked = 1
    elif data.get("block_auto"):  # back to automatic: follow the words of the note
        found = match_block(db, text, due_at)
        block_group = found or (None if locked else block_group)
        locked = 0
    elif text != row["text"] and not locked:
        block_group = match_block(db, text, due_at) or block_group

    db.execute("UPDATE entries SET text = ?, category = ?, due_at = ?, block_group = ?, block_locked = ? WHERE id = ?",
               (text, category, due_at, block_group, locked, entry_id))
    db.commit()
    return None


def delete_note(entry_id, undo=False):
    """Delete one note. Taking back a save (undo) removes every copy that save made."""
    db = get_db()
    row = db.execute("SELECT series_id FROM entries WHERE id = ?", (entry_id,)).fetchone()
    if row is None:
        return False
    ids = [entry_id]
    if undo and row["series_id"]:
        ids = [r["id"] for r in db.execute("SELECT id FROM entries WHERE series_id = ?", (row["series_id"],))]
    marks = ",".join("?" * len(ids))
    db.execute(f"DELETE FROM entries WHERE id IN ({marks})", ids)
    if undo:
        db.execute(f"DELETE FROM suggestion_corrections WHERE entry_id IN ({marks})", ids)
    else:
        db.execute(f"UPDATE suggestion_corrections SET entry_id = NULL WHERE entry_id IN ({marks})", ids)
    db.commit()
    return True


def search_entries(args):
    """Every word of q must appear in the note; category and a date range narrow it further."""
    where, params = [], []
    for word in (args.get("q") or "").split():
        escaped = word.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        where.append("text LIKE ? ESCAPE '!'")
        params.append(f"%{escaped}%")
    if args.get("category") in CATEGORIES:
        where.append("category = ?")
        params.append(args["category"])
    when = args.get("when")
    if when == "undated":
        where.append("due_at IS NULL")
    elif when == "dated":
        where.append("due_at IS NOT NULL")
    if valid_day(args.get("from")):
        where.append("due_at >= ?")
        params.append(args["from"])
    if valid_day(args.get("to")):
        where.append("due_at < ?")  # inclusive of the whole 'to' day
        params.append((date.fromisoformat(args["to"]) + timedelta(days=1)).isoformat())
    if args.get("status") in ("planned", "done"):
        where.append("status = ?")
        params.append(args["status"])

    sql = "SELECT * FROM entries"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY due_at IS NULL, due_at DESC, created_at DESC LIMIT 200"
    return get_db().execute(sql, params).fetchall()


def valid_day(value):
    try:
        date.fromisoformat(value or "")
        return len(value) == 10
    except ValueError:
        return False


# ---------- calendar export (.ics) ----------

@app.route("/entries/<int:entry_id>.ics")
def entry_ics(entry_id):
    row = get_db().execute("SELECT * FROM entries WHERE id = ? AND due_at IS NOT NULL", (entry_id,)).fetchone()
    if row is None:
        return "Not found", 404
    return ics_response([row], f"tekanote-{entry_id}.ics")


@app.route("/schedule.ics")
def week_ics():
    start = week_start(request.args.get("week"))
    rows = entries_between(start, start + timedelta(days=7))
    return ics_response(rows, f"tekanote-week-{start.isoformat()}.ics")


def ics_response(rows, filename):
    now = datetime.now().strftime("%Y%m%dT%H%M%S")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//tekAnote//EN", "CALSCALE:GREGORIAN"]
    for r in rows:
        lines += ["BEGIN:VEVENT", f"UID:tekanote-{r['id']}@tekanote", f"DTSTAMP:{now}"]
        if "T" in r["due_at"]:
            start = datetime.fromisoformat(r["due_at"])
            end = start + timedelta(minutes=ENTRY_MINUTES)
            # Floating local time: the calendar app uses the user's own timezone
            lines += [f"DTSTART:{start:%Y%m%dT%H%M%S}", f"DTEND:{end:%Y%m%dT%H%M%S}"]
        else:
            day = date.fromisoformat(r["due_at"])
            lines += [f"DTSTART;VALUE=DATE:{day:%Y%m%d}", f"DTEND;VALUE=DATE:{day + timedelta(days=1):%Y%m%d}"]
        lines += [f"SUMMARY:{ics_escape(r['text'])}", f"CATEGORIES:{ics_escape(r['category'])}", "END:VEVENT"]
    lines.append("END:VCALENDAR")

    return ics_file(lines, filename)


def ics_file(lines, filename):
    return Response(
        "\r\n".join(lines) + "\r\n",
        mimetype="text/calendar",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


def ics_escape(value):
    return (value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
                 .replace("\r\n", "\\n").replace("\n", "\\n"))


# ---------- helpers ----------

def group_of(db, block_id):
    """Every row of one block shares a group_id, so id or group_id identifies the whole block."""
    if not block_id:
        return None
    row = db.execute(
        "SELECT id, group_id FROM fixed_blocks WHERE id = ? OR group_id = ? LIMIT 1",
        (block_id, block_id),
    ).fetchone()
    return (row["group_id"] or row["id"]) if row else None


def grouped_blocks(rows, ahead=None):
    """The rows of one block folded back into a single entry for the list."""
    groups = {}
    for row in rows:
        groups.setdefault(row["group_id"] or row["id"], []).append(row)

    out = []
    for group, days in groups.items():
        days = sorted(days, key=lambda r: int(r["weekdays"]))
        out.append({
            "id": group,
            "title": days[0]["title"],
            "kind": days[0]["kind"],
            "color": days[0]["color"] or "",
            "active_to": days[0]["active_to"],
            "when": [{"day": DAY_NAMES[int(d["weekdays"])],
                      "time": f"{clock(d['start_time'])}\u2013{clock(d['end_time'])}",
                      "note": d["note"] or ""} for d in days],
            "first_day": int(days[0]["weekdays"]),
            "notes": (ahead or {}).get(group, []),
        })
    return sorted(out, key=lambda b: (b["first_day"], b["title"]))


def grid_hours(blocks, cfg, span):
    """How much of the day the timetable draws.

    'all' is the whole waking day, wake-up to bedtime. 'fit' is only the hours the
    week actually uses, so a 8am-5pm timetable is not stretched over an empty evening;
    it also shows blocks that fall outside the waking day instead of clipping them.
    """
    wake = to_minutes(cfg["wake_time"]) // 60 * 60            # down to the hour
    bed = -(-to_minutes(cfg["bed_time"]) // 60) * 60          # up to the hour
    if bed <= wake:
        bed = 24 * 60
    if span == "all" or not blocks:
        return wake, bed

    start = min(to_minutes(b["start_time"]) for b in blocks) // 60 * 60
    end = -(-max(to_minutes(b["end_time"]) for b in blocks) // 60) * 60
    if end - start < 4 * 60:                                  # too thin a band to read
        end = min(start + 4 * 60, 24 * 60)
    return start, end


def timetable(blocks, cfg, span="fit", ahead=None):
    """A Mon–Sun grid of half-hour rows, for showing the week at a glance."""
    day_start, day_end = grid_hours(blocks, cfg, span)
    today = date.today().isoformat()
    ahead = ahead or {}

    columns = []
    for weekday in range(7):
        placed = []
        for b in blocks:
            if str(weekday) not in b["weekdays"].split(","):
                continue
            start = max(to_minutes(b["start_time"]), day_start)
            end = min(to_minutes(b["end_time"]), day_end)
            if end <= start:
                continue  # falls entirely outside the waking hours being drawn
            placed.append({
                "id": b["id"],
                "title": b["title"],
                "kind": b["kind"],
                "color": b["color"] or "",
                "note": b["note"] or "",
                "label": f"{clock(b['start_time'])}–{clock(b['end_time'])}",
                "row_start": (start - day_start) // 30 + 1,
                "row_end": -(-(end - day_start) // 30) + 1,
                "expired": bool(b["active_to"] and b["active_to"] < today),
                "short": end - start <= 60,
                # upcoming notes about this block that fall on this weekday
                "notes": [n for n in ahead.get(b["group_id"] or b["id"], [])
                          if n["due_at"] and date.fromisoformat(n["due_at"][:10]).weekday() == weekday],
            })
        columns.append({"name": DAY_NAMES[weekday],
                        "is_today": weekday == date.today().weekday(),
                        "blocks": placed})

    return {
        "columns": columns,
        "grid_from": to_hhmm(day_start),
        "grid_to": to_hhmm(day_end % (24 * 60)),
        "slot_rows": (day_end - day_start) // 30,
        "hour_marks": [{"row": (m - day_start) // 30 + 1, "label": clock(to_hhmm(m))}
                       for m in range(day_start, day_end, 60)],
        "table_empty": not any(c["blocks"] for c in columns),
    }


def month_label(start, last):
    """The heading above the carousel; a week can straddle two months, or two years."""
    if start.month == last.month:
        return start.strftime("%B %Y")
    if start.year == last.year:
        return f"{start:%B} – {last:%B %Y}"
    return f"{start:%B %Y} – {last:%B %Y}"


def reminder_group(row):
    """Every open entry lands in exactly one section, most urgent first."""
    if row["important"]:
        return "important"
    if not row["due_at"]:
        return "undated"
    day = row["due_at"][:10]
    today = date.today().isoformat()
    if day < today:
        return "overdue"
    if day == today:
        return "today"
    if day <= (date.today() + timedelta(days=7)).isoformat():
        return "week"
    return "later"


def reminder_order(row):
    # Undated entries sort last within their section; newest first among themselves
    return (row["due_at"] is None, row["due_at"] or "", row["created_at"])


def when_label(due_at):
    if not due_at:
        return ""
    day = date.fromisoformat(due_at[:10])
    time = clock(due_at[11:16]) if "T" in due_at else ""
    delta = (day - date.today()).days
    if delta == 0:
        name = "Today"
    elif delta == 1:
        name = "Tomorrow"
    elif delta == -1:
        name = "Yesterday"
    elif -7 < delta < 7:
        name = day.strftime("%a")
    else:
        name = day.strftime("%b %d")
    return f"{name} {time}".strip()


def week_start(value):
    try:
        day = date.fromisoformat(value) if value else date.today()
    except ValueError:
        day = date.today()
    return day - timedelta(days=day.weekday())  # Monday


def entries_between(start, end):
    return get_db().execute(
        "SELECT * FROM entries WHERE due_at >= ? AND due_at < ? AND status != 'done' ORDER BY due_at",
        (start.isoformat(), end.isoformat()),
    ).fetchall()


def valid_due(value):
    try:
        if "T" in value:
            datetime.strptime(value, "%Y-%m-%dT%H:%M")
        else:
            date.fromisoformat(value)
        return True
    except ValueError:
        return False


def sleep_hours(slept_at, woke_at):
    minutes = (to_minutes(woke_at) - to_minutes(slept_at)) % (24 * 60)
    return round(minutes / 60, 1)


def human_length(minutes):
    hours, mins = divmod(minutes, 60)
    if hours and mins:
        return f"{hours}h {mins}m"
    return f"{hours}h" if hours else f"{mins}m"


app.jinja_env.filters["clock"] = clock

init_db()

if __name__ == "__main__":
    app.run(debug=True)