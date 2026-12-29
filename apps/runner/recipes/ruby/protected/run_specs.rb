# The operator's runner. RSpec puts lib/ first on the load path, where a saved file would take any
# library's place. So RSpec's gems are activated first and lib/ is put last, which RSpec leaves as it is.
%w[rspec-core rspec-expectations rspec-mocks rspec-support diff-lcs rspec_junit_formatter].each { |name| gem name }
require 'rspec/core'
require 'rspec_junit_formatter'
$LOAD_PATH.push(File.join(__dir__, 'lib'))
exit RSpec::Core::Runner.run(ARGV)
