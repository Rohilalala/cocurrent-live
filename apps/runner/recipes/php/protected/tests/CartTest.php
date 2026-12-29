<?php
require_once __DIR__ . '/../src/cart.php';

final class CartTest extends PHPUnit\Framework\TestCase
{
    public function testEmpty(): void { $this->assertSame(0, total([])); }
    public function testOne(): void { $this->assertSame(7, total([7])); }
    public function testSeveral(): void { $this->assertSame(10, total([2, 3, 5])); }
}
