"""
Manga Script Generator
- 1 independent Gemini request per page (no mixing)
- Visual reading order: top-to-bottom, right-to-left
- Structured JSON with panels[], exact_text, narration
- NUM_WORKERS concurrent Gemini sessions for speed
"""
import asyncio
import base64
import json
import os
import sys
import tempfile

NUM_WORKERS = 12  # Concurrent Gemini sessions — target ~100s for 39 pages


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


def build_prompt(page_num: int, language: str) -> str:
    if language == "ar":
        return f"""أنت محلل مانهوا/مانجا خبير. أمامك الصفحة رقم {page_num}.

بروتوكول التحليل الإلزامي:
• تَعامل مع هذه الصفحة كطلب مستقل تماماً — لا تخلطها بأي صفحة أخرى.
• مرّ على الإطارات بالترتيب البصري: من الأعلى للأسفل، ومن اليمين لليسار في كل صف.
• لا تعتمد فقط على الأرقام المكتوبة — اتّبع التسلسل البصري الفعلي للقراءة.

لكل إطار التزم بهذا الترتيب:
1. وصف المشهد البصري بدقة (شخصيات، خلفية، حركة، تعابير وجه، مؤثرات).
2. استخرج النص الحرفي الدقيق كما هو مكتوب في الإطار (فقاعات حوار، صناديق نص، مؤثرات صوتية).

تنبيهات صارمة:
- يُمنع منعاً باتاً تخطي أي إطار يحتوي على نص.
- يُمنع تأليف أو اختراع أي نص غير موجود في الصورة.
- إذا لم يكن هناك نص في الإطار، اكتب null في exact_text.
- النص في exact_text يجب أن يكون نسخة حرفية مطابقة تماماً لما في الصورة.

بعد تحليل جميع الإطارات، اكتب تعليقاً صوتياً درامياً يلخص الصفحة.

أعد JSON فقط بهذا الهيكل بالضبط (لا تضف أي نص قبله أو بعده):
{{
  "title": "اسم القصة أو الفصل",
  "page": {page_num},
  "panels": [
    {{
      "panel_index": 1,
      "visual_description": "وصف دقيق للمشهد",
      "exact_text": "النص الحرفي كما هو أو null"
    }}
  ],
  "narration": "تعليق صوتي درامي شامل للصفحة يشمل أبرز أحداثها وحواراتها",
  "duration": 6
}}

القواعد النهائية:
• duration بين 4 و 12 ثانية حسب كثافة المحتوى.
• أعد JSON فقط — لا شرح، لا مقدمة، لا خاتمة."""
    else:
        return f"""You are an expert Manhwa/Manga analyst. Analyze page {page_num}.

Mandatory protocol:
• Treat this page as a COMPLETELY INDEPENDENT request — do not mix with other pages.
• Traverse panels in VISUAL READING ORDER: top-to-bottom, right-to-left within each row.
• Do NOT rely solely on printed numbers — follow the actual visual flow of reading.

For each panel:
1. Describe the visual scene precisely (characters, background, movement, expressions, effects).
2. Extract text VERBATIM as written (speech bubbles, text boxes, sound effects).

Strict rules:
- NEVER skip any panel that contains text.
- NEVER invent or fabricate text not in the image.
- If a panel has no text, set exact_text to null.
- exact_text must be an exact copy of what appears in the image.

After analyzing all panels, write a dramatic narration summarizing the page.

Return ONLY this JSON structure (no text before or after):
{{
  "title": "Story or chapter name",
  "page": {page_num},
  "panels": [
    {{
      "panel_index": 1,
      "visual_description": "precise scene description",
      "exact_text": "verbatim text or null"
    }}
  ],
  "narration": "Dramatic narration summarizing this page including key events and dialogue",
  "duration": 6
}}

Rules:
• duration 4-12 seconds based on content.
• Return ONLY JSON — no explanation, no preamble."""


async def process_single_page(client, image_path: str, page_idx: int, language: str) -> dict:
    """Process one page — independent Gemini request."""
    prompt = build_prompt(page_idx + 1, language)
    try:
        response = await client.generate_content(prompt, files=[image_path])
        raw = response.text if response and response.text else ""

        # Extract JSON from response
        json_start = raw.find("{")
        json_end = raw.rfind("}") + 1
        if json_start == -1 or json_end == 0:
            raise ValueError(f"No JSON for page {page_idx + 1}")

        result = json.loads(raw[json_start:json_end])
        result["page"] = page_idx + 1  # Always enforce correct page number

        # Ensure required fields exist
        if "narration" not in result or not result["narration"]:
            result["narration"] = f"الصفحة {page_idx + 1}" if language == "ar" else f"Page {page_idx + 1}"
        if "duration" not in result:
            result["duration"] = 6
        if "panels" not in result:
            result["panels"] = []

        return result
    except Exception as e:
        return {
            "page": page_idx + 1,
            "panels": [],
            "narration": f"الصفحة {page_idx + 1}" if language == "ar" else f"Page {page_idx + 1}",
            "duration": 5,
            "title": "",
            "_error": str(e),
        }


async def worker_run(client, page_items: list, language: str) -> list:
    """Worker processes its assigned pages sequentially."""
    results = []
    for page_idx, image_path in page_items:
        result = await process_single_page(client, image_path, page_idx, language)
        results.append(result)
    return results


async def generate_script(images_b64, language, psid, psidts):
    from gemini_webapi import GeminiClient

    tmp_dir = tempfile.mkdtemp(prefix="manga_script_")
    try:
        # Save all images
        all_image_paths = []
        for i, b64 in enumerate(images_b64):
            img_bytes = base64.b64decode(b64)
            path = os.path.join(tmp_dir, f"page_{i:04d}.png")
            with open(path, "wb") as f:
                f.write(img_bytes)
            all_image_paths.append(path)

        total = len(all_image_paths)
        workers = min(NUM_WORKERS, total)

        # Initialize all clients concurrently for speed
        async def init_client():
            c = GeminiClient(psid, psidts if psidts else None)
            await c.init(timeout=30, auto_close=True, close_delay=600, auto_refresh=False)
            return c

        clients = await asyncio.gather(*[init_client() for _ in range(workers)])

        # Distribute pages round-robin across workers
        worker_pages = [[] for _ in range(workers)]
        for i, path in enumerate(all_image_paths):
            worker_pages[i % workers].append((i, path))

        # Run all workers concurrently
        all_results = await asyncio.gather(*[
            worker_run(clients[w], worker_pages[w], language)
            for w in range(workers)
        ])

        # Merge and sort by page number
        combined = []
        for worker_results in all_results:
            combined.extend(worker_results)
        combined.sort(key=lambda x: x.get("page", 0))

        # Extract title and build final output
        title = next((r.get("title", "") for r in combined if r.get("title")), "")
        script = [
            {
                "page": r["page"],
                "panels": r.get("panels", []),
                "narration": r.get("narration", ""),
                "duration": r.get("duration", 6),
            }
            for r in combined
        ]

        final = {"title": title, "script": script[:total]}
        print(json.dumps(final, ensure_ascii=False))

    except Exception as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(1)
    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
