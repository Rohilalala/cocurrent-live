use shop::total;

#[test]
fn empty() {
    assert_eq!(total(&[]), 0);
}

#[test]
fn one() {
    assert_eq!(total(&[7]), 7);
}

#[test]
fn several() {
    assert_eq!(total(&[2, 3, 5]), 10);
}
