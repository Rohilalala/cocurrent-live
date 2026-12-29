using Xunit;

public class CartTest
{
    [Fact] public void Empty() => Assert.Equal(0, Cart.Total());
    [Fact] public void One() => Assert.Equal(7, Cart.Total(7));
    [Fact] public void Several() => Assert.Equal(10, Cart.Total(2, 3, 5));
}
