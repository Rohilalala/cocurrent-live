import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class CartTest {
    @Test void empty() { assertEquals(0, Cart.total()); }
    @Test void one() { assertEquals(7, Cart.total(7)); }
    @Test void several() { assertEquals(10, Cart.total(2, 3, 5)); }
}
