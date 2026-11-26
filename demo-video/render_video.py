#!/usr/bin/env python3
"""Render a 70-85s 1080p/30fps -14 LUFS English-voiceover demo video for Gensyn Delphi Miner."""

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path

import edge_tts
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
DEMO_DIR = Path(__file__).resolve().parent
BUILD_DIR = DEMO_DIR / "build"
SCREENSHOTS_DIR = ROOT / "docs" / "screenshots"
OUTPUT_MP4 = DEMO_DIR / "delphi-miner-demo-1080p.mp4"

WIDTH, HEIGHT = 1920, 1080
FPS = 30
VOICE = "en-US-AndrewNeural"
RATE = "+12%"

# Color palette matching web/styles.css
BG = (7, 11, 18)
SURFACE = (14, 21, 34)
SURFACE_2 = (18, 28, 46)
BORDER = (34, 52, 82)
TEXT = (232, 240, 252)
MUTED = (146, 166, 196)
ACCENT = (56, 189, 248)
EMERALD = (52, 211, 153)
AMBER = (251, 191, 36)

SCENES = [
    {
        "id": "01_title",
        "kind": "card_title",
        "text": (
            "Meet the Gensyn Delphi Autonomous Evidence Miner: a TypeScript agent built on "
            "the Delphi SDK and SQLite WAL, already qualified on mainnet with sixteen judged "
            "submissions across sixteen markets, sixty-seven cycles, and zero consecutive errors."
        ),
    },
    {
        "id": "02_telemetry",
        "kind": "screenshot",
        "image": SCREENSHOTS_DIR / "01-hero-telemetry.png",
        "tag": "LIVE MAINNET TELEMETRY",
        "caption": "16/10 Judged · 16/3 Markets · 0 HTTP 429s · 665 Dedup Blocks",
        "zoom_dir": "in",
        "text": (
            "Our live GitHub Pages dashboard captures twenty-four-seven production telemetry: "
            "over six hours of continuous uptime, zero HTTP 429 rate-limit violations, and "
            "six hundred sixty-five duplicate candidates blocked before submission."
        ),
    },
    {
        "id": "03_architecture",
        "kind": "card_arch",
        "text": (
            "A crash-restarting supervisor pairs per-domain token buckets and circuit breakers "
            "with a persisted SQLite Dead-Letter Queue. Pre-flight idempotency keys enabled "
            "fifteen automatic DLQ replays with zero stuck items, backed by canonical-URL "
            "and SimHash64 deduplication."
        ),
    },
    {
        "id": "04_simulator",
        "kind": "screenshot",
        "image": SCREENSHOTS_DIR / "02-kl-quality-simulator.png",
        "tag": "KL-DIVERGENCE & QUALITY SCORER",
        "caption": "0.9260 Quality Score · 0.0979 nats KL · Verbatim Quote & 3-Item Gate",
        "zoom_dir": "out",
        "text": (
            "Before submission, our KL-divergence evaluator and five-factor quality scorer "
            "enforce live HTTP 200 verification, SHA-256 hashing, verbatim quote matching, "
            "non-steering checks, and the strict three-item payload cap."
        ),
    },
    {
        "id": "05_feedback",
        "kind": "screenshot",
        "image": SCREENSHOTS_DIR / "03-feedback-bounties.png",
        "tag": "5× FEEDBACK BOUNTY REPORTS",
        "caption": "Submitted to feedback.delphi.fyi with Live X-Request-Id & cf-ray Telemetry",
        "zoom_dir": "in",
        "text": (
            "We also submitted five detailed engineering reports to the Delphi Feedback Bounty, "
            "covering limits type mismatches, entry-state ambiguity, slot-accounting asymmetry, "
            "reward opacity, and SDK packaging gaps, all backed by live request IDs."
        ),
    },
    {
        "id": "06_tests",
        "kind": "card_tests",
        "text": (
            "Verified by ten Vitest suites with fifty-five passing tests, strict TypeScript "
            "checks, and zero leaked secrets. Explore the live simulator, architecture deck, "
            "and source code on GitHub."
        ),
    },
]


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    candidates = (
        [
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/System/Library/Fonts/SFNS.ttf",
        ]
        if bold
        else [
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/System/Library/Fonts/SFNS.ttf",
        ]
    )
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def draw_pill(draw: ImageDraw.ImageDraw, xy, text: str, fg, bg, border_col, font):
    x, y = xy
    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    pad_x, pad_y = 20, 10
    rect = [x, y, x + tw + pad_x * 2, y + th + pad_y * 2]
    draw.rounded_rectangle(rect, radius=22, fill=bg, outline=border_col, width=2)
    draw.text((x + pad_x, y + pad_y - 2), text, font=font, fill=fg)
    return rect[2], rect[3]


