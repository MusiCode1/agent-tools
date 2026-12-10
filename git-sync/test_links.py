"""Link rewriting for moved and deleted notes. No repository is needed."""
import unittest
from urllib.parse import quote

from links import Tree, relink, relink_bytes

MOVES = {"library/a.md": "library/sub/a.md"}
TREE = Tree(["library/sub/a.md", "library/b.md", "library/index.md", "agents/tasks/log.md", "wiki/home.md"])


def run(name, text, moves=MOVES, tree=TREE, **kwargs):
    return relink(name, text, moves, tree, **kwargs)[0]


class RelinkTest(unittest.TestCase):
    def test_links_to_the_moved_note_follow_it_from_any_folder(self):
        self.assertEqual(run("library/index.md", "[a](a.md)\n"), "[a](sub/a.md)\n")
        self.assertEqual(run("agents/tasks/log.md", "[a](../../library/a.md)\n"), "[a](../../library/sub/a.md)\n")
        self.assertEqual(run("library/index.md", "![pic](a.md \"title\") and [h](a.md#part)\n"),
                         "![pic](sub/a.md \"title\") and [h](sub/a.md#part)\n")

    def test_a_second_run_changes_nothing(self):
        once = run("library/index.md", "[a](a.md) [b](b.md)\n")
        self.assertEqual(run("library/index.md", once), once)
        moved = run("library/sub/a.md", "[b](b.md)\n", origin="library/a.md")
        self.assertEqual(moved, "[b](../b.md)\n")
        self.assertEqual(run("library/sub/a.md", moved, origin="library/a.md"), moved)

    def test_links_inside_the_moved_note_keep_their_targets(self):
        self.assertEqual(run("library/sub/a.md", "[b](b.md) [web](https://x.invalid/b.md) [top](#top)\n",
                             origin="library/a.md"),
                         "[b](../b.md) [web](https://x.invalid/b.md) [top](#top)\n")

    def test_obsidian_shortest_path_and_path_from_the_root(self):
        name = "סיכום פגישה — Example.md"
        moves = {"library/פרויקטים/" + name: "library/פרויקטים/נושאים/" + name}
        tree = Tree(["library/פרויקטים/נושאים/" + name, "agents/tasks/תחזוקה/walkthrough.md"])
        page = "agents/tasks/תחזוקה/walkthrough.md"
        expected = "[x](../../../library/" + quote("פרויקטים/נושאים/" + name) + ")\n"
        self.assertEqual(run(page, f"[x]({name.replace(' ', '%20')})\n", moves, tree), expected)
        self.assertEqual(run(page, f"[x](library/פרויקטים/נושאים/{quote(name)})\n", moves, tree), expected)
        old = "[x](../../../library/%D7%A4%D7%A8%D7%95%D7%99%D7%A7%D7%98%D7%99%D7%9D/" + quote(name) + ")\n"
        self.assertEqual(run(page, old, moves, tree), expected)

    def test_a_bare_name_shared_by_two_moved_notes_is_left_alone(self):
        moves = {"library/x/a.md": "library/y/a.md", "library/p/a.md": "library/q/a.md"}
        tree = Tree(["library/y/a.md", "library/q/a.md", "library/index.md"])
        self.assertEqual(run("library/index.md", "[a](a.md)\n", moves, tree), "[a](a.md)\n")

    def test_code_is_not_rewritten(self):
        text = "`[a](a.md)` [a](a.md)\n```\n[a](a.md)\n```\n~~~\n[a](a.md)\n~~~\n"
        self.assertEqual(run("library/index.md", text),
                         "`[a](a.md)` [a](sub/a.md)\n```\n[a](a.md)\n```\n~~~\n[a](a.md)\n~~~\n")

    def test_angle_brackets_crlf_and_what_already_resolves(self):
        self.assertEqual(run("library/index.md", "[a](<a.md>)\r\n[b](b.md)\r\n[w](../wiki/home.md)\r\n"),
                         "[a](<sub/a.md>)\r\n[b](b.md)\r\n[w](../wiki/home.md)\r\n")

    def test_links_to_a_deleted_note_are_reported_not_changed(self):
        text, broken = relink("library/index.md", "[gone](gone.md) [b](b.md)\n", {}, TREE,
                              deleted=frozenset({"library/gone.md"}))
        self.assertEqual((text, broken), ("[gone](gone.md) [b](b.md)\n", ["gone.md"]))

    def test_wiki_links_and_text_that_is_not_utf8_stay(self):
        self.assertEqual(run("library/index.md", "[[a]] [[library/a]]\n"), "[[a]] [[library/a]]\n")
        self.assertEqual(relink_bytes("library/index.md", b"[a](a.md)\xff", MOVES, TREE), (b"[a](a.md)\xff", []))


if __name__ == "__main__":
    unittest.main()
