from dataclasses import dataclass, field


@dataclass(frozen=True)
class Item:
    sku: str
    price_cents: int
    qty: int = 1


@dataclass
class Order:
    items: list[Item] = field(default_factory=list)
