"""Check long-form window coverage with generated source samples. No model or network."""
from pathlib import Path
import runpy
import time
from unittest.mock import patch

def check_lengths():
    api = runpy.run_path(str(Path(__file__).resolve().parent / 'transcript-qa.py'))['processor']()
    import numpy as np
    rate = api['RATE']
    class TimedSamples:
        def __init__(self, seconds):
            self.cursor, self.total = 0, seconds * rate + 13
        def getnframes(self):
            return self.total
        def setpos(self, pos):
            assert 0 <= pos <= self.total
            self.cursor = pos
        def readframes(self, count):
            assert 0 < count <= 30 * rate
            assert self.cursor + count <= self.total
            initial = self.cursor
            self.cursor += count
            # A deterministic ramp exposes missing or duplicated boundary samples.
            return np.arange(initial, self.cursor, dtype=np.int64).astype('<i2').tobytes()
    for seconds in (2 * 3600, 3 * 3600, 4 * 3600 - 1):
        started = time.monotonic()
        source = TimedSamples(seconds)
        reached = windows = maximum = 0
        for offset, samples in api['speech_windows'](source):
            assert round(offset * rate) == reached
            assert 0 < len(samples) <= rate * 600
            for pos in (0, len(samples)//2, len(samples)-1):
                expected = ((reached + pos + 32768) % 65536 - 32768) / 32768
                assert samples[pos] == expected
            maximum = max(maximum, len(samples))
            reached += len(samples)
            windows += 1
            del samples
        assert reached == source.total
        print(f"{seconds} s + 13 samples · {windows} windows · {reached} frames · max {maximum/rate:.2f} s · {time.monotonic()-started:.2f} s")
    with patch("ctypes.CDLL", side_effect=OSError):
        try:
            api["load_cuda_blas"](offline=True)
        except ValueError as error:
            assert "No offline installation" in str(error)
        else:
            raise AssertionError("Unexpected network fallback")
if __name__ == "__main__":
    check_lengths()
