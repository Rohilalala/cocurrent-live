#include <gtest/gtest.h>
#include "cart.h"

TEST(Total, Empty) { EXPECT_EQ(total({}), 0); }
TEST(Total, One) { EXPECT_EQ(total({7}), 7); }
TEST(Total, Several) { EXPECT_EQ(total({2, 3, 5}), 10); }
