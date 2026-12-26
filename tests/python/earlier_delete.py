"""Deletes a recording as versions up to v0.5.4 did, to make the leftovers that a scan still settles.

Those versions renamed each file in its folder, saved the list without the recording and then removed the files.
"""

import os

from meetings import leftovers


def delete_like_v0_5_4(manager, meeting_id):
    with manager._metadata_guard():
        meetings = manager._list_meetings_locked()
        meeting = next(item for item in meetings if item['id'] == meeting_id)
        leftovers.names_in_doubt(manager)
        others = [item for item in meetings if item['id'] != meeting_id]
        still_used = leftovers.references_by_name(others)
        renamed = []
        for _label, path in manager._meeting_file_references(meeting):
            if path.exists() and not leftovers.is_referenced(still_used, path):
                leftover = path.with_name(f'.{path.name}.deleting.{os.getpid()}')
                path.replace(leftover)
                renamed.append(leftover)
        manager._save_meetings_unlocked(others)
        for leftover in renamed:
            leftover.unlink()
