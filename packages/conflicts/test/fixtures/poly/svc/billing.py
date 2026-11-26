from .tax import rate


def total(amount: float) -> float:
    base = amount
    extra = base * rate()
    note = "sum"
    return base + extra
