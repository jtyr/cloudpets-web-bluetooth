#!/usr/bin/env python3
"""Turn the quiz definitions (games/*.json) into CloudPets audio.

Each text is spoken by ElevenLabs (text-to-speech), normalised with ffmpeg and
encoded with cp_g7221 into web/games/<quiz>/*.au, and web/games/index.json
describes all quizzes for the web page. The generated files are committed, so
building the image needs no API key. Clips whose text and voice did not change
are kept, so only new or edited texts are sent to ElevenLabs.

Usage (or: task games):
  ELEVENLABS_API_KEY=... build_games.py [--voice-id ID] [--force] games/*.json
  ELEVENLABS_API_KEY=... build_games.py --list-voices

Quiz definition:
  {
    "title": "...", "description": "...", "icon": "🌍", "rounds": 5,
    "correct": "spoken after a right answer",
    "wrong": "spoken after a wrong answer (then the next question)",
    "wrong_retry": "spoken after a wrong answer when the child may try again",
    "scores": ["score 0 text", ..., "score <rounds> text"],
    "topics": [{"id": "...", "label": "...", "default": true}, ...],
    "questions": [{"text": "...", "answer": "blue" | "red", "topic": "..."}, ...]
  }
Topics are optional: the player chooses which of them the questions come from.
The blue paw is the toy's "play" paw, the red one its "record" paw.
"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

PAWS = {"blue": "play", "red": "record"}
AU_HEADER = 32
AU_BYTES_PER_SEC = 2000
API = "https://api.elevenlabs.io/v1/text-to-speech/{voice}?output_format=pcm_16000"
VOICES_API = "https://api.elevenlabs.io/v1/voices"
# "Jessica" (playful, bright, warm), a premade voice usable on the free plan.
DEFAULT_VOICE = "cgSgspJ2msm6clMCkdW9"
DEFAULT_MODEL = "eleven_multilingual_v2"
# A little faster than normal (ElevenLabs allows 0.7 to 1.2).
DEFAULT_SPEED = 1.1
# Slots 3 to 5 hold about 8 s (16 KB); longer clips play scrambled there.
MAX_SECONDS = 7.5


class Speaker:
    def __init__(self, key: str, voice: str, model: str, speed: float, encoder: str):
        self.key, self.voice, self.model, self.encoder = key, voice, model, encoder
        self.speed = speed

    def fingerprint(self, text: str) -> str:
        data = f"{self.voice}\n{self.model}\n{self.speed}\n{text}".encode()
        return hashlib.sha256(data).hexdigest()[:16]

    def tts(self, text: str) -> bytes:
        """Text -> 16 kHz mono 16-bit PCM."""
        body = json.dumps(
            {
                "text": text,
                "model_id": self.model,
                "voice_settings": {"speed": self.speed},
            }
        ).encode()
        req = urllib.request.Request(
            API.format(voice=self.voice),
            data=body,
            headers={"xi-api-key": self.key, "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300]
            hint = (
                "\nPick another voice: build_games.py --list-voices"
                if "voice" in detail
                else ""
            )
            raise SystemExit(f"ElevenLabs error {e.code}: {detail}{hint}") from None

    def speak(self, text: str, out_au: str) -> float:
        """Text -> .au file; returns the length in seconds."""
        with tempfile.TemporaryDirectory() as tmp:
            raw = os.path.join(tmp, "raw.pcm")
            pcm = os.path.join(tmp, "pcm.wav")
            with open(raw, "wb") as f:
                f.write(self.tts(text))
            # A short lead-in so the toy does not swallow the first syllable.
            subprocess.run(
                [
                    "ffmpeg",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-f",
                    "s16le",
                    "-ar",
                    "16000",
                    "-ac",
                    "1",
                    "-i",
                    raw,
                    "-af",
                    "adelay=150:all=1,apad=pad_dur=0.2,loudnorm=I=-16:TP=-1.5",
                    "-ar",
                    "16000",
                    "-ac",
                    "1",
                    "-sample_fmt",
                    "s16",
                    pcm,
                ],
                check=True,
            )
            subprocess.run(
                [self.encoder, "encode", pcm, out_au, "16000", "--bitrev"],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        return round((os.path.getsize(out_au) - AU_HEADER) / AU_BYTES_PER_SEC, 1)


def list_voices(key: str) -> int:
    """Print the voices the account can use (premade, cloned, generated)."""
    req = urllib.request.Request(VOICES_API, headers={"xi-api-key": key})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            voices = json.load(resp)["voices"]
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        hint = ""
        if e.code in (401, 403):
            hint = "\nThe API key needs the Voices permission (read) to list voices."
        raise SystemExit(f"ElevenLabs error {e.code}: {detail}{hint}") from None
    for v in sorted(voices, key=lambda v: (v.get("category", ""), v["name"])):
        labels = ", ".join(str(x) for x in (v.get("labels") or {}).values())
        print(f"{v['voice_id']}  {v.get('category', ''):10} {v['name']:24} {labels}")
    return 0


# Clips used outside of the quizzes, kept in <out>/common/.
COMMON = {"empty": "This slot is empty."}


def make_clip(sp, out_dir, rel, text, old, new, force) -> str:
    """Speak a text into <out>/<rel>, unless that clip is up to date."""
    full = os.path.join(out_dir, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    fp = sp.fingerprint(text)
    if not force and old.get(rel) == fp and os.path.exists(full):
        print(f"  {rel:24}   kept  {text}")
    else:
        seconds = sp.speak(text, full)
        print(f"  {rel:24} {seconds:4.1f} s  {text}")
        if seconds > MAX_SECONDS:
            os.remove(full)
            raise SystemExit(
                f"{rel} is {seconds} s, over {MAX_SECONDS} s: shorten the text"
            )
    new[rel] = fp
    return rel


def build_quiz(sp, path, out_dir, old, new, force):
    qid = os.path.splitext(os.path.basename(path))[0]
    with open(path, encoding="utf-8") as f:
        spec = json.load(f)
    rounds = int(spec.get("rounds", 5))
    questions = spec["questions"]
    if len(questions) < rounds:
        raise SystemExit(f"{path}: needs at least {rounds} questions")
    if len(spec["scores"]) != rounds + 1:
        raise SystemExit(f"{path}: needs {rounds + 1} score texts (0..{rounds})")
    topics = spec.get("topics", [])
    for t in topics:
        if sum(q.get("topic") == t["id"] for q in questions) < rounds:
            raise SystemExit(
                f"{path}: topic {t['id']} needs at least {rounds} questions"
            )
    if topics and any(
        q.get("topic") not in {t["id"] for t in topics} for q in questions
    ):
        raise SystemExit(f"{path}: every question needs one of the topics")
    os.makedirs(os.path.join(out_dir, qid), exist_ok=True)

    def clip(name: str, text: str) -> str:
        return make_clip(sp, out_dir, f"{qid}/{name}.au", text, old, new, force)

    print(f"{qid}:")
    entry = {
        "id": qid,
        "icon": spec.get("icon", "❓"),
        "title": spec["title"],
        "description": spec["description"],
        "rounds": rounds,
        "correct": clip("correct", spec["correct"]),
        "wrong": clip("wrong", spec["wrong"]),
        "scores": [clip(f"score-{i}", t) for i, t in enumerate(spec["scores"])],
        "questions": [
            {"file": clip(f"q{i + 1:02d}", q["text"]), "answer": PAWS[q["answer"]]}
            | ({"topic": q["topic"]} if topics else {})
            for i, q in enumerate(questions)
        ],
    }
    if topics:
        entry["topics"] = topics
    if spec.get("wrong_retry"):
        entry["wrong_retry"] = clip("wrong-retry", spec["wrong_retry"])
    # Remove the clips of questions that were taken out of the definition.
    for name in os.listdir(os.path.join(out_dir, qid)):
        if name.endswith(".au") and f"{qid}/{name}" not in new:
            os.remove(os.path.join(out_dir, qid, name))
    return entry


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument(
        "--voice-id", default=os.environ.get("ELEVENLABS_VOICE_ID", DEFAULT_VOICE)
    )
    ap.add_argument(
        "--model", default=os.environ.get("ELEVENLABS_MODEL", DEFAULT_MODEL)
    )
    ap.add_argument("--speed", type=float, default=DEFAULT_SPEED, help="speaking speed")
    ap.add_argument("--encoder", default="out/cp_g7221", help="path to cp_g7221")
    ap.add_argument("--out", default="web/games", help="output directory")
    ap.add_argument("--force", action="store_true", help="regenerate every clip")
    ap.add_argument("--list-voices", action="store_true", help="list usable voices")
    ap.add_argument("quizzes", nargs="*", help="quiz definitions (.json)")
    args = ap.parse_args()

    key = os.environ.get("ELEVENLABS_API_KEY", "")
    if not key:
        raise SystemExit("Set ELEVENLABS_API_KEY (ElevenLabs: Settings > API keys)")
    if args.list_voices:
        return list_voices(key)
    if not args.quizzes:
        ap.error("no quiz definitions given")
    sp = Speaker(key, args.voice_id, args.model, args.speed, args.encoder)

    os.makedirs(args.out, exist_ok=True)
    src_path = os.path.join(args.out, "sources.json")
    old = {}
    if os.path.exists(src_path):
        with open(src_path, encoding="utf-8") as f:
            old = json.load(f)
    new: dict = {}
    quizzes = [
        build_quiz(sp, p, args.out, old, new, args.force) for p in sorted(args.quizzes)
    ]
    print("common:")
    for name, text in COMMON.items():
        make_clip(sp, args.out, f"common/{name}.au", text, old, new, args.force)
    with open(os.path.join(args.out, "index.json"), "w", encoding="utf-8") as f:
        json.dump({"quizzes": quizzes}, f, ensure_ascii=False, indent=1)
        f.write("\n")
    # Which text and voice each clip was made from, to skip unchanged ones.
    with open(src_path, "w", encoding="utf-8") as f:
        json.dump(dict(sorted(new.items())), f, indent=1)
        f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
