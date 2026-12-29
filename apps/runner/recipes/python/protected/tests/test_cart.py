from cart import total


def test_empty():
    assert total([]) == 0


def test_one():
    assert total([7]) == 7


def test_several():
    assert total([2, 3, 5]) == 10
