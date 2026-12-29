// `global::Xunit` in full: a type of the sources with a short name would come before xUnit's.
public class CartTest
{
    [global::Xunit.Fact] public void Empty() => global::Xunit.Assert.Equal(0, Cart.Total());
    [global::Xunit.Fact] public void One() => global::Xunit.Assert.Equal(7, Cart.Total(7));
    [global::Xunit.Fact] public void Several() => global::Xunit.Assert.Equal(10, Cart.Total(2, 3, 5));
}
