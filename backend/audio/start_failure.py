"""A start that failed for a cause the recorder knows.

The error message stays what it was. ``cause`` is one field more on the error that goes to the app, which
chooses its sentence by it. An app that does not know the field behaves as before.
"""

from __future__ import annotations


class StartFailure(RuntimeError):
    def __init__(self, cause: str, message: str) -> None:
        super().__init__(message)
        self.cause = cause


def cause_field(error: Exception) -> dict:
    """The extra field of the error message, or nothing when the cause is not known."""
    return {"cause": error.cause} if isinstance(error, StartFailure) else {}
