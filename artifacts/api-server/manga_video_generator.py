"""
Generates a high-quality video from manga script + page images using edge-tts + ffmpeg.
Input (stdin): JSON { script: [{page, narration, duration}], images: [base64], language, voice }
Output: writes video bytes to stdout (MP4)
"""
import asyncio
import base64
import json
import os
import sys
import tempfile
import subprocess

ARABIC_VOICES = {
    "هدى (أنثى - السعودية)": "ar-SA-ZariyahNeural",
    "حامد (ذكر - السعودية)": "ar-SA-HamedNeural",
    "سلمى (أنثى - مصر)": "ar-EG-SalmaNeural",
    "شاكر (ذكر - مصر)": "ar-EG-ShakirNeural",
    "default": "ar-SA-ZariyahNeural",
}
ENGLISH_VOICES = {
    "default": "en-US-JennyNeural",
}

# Video quality settings
VIDEO_CRF = 18          # Lower = better quality (18-28 range; 18 = high quality)
VIDEO_PRESET = "slow"   # slow = better compression + quality
VIDEO_BITRATE = "2M"    # 2 Mbps minimum video bitrate
AUDIO_BITRATE = "192k"  # Higher audio bitrate


def main():
    data = json.loads(sys.stdin.read())
    script = data.get("script", [])
    images_b64 = data.get("images", [])
    language = data.get("language", "ar")
    voice_key = data.get("voice", "default")

    if not script or not images_b64:
        sys.stderr.write(json.dumps({"error": "Missing script or images"}) + "\n")
        sys.exit(1)

    if language == "ar":
        voice = ARABIC_VOICES.get(voice_key, ARABIC_VOICES["default"])
    else:
        voice = ENGLISH_VOICES.get(voice_key, ENGLISH_VOICES["default"])

    asyncio.run(generate_video(script, images_b64, voice))


def get_audio_duration(audio_path: str) -> float:
    """Get exact audio duration using ffprobe."""
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "quiet", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", audio_path],
            capture_output=True, text=True
        )
        return float(result.stdout.strip())
    except Exception:
        return 0.0


def run_ffmpeg(args: list):
    """Run ffmpeg and raise on failure with error output."""
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {result.stderr[-500:]}")


async def generate_video(script, images_b64, voice):
    import edge_tts

    tmp_dir = tempfile.mkdtemp(prefix="manga_video_")
    try:
        # Save high-quality images (scale up if needed for better video quality)
        image_paths = []
        for i, b64 in enumerate(images_b64):
            img_bytes = base64.b64decode(b64)
            raw_path = os.path.join(tmp_dir, f"raw_{i:04d}.jpg")
            hq_path = os.path.join(tmp_dir, f"page_{i:04d}.png")
            with open(raw_path, "wb") as f:
                f.write(img_bytes)
            # Upscale to 1080p height maintaining aspect ratio, PNG for quality
            run_ffmpeg([
                "ffmpeg", "-y", "-i", raw_path,
                "-vf", "scale=-2:1080:flags=lanczos",
                "-q:v", "1",
                hq_path
            ])
            image_paths.append(hq_path)

        segment_videos = []

        for entry in script:
            page_idx = entry.get("page", 1) - 1
            narration = entry.get("narration", "")
            duration = max(entry.get("duration", 6), 4)

            page_idx = max(0, min(page_idx, len(image_paths) - 1))
            img_path = image_paths[page_idx]
            seg_num = entry.get("page", page_idx + 1)

            audio_path = os.path.join(tmp_dir, f"audio_{seg_num:04d}.mp3")
            segment_path = os.path.join(tmp_dir, f"segment_{seg_num:04d}.mp4")

            if narration.strip():
                # Generate TTS audio
                communicate = edge_tts.Communicate(narration, voice)
                await communicate.save(audio_path)

                audio_dur = get_audio_duration(audio_path)
                # Page displays for the FULL audio duration plus a small pause
                seg_duration = max(audio_dur + 0.8, float(duration))

                run_ffmpeg([
                    "ffmpeg", "-y",
                    "-loop", "1", "-i", img_path,
                    "-i", audio_path,
                    "-c:v", "libx264",
                    "-tune", "stillimage",
                    "-crf", str(VIDEO_CRF),
                    "-preset", VIDEO_PRESET,
                    "-b:v", VIDEO_BITRATE,
                    "-c:a", "aac",
                    "-b:a", AUDIO_BITRATE,
                    "-pix_fmt", "yuv420p",
                    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                    "-t", f"{seg_duration:.3f}",
                    "-shortest",
                    segment_path
                ])
            else:
                run_ffmpeg([
                    "ffmpeg", "-y",
                    "-loop", "1", "-i", img_path,
                    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
                    "-c:v", "libx264",
                    "-tune", "stillimage",
                    "-crf", str(VIDEO_CRF),
                    "-preset", VIDEO_PRESET,
                    "-b:v", VIDEO_BITRATE,
                    "-c:a", "aac",
                    "-b:a", AUDIO_BITRATE,
                    "-pix_fmt", "yuv420p",
                    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                    "-t", str(float(duration)),
                    segment_path
                ])

            segment_videos.append(segment_path)

        if not segment_videos:
            sys.stderr.write("No segments generated\n")
            sys.exit(1)

        # Concatenate all segments
        concat_file = os.path.join(tmp_dir, "concat.txt")
        with open(concat_file, "w") as f:
            for seg in segment_videos:
                f.write(f"file '{seg}'\n")

        output_path = os.path.join(tmp_dir, "output.mp4")
        run_ffmpeg([
            "ffmpeg", "-y",
            "-f", "concat", "-safe", "0",
            "-i", concat_file,
            "-c", "copy",
            output_path
        ])

        with open(output_path, "rb") as f:
            video_bytes = f.read()

        sys.stdout.buffer.write(video_bytes)
        sys.stdout.buffer.flush()

    except Exception as e:
        sys.stderr.write(f"Video generation error: {e}\n")
        sys.exit(1)
    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
