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
            prompt = (
                f"أنا أعطيك {n} صفحة من المانغا (الجزء {batch_num} من {total_batches}). "
                "اكتب ملخصاً قصيراً لما يحدث في هذه الصفحات (100 كلمة كحد أقصى). "
                "اكتب الملخص باللغة العربية."
            )
        else:
            prompt = (
                f"أنا أعطيك تسلسلاً من {n} صفحة من المانغا. "
                "اكتب لي ملخصاً قصيراً ومثيراً بأسلوب القصص (300 كلمة كحد أقصى). "
                "لا تخترع أحداثاً، فقط لخص ما يحدث في الصفحات. "
                "اكتب الملخص باللغة العربية."
            )
    else:
        if total_batches > 1:
            prompt = (
                f"I am giving you {n} manga pages (part {batch_num} of {total_batches}). "
                "Write a brief summary of what happens in these pages (max 100 words). "
            )
        else:
            prompt = (
                f"I am giving you a sequence of {n} pages from a manga. "
                "Please write a SHORT, CONCISE summary of all the pages in a story-telling tone (MAXIMUM 300 WORDS). "
                "I don't want you to invent new things, just summarize what is happening in the pages provided. "
                "Make it engaging with direct quotes from intense moments."
            )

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
                await asyncio.sleep(2)

        if total_batches > 1:
            combined_parts = "\n\n".join(f"[الجزء {i+1}]\n{s}" if language == "ar" else f"[Part {i+1}]\n{s}" for i, s in enumerate(summaries))

            combine_prompt = (
                f"هذه ملخصات {total_batches} أجزاء من قصة مانغا. اكتب ملخصاً واحداً متماسكاً ودرامياً (300 كلمة كحد أقصى):\n\n{combined_parts}"
                if language == "ar"
                else f"These are summaries of {total_batches} parts of a manga story. Write one cohesive dramatic summary (max 300 words):\n\n{combined_parts}"
            )
            combine_response = await client.generate_content(combine_prompt)
            final_summary = combine_response.text if combine_response and combine_response.text else " ".join(summaries)
        else:
            final_summary = summaries[0] if summaries else "Could not generate summary."

        print(json.dumps({"summary": final_summary, "pageCount": total}))

    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)

    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
