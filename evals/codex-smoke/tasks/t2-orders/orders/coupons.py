from dataclasses import dataclass


@dataclass(frozen=True)
class Coupon:
    kind: str  # "percent" or "flat"
    amount: int  # percent (0-100) for "percent", cents for "flat"
    min_subtotal_cents: int = 0


def parse_coupon(code: str) -> Coupon:
    code = code.strip().upper()
    if code.startswith("SAVE"):
        return Coupon("percent", int(code[4:]))
    if code.startswith("FLAT"):
        return Coupon("flat", int(code[4:]), min_subtotal_cents=2000)
    raise ValueError(f"unknown coupon {code!r}")