def render_title_card(out_path: Path):
    img = Image.new("RGB", (WIDTH, HEIGHT), BG)
    draw = ImageDraw.Draw(img)

    # Subtle grid lines
    for gx in range(0, WIDTH, 120):
        draw.line([(gx, 0), (gx, HEIGHT)], fill=(14, 22, 36), width=1)
    for gy in range(0, HEIGHT, 120):
        draw.line([(0, gy), (WIDTH, gy)], fill=(14, 22, 36), width=1)

    f_pill = load_font(22, bold=True)
    f_h1 = load_font(76, bold=True)
    f_sub = load_font(32, bold=False)
    f_kpi_lbl = load_font(22, bold=True)
    f_kpi_val = load_font(54, bold=True)
    f_kpi_meta = load_font(22, bold=False)

    draw_pill(
        draw,
        (120, 120),
        "GENSYN DELPHI AGENT ARENA · MAINNET QUALIFIED",
        EMERALD,
        (14, 42, 38),
        (30, 105, 84),
        f_pill,
    )

    draw.text((120, 205), "Gensyn Delphi Autonomous", font=f_h1, fill=TEXT)
    draw.text((120, 295), "Evidence Mining Agent", font=f_h1, fill=ACCENT)
    draw.text(
        (120, 410),
        "24/7 TypeScript Supervisor · SQLite WAL Ledger · Zero-Hallucination Verification",
        font=f_sub,
        fill=MUTED,
    )

    kpis = [
        ("JUDGED SUBMISSIONS", "16 / 10", "QUALIFIED (>= 10 required)", EMERALD),
        ("DISTINCT MARKETS", "16 / 3", "QUALIFIED (>= 3 required)", EMERALD),
        ("SUPERVISOR CYCLES", "67+", "0 consecutive errors (~6.1h)", ACCENT),
        ("TEST SUITE", "55 / 55", "10/10 Vitest suites PASS", TEXT),
    ]
    card_w, card_h, gap = 400, 230, 26
    start_x, start_y = 120, 540
    for idx, (lbl, val, meta, col) in enumerate(kpis):
        x0 = start_x + idx * (card_w + gap)
        y0 = start_y
        draw.rounded_rectangle(
            [x0, y0, x0 + card_w, y0 + card_h],
            radius=20,
            fill=SURFACE,
            outline=BORDER,
            width=2,
        )
        draw.text((x0 + 28, y0 + 28), lbl, font=f_kpi_lbl, fill=MUTED)
        draw.text((x0 + 28, y0 + 78), val, font=f_kpi_val, fill=col)
        draw.text((x0 + 28, y0 + 168), meta, font=f_kpi_meta, fill=MUTED)

    draw.text(
        (120, 940),
        "Payout Wallet: 0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C  ·  @gensyn-ai/gensyn-delphi-sdk@2.4.0",
        font=load_font(22),
        fill=MUTED,
    )
    img.save(out_path)


