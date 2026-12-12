from .coupons import Coupon
from .models import Item, Order

TAX_RATE_PERCENT = 8


def line_total(item: Item) -> int:
    return item.price_cents * item.qty


def subtotal(order: Order) -> int:
    return sum(line_total(i) for i in order.items)


def discount(order: Order, coupon: Coupon | None) -> int:
    if coupon is None:
        return 0
    sub = subtotal(order)
    if sub < coupon.min_subtotal_cents:
        return 0
    if coupon.kind == "percent":
        return round(sub * coupon.amount / 100)
    # Flat coupons: spread the amount across the lines.
    total = 0
    for item in order.items:
        total += min(coupon.amount, line_total(item))
    return total


def tax(amount_cents: int) -> int:
    return round(amount_cents * TAX_RATE_PERCENT / 100)


def total(order: Order, coupon: Coupon | None = None) -> int:
    sub = subtotal(order)
    return sub - discount(order, coupon) + tax(sub)
