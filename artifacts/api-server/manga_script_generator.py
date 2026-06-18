import asyncio
import base64
import json
import os
import sys
import tempfile


BATCH_SIZE = 15


def main():
    data = json.loads(sys.stdin.read())
    images_b64 = data.get("images", [])
    language = data.get("language", "en")
    psid = data.get("psid") or os.environ.get("GEMINI_PSID", "")
    psidts = data.get("psidts") or os.environ.get("GEMINI_PSIDTS", "")

    if not images_b64:
        print(json.dumps({"error": "No images provided"}))
        sys.exit(1)

    if not psid:
        print(json.dumps({"error": "GEMINI_PSID not configured."}))
        sys.exit(1)

    asyncio.run(generate_script(images_b64, language, psid, psidts))


async def process_batch(client, image_paths, page_offset, language):
    n = len(image_paths)
    if language == "ar":
        prompt = f"""أنا أعطيك {n} صفحة من المانغا (الصفحات من {page_offset + 1} إلى {page_offset + n}).
أريد منك إنشاء سكريبت تعليق صوتي لفيديو.
أعد JSON فقط بهذا الشكل بالضبط (لا تضف أي نص آخر):
{{
  "title": "اسم القصة أو الحلقة",
  "script": [
    {{"page": {page_offset + 1}, "narration": "جملة قصيرة تصف ما يحدث في الصفحة", "duration": 5}},
    {{"page": {page_offset + 2}, "narration": "...", "duration": 5}}
  ]
}}

القواعد:
- اكتب تعليقاً درامياً لكل صفحة (20-40 كلمة كحد أقصى)
- duration هو عدد ثواني عرض الصفحة (بين 4 و 10)
- ابدأ ترقيم الصفحات من {page_offset + 1}
- يجب أن يكون عدد عناصر script مساوياً لعدد الصفحات ({n})
- اكتب بالعربية الفصحى
- أعد JSON فقط"""
    else:
        prompt = f"""I'm giving you {n} manga pages (pages {page_offset + 1} to {page_offset + n}).
Create a dramatic narrator voiceover script for a video slideshow.
Return ONLY valid JSON in this exact format (no extra text):
{{
  "title": "Story or chapter name",
  "script": [
    {{"page": {page_offset + 1}, "narration": "Short dramatic narration (max 30 words)", "duration": 5}},
    {{"page": {page_offset + 2}, "narration": "...", "duration": 5}}
  ]
}}

Rules:
- Write cinematic, dramatic narration for EACH page
- Keep each narration under 30 words
- duration = seconds to show the page (4-10)
- Start page numbering from {page_offset + 1}
- The script array MUST contain exactly {n} entries
- Return ONLY the JSON, nothing else"""

    response = await client.generate_content(prompt, files=image_paths)
    raw = response.text if response and response.text else ""

    json_start = raw.find("{")
    json_end = raw.rfind("}") + 1
    if json_start == -1 or json_end == 0:
        raise ValueError(f"No JSON found in response for batch starting at page {page_offset + 1}")

    result = json.loads(raw[json_start:json_end])
    if "script" not in result:
        raise ValueError("Missing 'script' key in response")

    return result


async def generate_script(images_b64, language, psid, psidts):
    from gemini_webapi import GeminiClient

    tmp_dir = tempfile.mkdtemp(prefix="manga_script_")

    try:
        all_image_paths = []
        for i, b64 in enumerate(images_b64):
            img_bytes = base64.b64decode(b64)
            path = os.path.join(tmp_dir, f"page_{i:04d}.png")
            with open(path, "wb") as f:
                f.write(img_bytes)
            all_image_paths.append(path)

        client = GeminiClient(psid, psidts if psidts else None)
        await client.init(timeout=30, auto_close=True, close_delay=300, auto_refresh=False)

        total = len(all_image_paths)
        combined_script = []
        combined_title = ""

        batches = [all_image_paths[i:i + BATCH_SIZE] for i in range(0, total, BATCH_SIZE)]

        for batch_idx, batch_paths in enumerate(batches):
            page_offset = batch_idx * BATCH_SIZE
            result = await process_batch(client, batch_paths, page_offset, language)

            if not combined_title:
                combined_title = result.get("title", "")

            for entry in result.get("script", []):
                if "page" not in entry:
                    entry["page"] = page_offset + len(combined_script) + 1
                combined_script.append(entry)

            if batch_idx < len(batches) - 1:
                await asyncio.sleep(2)

        final = {"title": combined_title, "script": combined_script[:total]}
        print(json.dumps(final))

    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)

    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