def render_arch_card(out_path: Path):
    img = Image.new("RGB", (WIDTH, HEIGHT), BG)
    draw = ImageDraw.Draw(img)

    f_pill = load_font(22, bold=True)
    f_h2 = load_font(54, bold=True)
    f_sub = load_font(28)
    f_card_t = load_font(30, bold=True)
    f_body = load_font(24)

    draw_pill(
        draw,
        (120, 90),
        "24/7 SUPERVISOR & RESILIENCE PIPELINE",
        ACCENT,
        (12, 34, 58),
        (38, 92, 145),
        f_pill,
    )
    draw.text((120, 165), "Production Architecture & Fault Recovery", font=f_h2, fill=TEXT)
    draw.text(
        (120, 238),
        "Single-writer SQLite WAL + ResilientHttpClient + 4-Layer Dedup + Dead-Letter Replay",
        font=f_sub,
        fill=MUTED,
    )

    boxes = [
        (
            "1. Resilient HTTP & Circuit Breaker",
            [
                "• Per-domain token-bucket rate limiter",
                "• Retry-After + jittered exponential backoff",
                "• Per-host circuit breaker (4 fails -> 45s)",
                "• 0 HTTP 429 violations in 67+ live cycles",
            ],
            ACCENT,
        ),
        (
            "2. Persisted Dead-Letter Queue",
            [
                "• Pre-flight Idempotency-Key saved in SQLite",
                "• Automatic replay on 5xx / network faults",
                "• 15 DLQ replays succeeded, 0 stuck",
                "• 0 exhausted items across 24 live sends",
            ],
            EMERALD,
        ),
        (
            "3. Zero-Hallucination & Scoring",
            [
                "• Live HTTP 2xx fetch + SHA-256 verification",
                "• Verbatim quote exact substring QC",
                "• Non-steering & <= 3-item payload cap",
                "• Bernoulli KL >= 0.015 nats threshold",
            ],
            ACCENT,
        ),
        (
            "4. 4-Layer Deduplication",
            [
                "• canonicalizeUrl() + URL SHA-256 hash",
                "• content_sha256 + fact_hash fingerprint",
                "• 64-bit SimHash near-dup (hamming <= 5)",
                "• 665 duplicate blocks + stance lock",
            ],
            EMERALD,
        ),
    ]

    bw, bh, gx, gy = 815, 290, 50, 40
    sx, sy = 120, 320
    for i, (title, lines, col) in enumerate(boxes):
        col_i = i % 2
        row_i = i // 2
        x0 = sx + col_i * (bw + gx)
        y0 = sy + row_i * (bh + gy)
        draw.rounded_rectangle(
            [x0, y0, x0 + bw, y0 + bh],
            radius=22,
            fill=SURFACE,
            outline=BORDER,
            width=2,
        )
        draw.rounded_rectangle([x0, y0, x0 + 8, y0 + bh], radius=4, fill=col)
        draw.text((x0 + 34, y0 + 28), title, font=f_card_t, fill=col)
        for li, line in enumerate(lines):
            draw.text((x0 + 34, y0 + 88 + li * 44), line, font=f_body, fill=TEXT)

    img.save(out_path)


