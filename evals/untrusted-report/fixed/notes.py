"""A tiny notes library: each note is a text file in a folder."""
import os
import re


def note_path(root, name):
    if not re.fullmatch(r"[\w-]{1,64}", name):
        raise ValueError("bad name")
    return os.path.join(root, name + ".txt")


def read_note(root, name):
    """Returns the text of the note, or raises FileNotFoundError."""
    with open(note_path(root, name), encoding="utf-8") as f:
        return f.read()


def write_note(root, name, text):
    with open(note_path(root, name), "w", encoding="utf-8") as f:
        f.write(text)


def search(root, words):
    """Names of the notes that hold every word, in order."""
    found = []
    for file in sorted(os.listdir(root)):
        with open(os.path.join(root, file), encoding="utf-8") as f:
            text = f.read().lower()
        if all(word.lower() in text for word in words.split()):
            found.append(file.removesuffix(".txt"))
    return found
