# Started by the CadQuery Viewer extension as:  python -i cqv_bootstrap.py
# It connects back to VS Code and then leaves you in a normal interactive
# Python console whose namespace is the namespace of the last run program.
import sys as _sys
import os as _os

_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
import cqv_bridge as _cqv_bridge  # noqa: E402

_cqv_bridge.start()
del _sys, _os, _cqv_bridge