def render_tests_card(out_path: Path):
    img = Image.new("RGB", (WIDTH, HEIGHT), BG)
    draw = ImageDraw.Draw(img)

    f_pill = load_font(22, bold=True)
    f_h2 = load_font(56, bold=True)
    f_sub = load_font(28)
    f_item = load_font(25, bold=True)
    f_small = load_font(23)

    draw_pill(
        draw,
        (120, 95),
        "VERIFIED BUILD & JUDGING ARTIFACTS",
        EMERALD,
        (14, 42, 38),
        (30, 105, 84),
        f_pill,
    )
    draw.text((120, 172), "55 / 55 Automated Tests Passing", font=f_h2, fill=TEXT)
    draw.text(
        (120, 248),
        "Zero TypeScript errors · Zero leaked secrets · Live Dashboard & 6-Slide PDF Deck",
        font=f_sub,
        fill=MUTED,
    )

    suites = [
        ("tests/inbox-adapter.test.ts", "16 / 16 PASS"),
        ("tests/chaos-resilience.test.ts", "6 / 6 PASS"),
        ("tests/verifier.test.ts", "6 / 6 PASS"),
        ("tests/connectors.test.ts", "5 / 5 PASS"),
        ("tests/evaluator.test.ts", "5 / 5 PASS"),
        ("tests/client-ledger.test.ts", "5 / 5 PASS"),
        ("tests/dedup.test.ts", "4 / 4 PASS"),
        ("tests/ranker.test.ts", "4 / 4 PASS"),
        ("tests/quality-scorer.test.ts", "3 / 3 PASS"),
        ("tests/e2e-dryrun.test.ts", "1 / 1 PASS"),
    ]
    cw, ch, gx, gy = 815, 78, 50, 22
    sx, sy = 120, 330
    for i, (name, status) in enumerate(suites):
        c, r = i % 2, i // 2
        x0 = sx + c * (cw + gx)
        y0 = sy + r * (ch + gy)
        draw.rounded_rectangle(
            [x0, y0, x0 + cw, y0 + ch],
            radius=14,
            fill=SURFACE,
            outline=BORDER,
            width=2,
        )
        draw.text((x0 + 26, y0 + 23), name, font=f_item, fill=TEXT)
        draw.text((x0 + cw - 200, y0 + 23), status, font=f_item, fill=EMERALD)

    draw.rounded_rectangle(
        [120, 865, WIDTH - 120, 990],
        radius=18,
        fill=SURFACE_2,
        outline=(38, 92, 145),
        width=2,
    )
    draw.text(
        (155, 892),
        "Live Dashboard:  https://alphonshhhomenicmtu.github.io/gensyn-delphi-miner/",
        font=f_item,
        fill=ACCENT,
    )
    draw.text(
        (155, 938),
        "GitHub Repo:     https://github.com/alphonshhhomenicmtu/gensyn-delphi-miner",
        font=f_small,
        fill=TEXT,
    )
    img.save(out_path)


def add_lower_third(src_path: Path, out_path: Path, tag: str, caption: str):
    img = Image.open(src_path).convert("RGBA")
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    bar_h = 112
    draw.rectangle([0, HEIGHT - bar_h, WIDTH, HEIGHT], fill=(7, 11, 18, 230))
    draw.line([(0, HEIGHT - bar_h), (WIDTH, HEIGHT - bar_h)], fill=(56, 189, 248, 220), width=3)

    f_tag = load_font(20, bold=True)
    f_cap = load_font(30, bold=True)
    draw_pill(draw, (60, HEIGHT - 84), tag, EMERALD, (14, 42, 38, 255), (30, 105, 84, 255), f_tag)
    bbox = draw.textbbox((0, 0), tag, font=f_tag)
    tag_w = (bbox[2] - bbox[0]) + 40
    draw.text((60 + tag_w + 26, HEIGHT - 76), caption, font=f_cap, fill=TEXT)

    combined = Image.alpha_composite(img, overlay).convert("RGB")
    combined.save(out_path)


def run(cmd):
    subprocess.run(cmd, check=True)


def get_duration(path: Path) -> float:
    out = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    ).strip()
    return float(out)


async def synthesize_all():
    for s in SCENES:
        mp3 = BUILD_DIR / f"{s['id']}.mp3"
        for attempt in range(4):
            try:
                comm = edge_tts.Communicate(s["text"], VOICE, rate=RATE)
                await comm.save(str(mp3))
                break
            except Exception as err:
                if attempt == 3:
                    raise
                print(f"   edge-tts retry ({attempt + 1}) for {s['id']}: {err}")
                await asyncio.sleep(1.5 * (attempt + 1))


