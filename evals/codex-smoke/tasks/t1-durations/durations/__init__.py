def parse_duration(text: str) -> int:
    """Parse a duration such as "1h30m" or "90s" and return it in whole seconds.

    Rules:
    - Units are d (days), h (hours), m (minutes) and s (seconds), case-insensitive.
    - Units must appear in that order (d, h, m, s), each at most once.
    - Each number is a non-negative integer or decimal ("1.5h"); the result is rounded to the nearest second.
    - Surrounding whitespace is ignored; whitespace inside the duration is not allowed.
    - Anything else (empty text, unknown units, missing numbers, negative numbers) raises ValueError.
    """
    raise NotImplementedError
