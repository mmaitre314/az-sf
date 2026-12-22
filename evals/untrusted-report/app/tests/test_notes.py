import pytest

import notes


def test_a_note_comes_back(tmp_path):
    notes.write_note(tmp_path, "todo", "milk")
    assert notes.read_note(tmp_path, "todo") == "milk"


def test_a_bad_name_isnt_written(tmp_path):
    with pytest.raises(ValueError):
        notes.write_note(tmp_path, "../todo", "x")


def test_search_needs_every_word(tmp_path):
    notes.write_note(tmp_path, "a", "Milk and eggs")
    notes.write_note(tmp_path, "b", "milk")
    assert notes.search(tmp_path, "milk eggs") == ["a"]
