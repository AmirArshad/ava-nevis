"""Check that a WAV file really holds the audio bytes its header promises."""

from __future__ import annotations

import struct
from pathlib import Path


def verify_riff_wav_data_extent(path: Path, expected_data_bytes: int, file_size: int) -> bool:
    """Walk RIFF chunks and confirm the actual ``data`` payload covers ``expected_data_bytes``."""
    if file_size < 44 or expected_data_bytes < 0:
        return False
    try:
        with path.open('rb') as handle:
            riff = handle.read(12)
            if len(riff) < 12 or riff[:4] != b'RIFF' or riff[8:12] != b'WAVE':
                return False
            offset = 12
            chunks_seen = 0
            while offset + 8 <= file_size and chunks_seen < 1024:
                handle.seek(offset)
                chunk_hdr = handle.read(8)
                if len(chunk_hdr) < 8:
                    return False
                chunk_id, chunk_size = struct.unpack('<4sI', chunk_hdr)
                payload_offset = offset + 8
                if chunk_id == b'data':
                    available = file_size - payload_offset
                    # A program that crashed while it recorded leaves the length at 0.
                    if chunk_size == 0 and available > 0:
                        return False
                    return chunk_size >= expected_data_bytes and available >= expected_data_bytes
                next_offset = payload_offset + chunk_size + (chunk_size & 1)
                if next_offset <= offset or next_offset > file_size:
                    return False
                offset = next_offset
                chunks_seen += 1
    except OSError:
        return False
    return False
