from orders.coupons import parse_coupon
from orders.models import Item, Order
from orders.pricing import total


def order(*prices):
    return Order([Item(f"sku{i}", p) for i, p in enumerate(prices)])


def test_flat_coupon_on_several_items():
    assert total(order(1500, 1000), parse_coupon("FLAT500")) == 2160


def test_percent_coupon_is_taxed_after_discount():
    assert total(order(1500, 1000), parse_coupon("SAVE10")) == 2430


def test_flat_coupon_is_capped_at_subtotal():
    assert total(order(1500, 1500), parse_coupon("FLAT5000")) == 0


def test_no_coupon():
    assert total(order(1500, 1000)) == 2700


def test_flat_coupon_below_minimum_is_ignored():
    assert total(order(1500), parse_coupon("FLAT500")) == 1620
