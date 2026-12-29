import java.util.stream.IntStream;

class Cart {
    static int total(int... prices) {
        return IntStream.of(prices).sum();
    }
}
