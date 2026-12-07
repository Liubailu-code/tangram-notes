"""Recognize formats accepted by the voice capture endpoint."""

MAX_AUDIO_BYTES = 5 * 1024 * 1024


def audio_file_type(data: bytes) -> tuple[str, str] | None:
    if len(data) < 12:
        return None
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav", "audio/wav"
    if data.startswith(b"OggS\x00"):
        return "ogg", "audio/ogg"
    if data.startswith(b"ID3") or (data[0] == 0xFF and data[1] & 0xE0 == 0xE0):
        return "mp3", "audio/mpeg"
    return None
