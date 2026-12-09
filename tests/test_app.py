"""API and database tests. Run from the project folder: python -m unittest discover tests

Standard library only, so nothing beyond requirements.txt is needed.
Each test gets its own throwaway database; tekanote.db is never touched.
"""
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import date, timedelta

_tmp = tempfile.mkdtemp()
os.environ["TEKANOTE_DB"] = os.path.join(_tmp, "import.db")   # before app runs init_db()
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as tekanote  # noqa: E402


class AppTest(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".db", dir=_tmp)
        os.close(fd)
        os.remove(self.path)
        tekanote.DATABASE = self.path
        tekanote.init_db()
        tekanote.app.config["TESTING"] = True
        self.client = tekanote.app.test_client()

    def tearDown(self):
        try:
            os.remove(self.path)
        except OSError:
            pass

    def rows(self, sql, *params):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.row_factory = sqlite3.Row
            return [dict(r) for r in db.execute(sql, params)]

    def post(self, **body):
        return self.client.post("/api/entries", json=body)


class CreateAndCorrections(AppTest):
    def test_matching_prediction_stores_no_correction(self):
        res = self.post(text="quiz fri", category="Quiz", due_at="2026-12-04",
                        predicted_category="Quiz", predicted_due_at="2026-12-04")
        self.assertEqual(res.status_code, 201)
        self.assertFalse(res.json["corrected"])
        self.assertEqual(self.rows("SELECT * FROM suggestion_corrections"), [])
        entry = self.rows("SELECT * FROM entries")[0]
        self.assertEqual((entry["category"], entry["suggested"], entry["due_at"]),
                         ("Quiz", "Quiz", "2026-12-04"))

    def test_changed_category_and_date_are_recorded(self):
        res = self.post(text="pizza with Leo fri", category="Idea", due_at="2026-12-05T18:00",
                        predicted_category="Schedule", predicted_due_at="2026-12-04")
        self.assertTrue(res.json["corrected"])
        [c] = self.rows("SELECT * FROM suggestion_corrections")
        self.assertEqual(c["entry_id"], res.json["id"])
        self.assertEqual(c["original_text"], "pizza with Leo fri")
        self.assertEqual((c["predicted_category"], c["actual_category"]), ("Schedule", "Idea"))
        self.assertEqual((c["predicted_due_at"], c["actual_due_at"]), ("2026-12-04", "2026-12-05T18:00"))
        self.assertTrue(c["created_at"])

    def test_unclassified_prediction_is_a_correction(self):
        res = self.post(text="hello", category="To remember", predicted_category=None)
        self.assertTrue(res.json["corrected"])
        [c] = self.rows("SELECT * FROM suggestion_corrections")
        self.assertIsNone(c["predicted_category"])
        self.assertEqual(c["actual_category"], "To remember")

    def test_removed_date_is_a_correction(self):
        self.post(text="march on", category="Idea", due_at=None,
                  predicted_category="Idea", predicted_due_at="2027-03-01")
        [c] = self.rows("SELECT * FROM suggestion_corrections")
        self.assertEqual(c["predicted_due_at"], "2027-03-01")
        self.assertIsNone(c["actual_due_at"])

    def test_old_clients_still_work(self):
        res = self.post(text="buy milk", category="Task", suggested="Task")
        self.assertEqual(res.status_code, 201)
        self.assertEqual(self.rows("SELECT * FROM suggestion_corrections"), [])

    def test_bad_input_is_refused_and_nothing_saved(self):
        self.assertEqual(self.post(text="  ", category="Task").status_code, 400)
        self.assertEqual(self.post(text="x", category="Nope").status_code, 400)
        self.assertEqual(self.post(text="x", category="Task", due_at="2026-02-30").status_code, 400)
        self.assertEqual(self.post(text="x", category="Task", due_at="2026-12-01T25:00").status_code, 400)
        self.assertEqual(self.client.post("/api/entries", data="not json").status_code, 400)
        self.assertEqual(self.rows("SELECT * FROM entries"), [])

    def test_garbage_prediction_never_blocks_saving(self):
        res = self.post(text="x", category="Task", predicted_category="???", predicted_due_at="soon")
        self.assertEqual(res.status_code, 201)
        [c] = self.rows("SELECT * FROM suggestion_corrections")
        self.assertIsNone(c["predicted_category"])
        self.assertIsNone(c["predicted_due_at"])


