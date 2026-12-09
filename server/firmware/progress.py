# SPDX-License-Identifier: AGPL-3.0-only

"""Progress of a build or flash, for the GUI's progress bar.

The firmware code calls report(label, fraction) as it goes; the GUI sets a
sink (one firmware job runs at a time). Parts of a longer job run inside
part(lo, hi), which maps their 0..1 onto that slice of the whole bar.
Without a sink (the command line tools) nothing happens.

    with progress.part(0, 0.5):   # the build: first half of the bar
        ...report("downloading", 0.3)   -> bar at 15 %
    report("waiting", None)       # no fraction: still busy, bar stays put

A label can have a code and its values too (code="progress_uploading",
host=...), so the page can say it in the user's language.
"""
import contextlib
import threading

_lock = threading.Lock()
_sink = None
_ranges = [(0.0, 1.0)]
_value = 0.0


def set_sink(fn):
    """fn(label, value 0..1, busy, code, params) gets every report; None turns it off."""
    global _sink, _ranges, _value
    with _lock:
        _sink, _ranges, _value = fn, [(0.0, 1.0)], 0.0


def report(label, fraction=None, code=None, **params):
    """fraction 0..1 of the current part, or None: busy, no way to tell how far."""
    global _value
    with _lock:
        lo, hi = _ranges[-1]
        if fraction is not None:
            _value = max(_value, lo + (hi - lo) * max(0.0, min(1.0, fraction)))
        else:
            _value = max(_value, lo)
        sink, value = _sink, _value
    if sink:
        sink(label, value, fraction is None, code, params)


@contextlib.contextmanager
def part(lo, hi):
    """Run a piece of the job in the lo..hi slice of the current part."""
    with _lock:
        plo, phi = _ranges[-1]
        _ranges.append((plo + (phi - plo) * lo, plo + (phi - plo) * hi))
    try:
        yield
    finally:
        with _lock:
            _ranges.pop()
