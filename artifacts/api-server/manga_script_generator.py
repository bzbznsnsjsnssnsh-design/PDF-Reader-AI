import asyncio
import base64
import json
import os
import sys
import tempfile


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


async def generate_script(images_b64, language, psid, psidts):
    from gemini_webapi import GeminiClient

    tmp_dir = tempfile.mkdtemp(prefix="manga_script_")
    image_paths = []

    try:
        for i, b64 in enumerate(images_b64):
            img_bytes = base64.b64decode(b64)
            path = os.path.join(tmp_dir, f"page_{i:03d}.png")
            with open(path, "wb") as f:
                f.write(img_bytes)
            image_paths.append(path)

        client = GeminiClient(psid, psidts if psidts else None)
        await client.init(timeout=30, auto_close=True, close_delay=120, auto_refresh=False)

        n = len(image_paths)

        if language == "ar":
            prompt = f"""أنا أعطيك {n} صفحة من المانغا. 
أريد منك إنشاء سكريبت تعليق صوتي لفيديو.
أعد JSON فقط بهذا الشكل بالضبط (لا تضف أي نص آخر):
{{
  "title": "اسم القصة أو الحلقة",
  "script": [
    {{"page": 1, "narration": "جملة قصيرة تصف ما يحدث في الصفحة 1", "duration": 5}},
    {{"page": 2, "narration": "...", "duration": 5}}
  ]
}}

القواعد:
- اكتب تعليقاً درامياً لكل صفحة (20-40 كلمة كحد أقصى)
- duration هو عدد ثواني عرض الصفحة (بين 4 و 10)
- اكتب بالعربية الفصحى
- يجب أن يكون عدد عناصر script مساوياً لعدد الصفحات ({n})
- أعد JSON فقط"""
        else:
            prompt = f"""I'm giving you {n} manga pages.
Create a dramatic narrator voiceover script for a video slideshow.
Return ONLY valid JSON in this exact format (no extra text):
{{
  "title": "Story or chapter name",
  "script": [
    {{"page": 1, "narration": "Short dramatic narration for page 1 (max 30 words)", "duration": 5}},
    {{"page": 2, "narration": "...", "duration": 5}}
  ]
}}

Rules:
- Write cinematic, dramatic narration for EACH page
- Keep each narration under 30 words
- duration = seconds to show the page (4-10)
- The script array MUST contain exactly {n} entries
- Return ONLY the JSON, nothing else"""

        response = await client.generate_content(prompt, files=image_paths)
        raw = response.text if response and response.text else ""

        json_start = raw.find("{")
        json_end = raw.rfind("}") + 1
        if json_start == -1 or json_end == 0:
            raise ValueError("No JSON found in response")

        result = json.loads(raw[json_start:json_end])
        if "script" not in result:
            raise ValueError("Missing 'script' key in response")

        result["script"] = result["script"][:n]
        print(json.dumps(result))

    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)

    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