class EditDeleteUndo(AppTest):
    def make(self, **kw):
        body = dict(text="quiz fri", category="Task", due_at="2026-12-04",
                    predicted_category="Quiz", predicted_due_at="2026-12-04", **kw)
        return self.post(**body).json["id"]

    def test_undo_removes_the_note_and_its_correction(self):
        entry = self.make()
        self.assertEqual(self.client.delete(f"/api/entries/{entry}?undo=1").status_code, 204)
        self.assertEqual(self.rows("SELECT * FROM entries"), [])
        self.assertEqual(self.rows("SELECT * FROM suggestion_corrections"), [])

    def test_plain_delete_keeps_the_correction(self):
        entry = self.make()
        self.assertEqual(self.client.delete(f"/api/entries/{entry}").status_code, 204)
        [c] = self.rows("SELECT * FROM suggestion_corrections")
        self.assertIsNone(c["entry_id"])
        self.assertEqual(self.client.delete(f"/api/entries/{entry}").status_code, 404)

    def test_patch_changes_only_given_fields(self):
        entry = self.make()
        res = self.client.patch(f"/api/entries/{entry}", json={"category": "Quiz"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual((res.json["category"], res.json["due_at"], res.json["text"]),
                         ("Quiz", "2026-12-04", "quiz fri"))
        res = self.client.patch(f"/api/entries/{entry}", json={"due_at": None})
        self.assertIsNone(res.json["due_at"])
        self.assertEqual(self.client.patch(f"/api/entries/{entry}", json={"due_at": "nope"}).status_code, 400)
        self.assertEqual(self.client.patch("/api/entries/999", json={}).status_code, 404)

    def test_notes_page_edit_and_delete(self):
        entry = self.make()
        res = self.client.post("/notes", data={"id": entry, "action": "save", "text": "quiz SIA",
                                               "category": "Quiz", "date": "2026-12-10", "time": "13:00",
                                               "back": "/notes?q=quiz&evil=https://x"})
        self.assertEqual(res.status_code, 302)
        self.assertEqual(res.headers["Location"], "/notes?q=quiz")   # unknown params dropped
        row = self.rows("SELECT * FROM entries")[0]
        self.assertEqual((row["text"], row["category"], row["due_at"]), ("quiz SIA", "Quiz", "2026-12-10T13:00"))

        res = self.client.post("/notes", data={"id": entry, "action": "save", "text": "x",
                                               "category": "Quiz", "date": "", "time": "13:00"})
        self.assertIn("error=", res.headers["Location"])
        self.assertEqual(self.rows("SELECT due_at FROM entries")[0]["due_at"], "2026-12-10T13:00")

        self.client.post("/notes", data={"id": entry, "action": "delete"})
        self.assertEqual(self.rows("SELECT * FROM entries"), [])


class Search(AppTest):
    def setUp(self):
        super().setUp()
        self.post(text="Quiz on SIA chapter 3", category="Quiz", due_at="2026-12-04T13:00")
        self.post(text="buy milk", category="Task", due_at="2026-12-10")
        self.post(text="100% sure idea", category="Idea")
        self.post(text="file_name idea", category="Idea")

    def texts(self, query):
        res = self.client.get(f"/api/entries?{query}")
        self.assertEqual(res.status_code, 200)
        return sorted(e["text"] for e in res.json["entries"])

    def test_words_and_filters(self):
        self.assertEqual(self.texts("q=sia+quiz"), ["Quiz on SIA chapter 3"])
        self.assertEqual(self.texts("q=idea"), ["100% sure idea", "file_name idea"])
        self.assertEqual(self.texts("category=Task"), ["buy milk"])
        self.assertEqual(self.texts("when=undated"), ["100% sure idea", "file_name idea"])
        self.assertEqual(self.texts("from=2026-12-05"), ["buy milk"])
        self.assertEqual(self.texts("to=2026-12-04"), ["Quiz on SIA chapter 3"])  # includes timed notes that day
        self.assertEqual(self.texts("from=garbage&category=Nope"), self.texts(""))

    def test_like_wildcards_are_literal(self):
        self.assertEqual(self.texts("q=%25"), ["100% sure idea"])
        self.assertEqual(self.texts("q=_"), ["file_name idea"])

    def test_pages_render(self):
        for url in ["/", "/notes", "/notes?q=milk&category=Task", "/reminders", "/schedule?week=2026-11-30"]:
            self.assertEqual(self.client.get(url).status_code, 200, url)
        self.assertIn(b"buy milk", self.client.get("/notes?q=milk").data)


class RemindersAndSchedule(AppTest):
    def test_saved_notes_show_up(self):
        today = date.today()
        self.post(text="due today thing", category="Task", due_at=today.isoformat(),
                  predicted_category="Task", predicted_due_at=today.isoformat())
        self.post(text="class next week", category="Schedule",
                  due_at=f"{today + timedelta(days=7):%Y-%m-%d}T09:00")
        self.assertIn(b"due today thing", self.client.get("/reminders").data)
        page = self.client.get(f"/schedule?week={today + timedelta(days=7)}").data
        self.assertIn(b"class next week", page)


class Migration(unittest.TestCase):
    """A database from before this change must upgrade in place without losing notes."""

    def test_old_database_gets_corrections_table(self):
        fd, path = tempfile.mkstemp(suffix=".db", dir=_tmp)
        os.close(fd)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("""CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
                          category TEXT NOT NULL, suggested TEXT, due_at TEXT,
                          status TEXT NOT NULL DEFAULT 'planned', created_at TEXT NOT NULL, done_at TEXT)""")
            db.execute("INSERT INTO entries (text, category, created_at) VALUES ('old note', 'Idea', '2025-01-01')")
        try:
            tekanote.DATABASE = path
            tekanote.init_db()
            tekanote.init_db()   # running twice is harmless
            with closing(sqlite3.connect(path)) as db, db:
                tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                columns = [r[1] for r in db.execute("PRAGMA table_info(suggestion_corrections)")]
                notes = db.execute("SELECT text, important FROM entries").fetchall()
            self.assertIn("suggestion_corrections", tables)
            for col in ["original_text", "predicted_category", "actual_category",
                        "predicted_due_at", "actual_due_at", "created_at"]:
                self.assertIn(col, columns)
            self.assertEqual(notes, [("old note", 0)])
        finally:
            os.remove(path)


if __name__ == "__main__":
    unittest.main()
