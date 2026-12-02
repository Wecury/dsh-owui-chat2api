# This file makes `test` a regular package on purpose.
#
# The suite is run as `python -m unittest discover -s test/python -t .`, so the
# modules are imported as `test.python.*`. CPython ships a stdlib package named
# `test`; when this directory is only a namespace package, discovery on Linux
# resolves `test.python` against the stdlib and fails with
# "No module named 'test.python'". A regular package here wins over the stdlib
# one because the working directory is first on sys.path.
