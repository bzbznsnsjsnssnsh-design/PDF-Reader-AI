"""
Generates a video from manga script + page images using edge-tts + ffmpeg.
Input (stdin): JSON { script: [{page, narration, duration}], images: [base64], language, voice }
Output: writes video bytes to stdout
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


async def generate_video(script, images_b64, voice):
    import edge_tts

    tmp_dir = tempfile.mkdtemp(prefix="manga_video_")

    try:
        image_paths = []
        for i, b64 in enumerate(images_b64):
            img_bytes = base64.b64decode(b64)
            path = os.path.join(tmp_dir, f"page_{i:04d}.png")
            with open(path, "wb") as f:
                f.write(img_bytes)
            image_paths.append(path)

        segment_videos = []

        for entry in script:
            page_idx = entry.get("page", 1) - 1
            narration = entry.get("narration", "")
            duration = max(entry.get("duration", 5), 3)

            if page_idx < 0 or page_idx >= len(image_paths):
                page_idx = min(page_idx, len(image_paths) - 1)

            img_path = image_paths[page_idx]
            seg_idx = entry.get("page", page_idx + 1)

            audio_path = os.path.join(tmp_dir, f"audio_{seg_idx:04d}.mp3")
            segment_path = os.path.join(tmp_dir, f"segment_{seg_idx:04d}.mp4")

            if narration.strip():
                communicate = edge_tts.Communicate(narration, voice)
                await communicate.save(audio_path)

                audio_probe = subprocess.run(
                    ["ffprobe", "-v", "quiet", "-show_entries", "format=duration",
                     "-of", "default=noprint_wrappers=1:nokey=1", audio_path],
                    capture_output=True, text=True
                )
                try:
                    audio_dur = float(audio_probe.stdout.strip())
                    seg_duration = max(audio_dur + 0.5, duration)
                except:
                    seg_duration = duration

                subprocess.run([
                    "ffmpeg", "-y",
                    "-loop", "1", "-i", img_path,
                    "-i", audio_path,
                    "-c:v", "libx264", "-tune", "stillimage",
                    "-c:a", "aac", "-b:a", "128k",
                    "-pix_fmt", "yuv420p",
                    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                    "-t", str(seg_duration),
                    "-shortest",
                    segment_path
                ], check=True, capture_output=True)
            else:
                subprocess.run([
                    "ffmpeg", "-y",
                    "-loop", "1", "-i", img_path,
                    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
                    "-c:v", "libx264", "-tune", "stillimage",
                    "-c:a", "aac", "-b:a", "128k",
                    "-pix_fmt", "yuv420p",
                    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                    "-t", str(duration),
                    segment_path
                ], check=True, capture_output=True)

            segment_videos.append(segment_path)

        if not segment_videos:
            sys.stderr.write("No segments generated\n")
            sys.exit(1)

        concat_file = os.path.join(tmp_dir, "concat.txt")
        with open(concat_file, "w") as f:
            for seg in segment_videos:
                f.write(f"file '{seg}'\n")

        output_path = os.path.join(tmp_dir, "output.mp4")
        subprocess.run([
            "ffmpeg", "-y",
            "-f", "concat", "-safe", "0",
            "-i", concat_file,
            "-c", "copy",
            output_path
        ], check=True, capture_output=True)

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
