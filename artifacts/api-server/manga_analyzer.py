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
        print(json.dumps({"error": "GEMINI_PSID not configured. Please add your cookies in the app settings."}))
        sys.exit(1)

    asyncio.run(analyze(images_b64, language, psid, psidts))


async def analyze_batch(client, image_paths, batch_num, total_batches, language):
    n = len(image_paths)
    if language == "ar":
        if total_batches > 1:
            prompt = f"""أنت خبير محترف في تحليل المانجا والمانهوا.

أمامك {n} صفحة (الجزء {batch_num} من {total_batches}).

لكل صفحة، حلّل الإطارات بالترتيب: الوصف البصري، النص المكتوب حرفياً، شرح الأحداث.
ثم اكتب ملخصاً قصيراً لهذه الصفحات (100 كلمة كحد أقصى) بالعربية الفصحى."""
        else:
            prompt = f"""أنت خبير محترف في تحليل وقراءة صفحات المانجا والمانهوا (Manga/Manhua Analyst).

أمامك {n} صفحة كاملة من المانهوا.

مهمتك:
1. تحليل كل صفحة وإطاراتها بالترتيب التصاعدي
2. استخراج الوصف البصري لكل إطار (الشخصيات، الأجواء، المؤثرات)
3. قراءة النص المكتوب حرفياً كما هو في كل إطار
4. فهم الحبكة والأحداث بدقة

بناءً على هذا التحليل الشامل، اكتب ملخصاً سردياً درامياً ومثيراً (300 كلمة كحد أقصى) بالعربية الفصحى يشمل:
- الأحداث الرئيسية
- الحوارات المهمة
- تطور الشخصيات

اكتب الملخص مباشرةً دون عناوين أو تنسيق إضافي."""
    else:
        if total_batches > 1:
            prompt = f"""You are an expert Manga/Manhua Analyst.

You have {n} pages (part {batch_num} of {total_batches}).

Analyze each page's panels in order (visual description, exact text, content explanation).
Write a brief summary of these pages (max 100 words)."""
        else:
            prompt = f"""You are an expert Manga/Manhua Analyst.

You have {n} manga pages.

Your task:
1. Analyze each page and its panels in ascending order
2. Extract visual descriptions (characters, atmosphere, effects)
3. Read ALL text verbatim as written in each panel
4. Understand the plot and events precisely

Based on this comprehensive analysis, write a dramatic narrative summary (max 300 words) that includes:
- Main events
- Key dialogue
- Character development

Write the summary directly without headings or extra formatting."""

    response = await client.generate_content(prompt, files=image_paths)
    return response.text if response and response.text else ""


async def analyze(images_b64, language, psid, psidts):
    from gemini_webapi import GeminiClient

    tmp_dir = tempfile.mkdtemp(prefix="manga_")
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
        total_batches = len(batches)

        summaries = []
        for batch_num, batch_paths in enumerate(batches, 1):
            text = await analyze_batch(client, batch_paths, batch_num, total_batches, language)
            summaries.append(text)
            if batch_num < total_batches:
                await asyncio.sleep(1)

        if total_batches > 1:
            combined_parts = "\n\n".join(
                f"[الجزء {i+1}]\n{s}" if language == "ar" else f"[Part {i+1}]\n{s}"
                for i, s in enumerate(summaries)
            )
            combine_prompt = (
                f"أنت خبير تحليل مانهوا. هذه ملخصات {total_batches} أجزاء. اكتب ملخصاً واحداً متماسكاً ودرامياً (300 كلمة كحد أقصى) بالعربية الفصحى:\n\n{combined_parts}"
                if language == "ar"
                else f"You are a manga analyst. These are summaries of {total_batches} parts. Write one cohesive dramatic summary (max 300 words):\n\n{combined_parts}"
            )
            combine_response = await client.generate_content(combine_prompt)
            final_summary = combine_response.text if combine_response and combine_response.text else "\n".join(summaries)
        else:
            final_summary = summaries[0] if summaries else "Could not generate summary."

        print(json.dumps({"summary": final_summary, "pageCount": total}, ensure_ascii=False))

    except Exception as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(1)
    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
