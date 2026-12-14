"""Offline Studio notebook round-trip, validation and transcription benchmark.

This development-only tool imports one named, version-controlled processor cell.
No notebook or code is read from a selected recording or an audio package.
Only a pre-cached model can run here. Results go to an explicit directory.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
import uuid
import wave
import zipfile

NOTEBOOK = Path(__file__).resolve().parents[1] / "client/public/studio-transcribe.ipynb"
RATE = 16000
PART = 600 * RATE


def processor():
    notebook = json.loads(NOTEBOOK.read_text(encoding="utf-8"))
    cell, = [c for c in notebook["cells"] if c["id"] == "processor" and c["cell_type"] == "code"]
    namespace = {"__name__": "studio_notebook_processor"}
    exec(compile("".join(cell["source"]), str(NOTEBOOK), "exec"), namespace)
    return namespace


def words(text):
    return re.findall(r"[^\W_]+", unicodedata.normalize("NFC", text).casefold(), re.UNICODE)


def word_distance(reference, hypothesis):
    """Exact unit-cost Levenshtein distance using Myers bit vectors."""
    if not reference:
        return len(hypothesis)
    masks = {}
    for position, token in enumerate(reference):
        masks[token] = masks.get(token, 0) | (1 << position)
    high_bit = 1 << (len(reference) - 1)
    positive, negative, distance = -1, 0, len(reference)
    for token in hypothesis:
        match = masks.get(token, 0)
        x = match | negative
        y = (((match & positive) + positive) ^ positive) | match
        plus = negative | ~(y | positive)
        minus = positive & y
        distance += bool(plus & high_bit) - bool(minus & high_bit)
        plus = (plus << 1) | 1
        positive = (minus << 1) | ~(x | plus)
        negative = plus & x
    return distance


def write_wav(target, frames):
    with wave.open(str(target), "wb") as output:
        output.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        output.writeframes(frames)


def prepare(directory, args, minutes):
    """Tile complete speech passages, padding the last one with digital silence."""
    with wave.open(str(args.source), "rb") as source:
        if source.getparams()[:3] != (1, 2, RATE) or not 0 < source.getnframes() <= RATE * 300:
            raise ValueError("Use a mono 16 kHz PCM16 WAV passage up to five minutes long.")
        data = source.readframes(source.getnframes())
        if len(data) != source.getnframes() * 2:
            raise ValueError("Truncated fixture")
    total = minutes * 60 * RATE
    gap = min(RATE, total - len(data) // 2)
    unit = data + bytes(gap * 2)
    repeats = (total * 2) // len(unit)
    reference = words(args.reference.read_text(encoding="utf-8")) * repeats
    if not reference or len(reference) > 100_000:
        raise ValueError("Use a matching UTF-8 reference containing speech.")
    info = dict(format="studio-audio-v1", job=str(uuid.uuid4()), model=args.model,
                language=args.language, task="transcribe", hardware=args.hardware, detectSilence=False,
                vocabulary="", parts=[])
    package = directory / "benchmark.zip"
    with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_STORED) as output:
        for first in range(0, total, PART):
            count = min(total - first, PART)
            offset = first * 2 % len(unit)
            needed = max(0, min(count * 2, len(unit) * repeats - first * 2))
            chunk = (unit * (2 + needed // len(unit)))[offset:offset + needed].ljust(count * 2, b"\0")
            name = "audio-" + str(len(info["parts"])) + ".wav"
            write_wav(directory / name, chunk)
            audio = (directory / name).read_bytes()
            info["parts"].append(dict(name=name, frames=count, sha256=hashlib.sha256(audio).hexdigest()))
            output.writestr(name, audio)
        output.writestr("manifest.json", json.dumps(info))
    return package, reference, hashlib.sha256(data).hexdigest(), repeats


def cpu_name():
    if sys.platform == "darwin":
        return subprocess.check_output(["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip()
    if Path("/proc/cpuinfo").is_file():
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return line.partition(":")[2].strip()
    return platform.processor() or platform.machine()


def process_peak_mib():
    """Peak resident memory of this process including model and fixture setup."""
    if sys.platform not in ("darwin", "linux"):
        return None
    import resource
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak / (1024 ** 2 if sys.platform == "darwin" else 1024)


def run(args, minutes=None):
    harness_start = time.monotonic()
    with tempfile.TemporaryDirectory(dir=args.output_dir, prefix="scratch-") as work:
        directory = Path(work)
        if minutes:
            package, reference, source_hash, repeats = prepare(directory, args, minutes)
        else:
            package = args.package
        started = time.monotonic()
        api = processor()
        import ctranslate2
        import faster_whisper
        initialized = time.monotonic()
        source = directory / "speech.wav"
        settings, digest, duration = api["unpack"](package, source)
        if settings["hardware"] != "CPU" and not args.confirm_gpu:
            raise ValueError("GPU work requires explicit approval. Use a CPU package instead.")
        unpacked = time.monotonic()
        result = api["recognize"](source, settings, digest, duration, model_cache=str(args.model_cache),
                                  cpu_threads=args.threads, offline=True)
        recognized = time.monotonic()
        encoded = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        if len(encoded) > 12 * 1024 ** 2:
            raise ValueError("Result exceeds the Studio import limit.")
        if not minutes:
            with (args.output_dir / "studio-words.json").open("xb") as destination:
                destination.write(encoded)
            print(json.dumps(dict(model=settings["model"], words=len(result["words"]), seconds=duration,
                                  metrics=result["metrics"]), ensure_ascii=False))
            return
        elapsed = time.monotonic() - started
        peak_mib = process_peak_mib()
        scoring_start = time.monotonic()
        hypothesis = words(" ".join(w["word"] for w in result["words"]))
        errors = word_distance(reference, hypothesis)
        metrics = result["metrics"]
        evidence = dict(
            sourcePcmSha256=source_hash, repeatedPassages=repeats, audioSeconds=duration,
            model=result["model"], precision=metrics["precision"], device=result["device"],
            hardware=cpu_name() if result["device"] == "cpu" else metrics["hardware"],
            threads=args.threads, system=platform.system(), arch=platform.machine(), python=platform.python_version(),
            fasterWhisper=faster_whisper.__version__, ctranslate2=ctranslate2.__version__,
            initializationSeconds=initialized - started, localValidationSeconds=unpacked - initialized,
            modelLoadSeconds=metrics["loadSeconds"], processingSeconds=metrics["inferenceSeconds"],
            serializationSeconds=elapsed - (recognized - started), totalSeconds=elapsed,
            realTimeFactor=elapsed / duration, transferSeconds=0, networkBytes=0, packageBytes=package.stat().st_size,
            outputBytes=len(encoded), processPeakMiB=peak_mib, fixtureSeconds=started - harness_start,
            scoringSeconds=time.monotonic() - scoring_start, harnessSeconds=time.monotonic() - harness_start,
            computeUnits=None, gpuMemoryMiB=None, returnedWords=len(result["words"]),
            referenceTokens=len(reference), hypothesisTokens=len(hypothesis), wordEdits=errors, wer=errors / len(reference),
            language=settings["language"], detectedLanguage=result["language"],
            flaggedWords=sum(w["confidence"] < .6 for w in result["words"]),
            timingEnd=result["words"][-1]["end"],
        )
        name = f'{args.model}-{args.language}-{minutes}m-{args.hardware}.json'
        with (args.output_dir / name).open("x", encoding="utf-8") as out:
            json.dump(evidence, out, allow_nan=False, indent=2)
            out.write("\n")
        print(json.dumps(evidence), flush=True)


def validate():
    import itertools
    sequences = [s for n in range(4) for s in itertools.product(("a", "b"), repeat=n)]
    for source in sequences:
        for target in sequences:
            costs = list(range(len(target) + 1))
            for i, a in enumerate(source):
                old, costs = costs, [i + 1]
                for j, b in enumerate(target):
                    costs.append(min(old[j + 1] + 1, costs[j] + 1, old[j] + (a != b)))
            assert word_distance(source, target) == costs[-1]
    api = processor()
    with tempfile.TemporaryDirectory(prefix="studio-validation-") as root:
        directory = Path(root)
        file = directory / "source.wav"
        write_wav(file, bytes(8000))
        audio = file.read_bytes()
        part = dict(name="audio-0.wav", frames=4000, sha256=hashlib.sha256(audio).hexdigest())
        manifest = dict(format="studio-audio-v1", job=str(uuid.uuid4()), model="tiny", hardware="CPU",
                        language="auto", task="transcribe", detectSilence=False, parts=[part], vocabulary="")
        def check(**change):
            package = directory / "test.zip"
            with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_STORED) as archive:
                archive.writestr("audio-0.wav", audio)
                archive.writestr("manifest.json", json.dumps({**manifest, **change}))
            return api["unpack"](package, directory / "decoded.wav")
        assert check()[2] == .25
        assert process_peak_mib() is None or process_peak_mib() > 0
        for patch in [dict(model="../other"), dict(parts=[{**part, "sha256": "a" * 64}]),
                      dict(parts=[{**part, "name": "../input.wav"}]), dict(detectSilence=1),
                      dict(hardware="auto"), dict(language="unknown"), dict(task="run")]:
            try:
                check(**patch)
            except ValueError:
                continue
            raise AssertionError("Invalid manifest accepted")
        import types
        from unittest.mock import patch
        with patch.dict(sys.modules, {"ctranslate2": types.SimpleNamespace(get_cuda_device_count=lambda: 0)}):
            try:
                api["available_device"]({"hardware": "L4"})
            except ValueError as error:
                assert "No CUDA" in str(error)
            else:
                raise AssertionError("Unavailable GPU accepted")
    print("Passed notebook manifest and device checks and 225 word-distance comparisons.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    modes.add_parser("validate")
    process = modes.add_parser("process")
    process.add_argument("--package", type=Path, required=True)
    benchmark = modes.add_parser("benchmark")
    benchmark.add_argument("--minutes", type=int, choices=[5, 30, 60], required=True)
    benchmark.add_argument("--source", type=Path, required=True)
    benchmark.add_argument("--reference", type=Path, required=True)
    benchmark.add_argument("--model", choices=["tiny", "base", "small"], default="tiny")
    benchmark.add_argument("--language", choices=["auto", "en", "tl"], default="en")
    benchmark.add_argument("--hardware", choices=["CPU", "L4", "T4", "A100", "G4"], default="CPU")
    for mode in (process, benchmark):
        mode.add_argument("--output-dir", type=Path, required=True)
        mode.add_argument("--model-cache", type=Path, required=True)
        mode.add_argument("--threads", type=int, choices=range(1, 9), default=2)
        mode.add_argument("--confirm-gpu", action="store_true", help="Only after owner approval for this hardware and job")
    args = parser.parse_args()
    if args.mode == "validate":
        validate()
        return
    args.output_dir.mkdir(exist_ok=True, parents=True)
    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    run(args, getattr(args, "minutes", None))


if __name__ == "__main__":
    main()
