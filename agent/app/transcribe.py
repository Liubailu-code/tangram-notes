import sys

import av
import numpy as np
from faster_whisper import WhisperModel


def audio_samples(path, limit):
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    output = np.empty(limit * 16000, dtype=np.int16)
    end = 0
    with av.open(path, format="mov") as container:
        for frame in container.decode(audio=0):
            for converted in resampler.resample(frame):
                samples = converted.to_ndarray().reshape(-1)
                size = min(len(samples), len(output) - end)
                output[end:end + size] = samples[:size]
                end += size
                if end == len(output):
                    return output.astype(np.float32) / 32768
    return output[:end].astype(np.float32) / 32768


if __name__ == "__main__":
    path, size, limit = sys.argv[1:]
    clips = audio_samples(path, int(limit))
    model = WhisperModel(size, device="cpu", compute_type="int8", cpu_threads=2, download_root="/models")
    segments, _ = model.transcribe(clips, beam_size=1, vad_filter=True)
    length = 0
    for segment in segments:
        print(segment.text)
        length += len(segment.text)
        if length >= 24000:
            break
