import pytest
from durations import parse_duration

@pytest.mark.parametrize("text,expected", [
    ("90s", 90), ("1h30m", 5400), ("2h", 7200), ("1d2h3m4s", 93784),
    ("  15m ", 900), ("1.5h", 5400), ("0s", 0), ("1H", 3600), ("2D", 172800), ("0.5s", 0), ("1.5s", 2),
])
def test_valid(text, expected):
    assert parse_duration(text) == expected

@pytest.mark.parametrize("text", ["", "   ", "abc", "1x", "-5m", "1h1h", "1m1h", "h", "1 h", "1h 30m", "1..5h", "5"])
def test_invalid(text):
    with pytest.raises(ValueError):
        parse_duration(text)
