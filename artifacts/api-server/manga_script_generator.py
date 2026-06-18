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
    start = page_offset + 1
    end = page_offset + n

    if language == "ar":
        prompt = f"""أنت خبير محترف في تحليل وقراءة صفحات المانجا والمانهوا (Manga/Manhua Analyst).

أمامك {n} صفحة من المانهوا (الصفحات من {start} إلى {end}).

لكل صفحة، قم بما يلي:
- تحليل الإطارات (Panels) بالترتيب التصاعدي الدقيق بناءً على الأرقام الموجودة
- استخراج الوصف البصري لكل إطار (الشخصيات، الخلفية، المؤثرات البصرية)
- قراءة النص المكتوب داخل كل إطار حرفياً كما هو (فقاعات الحوار، صناديق النص، المؤثرات الصوتية)
- شرح ما يحدث في كل إطار وربطه بالسياق

بناءً على هذا التحليل الدقيق، اكتب تعليقاً صوتياً درامياً وشاملاً لكل صفحة يلخص أحداثها وحواراتها بأسلوب سردي مثير.

أعد JSON فقط بهذا الشكل بالضبط (لا تضف أي نص قبله أو بعده):
{{
  "title": "اسم القصة أو الفصل",
  "script": [
    {{"page": {start}, "narration": "تعليق درامي يشمل الأحداث والحوار المهم", "duration": 6}},
    {{"page": {start + 1}, "narration": "...", "duration": 6}}
  ]
}}

تنبيهات:
- يجب أن تحتوي قائمة script على {n} عنصراً بالضبط (واحد لكل صفحة)
- ابدأ الترقيم من {start}
- duration بين 4 و 10 ثوانٍ حسب كثافة المحتوى
- اكتب بالعربية الفصحى
- أعد JSON فقط"""
    else:
        prompt = f"""You are an expert Manga/Manhua Analyst.

You have {n} manga pages (pages {start} to {end}).

For each page:
- Analyze panels in ascending numerical order
- Describe visual elements (characters, background, visual effects)
- Extract ALL written text verbatim (speech bubbles, text boxes, sound effects)
- Explain what happens and its connection to the overall scene

Based on this detailed analysis, write a dramatic cinematic narration for each page that captures the events and key dialogue.

Return ONLY valid JSON (no other text):
{{
  "title": "Story or chapter name",
  "script": [
    {{"page": {start}, "narration": "Dramatic narration including key events and dialogue", "duration": 6}},
    {{"page": {start + 1}, "narration": "...", "duration": 6}}
  ]
}}

Rules:
- script array MUST have exactly {n} entries
- Start page numbering from {start}
- duration 4-10 seconds based on content density
- Return ONLY JSON"""

    response = await client.generate_content(prompt, files=image_paths)
    raw = response.text if response and response.text else ""

    json_start = raw.find("{")
    json_end = raw.rfind("}") + 1
    if json_start == -1 or json_end == 0:
        raise ValueError(f"No JSON in response for batch pages {start}-{end}")

    result = json.loads(raw[json_start:json_end])
    if "script" not in result:
        raise ValueError("Missing 'script' key in Gemini response")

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
        batches = [all_image_paths[i:i + BATCH_SIZE] for i in range(0, total, BATCH_SIZE)]

        combined_script = []
        combined_title = ""

        for batch_idx, batch_paths in enumerate(batches):
            page_offset = batch_idx * BATCH_SIZE
            result = await process_batch(client, batch_paths, page_offset, language)

            if not combined_title:
                combined_title = result.get("title", "")

            for entry in result.get("script", []):
                combined_script.append(entry)

            if batch_idx < len(batches) - 1:
                await asyncio.sleep(1)

        final = {"title": combined_title, "script": combined_script[:total]}
        print(json.dumps(final, ensure_ascii=False))

    except Exception as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(1)
    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
