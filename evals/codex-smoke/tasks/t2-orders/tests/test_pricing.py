from orders.coupons import parse_coupon
from orders.models import Item, Order
from orders.pricing import total


def order(*prices):
    return Order([Item(f"sku{i}", p) for i, p in enumerate(prices)])


def test_no_coupon():
    assert total(order(1500, 1000)) == 2700


def test_flat_coupon_below_minimum_is_ignored():
    assert total(order(1500), parse_coupon("FLAT500")) == 1620


def test_parse_coupon():
    assert parse_coupon(" save10 ").amount == 10
