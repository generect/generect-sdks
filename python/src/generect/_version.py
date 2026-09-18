"""The published version, in one place.

Both the package and the User-Agent read it here, and `tests/test_client.py`
fails if it disagrees with pyproject.toml — which is what let the User-Agent go
on claiming 0.1.1 after the package moved.
"""

__version__ = "0.1.1"
