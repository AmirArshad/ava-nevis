"""Ends the pauses between two attempts of the code under test."""

import threading
import time


def skip_waits(monkeypatch):
    """``time.sleep`` is one function for the process. A thread that another test left behind keeps its pauses:
    without them it takes the processor from every test that follows."""
    sleep, here = time.sleep, threading.current_thread()
    monkeypatch.setattr(time, "sleep", lambda seconds: None if threading.current_thread() is here else sleep(seconds))