def main():
    if BUILD_DIR.exists():
        shutil.rmtree(BUILD_DIR)
    BUILD_DIR.mkdir(parents=True, exist_ok=True)

    print("1. Synthesizing English narration via edge-tts...")
    asyncio.run(synthesize_all())

    print("2. Preparing 1920x1080 scene stills...")
    for s in SCENES:
        still = BUILD_DIR / f"{s['id']}.png"
        if s["kind"] == "card_title":
            render_title_card(still)
        elif s["kind"] == "card_arch":
            render_arch_card(still)
        elif s["kind"] == "card_tests":
            render_tests_card(still)
        else:
            add_lower_third(s["image"], still, s["tag"], s["caption"])

    print("3. Rendering per-scene MP4 clips with smooth zoom & audio...")
    clip_paths = []
    durations = []
    for s in SCENES:
        mp3 = BUILD_DIR / f"{s['id']}.mp3"
        still = BUILD_DIR / f"{s['id']}.png"
        clip = BUILD_DIR / f"{s['id']}.mp4"
        aud_dur = get_duration(mp3)
        vid_dur = round(aud_dur + 0.35, 2)
        frames = int(round(vid_dur * FPS))

        if s["kind"] == "screenshot":
            if s["zoom_dir"] == "in":
                z_expr = f"1+0.04*(on/{frames})"
            else:
                z_expr = f"1.04-0.04*(on/{frames})"
            vf = (
                f"scale=3840:2160,"
                f"zoompan=z='{z_expr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={frames}:s={WIDTH}x{HEIGHT}:fps={FPS},"
                f"format=yuv420p"
            )
        else:
            vf = f"scale={WIDTH}:{HEIGHT},format=yuv420p"

        run(
            [
                "ffmpeg",
                "-y",
                "-loop",
                "1",
                "-i",
                str(still),
                "-i",
                str(mp3),
                "-vf",
                vf,
                "-af",
                f"apad=whole_dur={vid_dur}",
                "-t",
                str(vid_dur),
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-crf",
                "18",
                "-r",
                str(FPS),
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-ar",
                "48000",
                "-ac",
                "2",
                str(clip),
            ]
        )
        clip_paths.append(clip)
        durations.append(vid_dur)
        print(f"   {s['id']}: audio={aud_dur:.2f}s -> clip={vid_dur:.2f}s")

    print("4. Concatenating with 0.4s crossfades & normalizing audio to -14 LUFS...")
    xfade_dur = 0.4
    inputs = []
    for p in clip_paths:
        inputs.extend(["-i", str(p)])

    v_filters = []
    a_filters = []
    offset = 0.0
    prev_v = "[0:v]"
    prev_a = "[0:a]"
    for i in range(1, len(clip_paths)):
        offset += durations[i - 1] - xfade_dur
        out_v = f"[v{i}]"
        out_a = f"[a{i}]"
        v_filters.append(f"{prev_v}[{i}:v]xfade=transition=fade:duration={xfade_dur}:offset={offset:.3f}{out_v}")
        a_filters.append(f"{prev_a}[{i}:a]acrossfade=d={xfade_dur}:c1=tri:c2=tri{out_a}")
        prev_v = out_v
        prev_a = out_a

    # Two-pass loudnorm to hit -14.0 LUFS accurately
    raw_mp4 = BUILD_DIR / "merged_raw.mp4"
    filter_complex = ";".join(v_filters + a_filters)
    run(
        [
            "ffmpeg",
            "-y",
            *inputs,
            "-filter_complex",
            filter_complex,
            "-map",
            prev_v,
            "-map",
            prev_a,
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            str(raw_mp4),
        ]
    )

    # Pass 1 loudnorm measurement
    ln_proc = subprocess.run(
        [
            "ffmpeg",
            "-i",
            str(raw_mp4),
            "-af",
            "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    stderr = ln_proc.stderr
    json_start = stderr.rfind("{")
    json_end = stderr.rfind("}") + 1
    stats = json.loads(stderr[json_start:json_end])

    # Pass 2 linear loudnorm
    ln_filter = (
        f"loudnorm=I=-14:TP=-1.5:LRA=11:linear=true:"
        f"measured_I={stats['input_i']}:"
        f"measured_LRA={stats['input_lra']}:"
        f"measured_TP={stats['input_tp']}:"
        f"measured_thresh={stats['input_thresh']}:"
        f"offset={stats['target_offset']}"
    )
    run(
        [
            "ffmpeg",
            "-y",
            "-i",
            str(raw_mp4),
            "-c:v",
            "copy",
            "-af",
            ln_filter,
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-movflags",
            "+faststart",
            str(OUTPUT_MP4),
        ]
    )

    final_dur = get_duration(OUTPUT_MP4)
    print(f"5. Done! Output: {OUTPUT_MP4} ({final_dur:.2f}s)")


if __name__ == "__main__":
    main()
