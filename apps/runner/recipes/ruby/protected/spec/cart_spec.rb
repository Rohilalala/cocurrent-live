require_relative '../lib/cart'

RSpec.describe 'total' do
  it('is 0 for nothing') { expect(total([])).to eq(0) }
  it('is the one price') { expect(total([7])).to eq(7) }
  it('adds several') { expect(total([2, 3, 5])).to eq(10) }
end
