import os
import sys

# Appended, so the sources come after the standard library and what is installed: a saved file never
# takes a library's place.
sys.path.append(os.path.join(os.path.dirname(__file__), 'src'))
