package cart_test

import (
	"testing"

	"shop/cart"
)

func check(t *testing.T, want int, prices ...int) {
	if got := cart.Total(prices); got != want {
		t.Errorf("Total(%v) = %d, want %d", prices, got, want)
	}
}

func TestEmpty(t *testing.T)   { check(t, 0) }
func TestOne(t *testing.T)     { check(t, 7, 7) }
func TestSeveral(t *testing.T) { check(t, 10, 2, 3, 5) }
