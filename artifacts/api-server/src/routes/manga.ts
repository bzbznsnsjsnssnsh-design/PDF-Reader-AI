import { Router } from "express";
import { spawn } from "child_process";
import { AnalyzeMangaBody, GenerateMangaScriptBody } from "@workspace/api-zod";

const router = Router();

router.get("/cookie-status", (req, res) => {
  const configured = !!process.env.GEMINI_PSID;
  res.json({ configured });
});

router.post("/script", async (req, res) => {
  const parsed = GenerateMangaScriptBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  const { images, language, psid, psidts } = parsed.data;
  if (!images || images.length === 0) {
    res.status(400).json({ error: "No images provided" });
    return;
  }
  const input = JSON.stringify({
    images,
    language: language ?? "en",
    psid: psid ?? "",
    psidts: psidts ?? "",
  });
  const python = spawn("python3", [`${process.cwd()}/manga_script_generator.py`], {
    env: { ...process.env },
  });
  let stdout = "";
  let stderr = "";
  python.stdin.write(input);
  python.stdin.end();
  python.stdout.on("data", (d) => { stdout += d.toString(); });
  python.stderr.on("data", (d) => { stderr += d.toString(); });
  python.on("close", (code) => {
    if (code !== 0) {
      req.log.error({ stderr, stdout, code }, "Script generator failed");
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error) { res.status(500).json({ error: parsed.error }); return; }
      } catch { /* ignore */ }
      res.status(500).json({ error: stderr.slice(0, 300) || "Script generation failed" });
      return;
    }
    try {
      const result = JSON.parse(stdout);
      if (result.error) { res.status(500).json({ error: result.error }); return; }
      res.json(result);
    } catch {
      res.status(500).json({ error: "Failed to parse script output" });
    }
  });
});

router.post("/analyze", async (req, res) => {
  const parsed = AnalyzeMangaBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input: " + parsed.error.message });
    return;
  }

  const { images, language, psid, psidts } = parsed.data;

  if (!images || images.length === 0) {
    res.status(400).json({ error: "No images provided" });
    return;
  }

  const input = JSON.stringify({
    images,
    language: language ?? "en",
    psid: psid ?? "",
    psidts: psidts ?? "",
  });

  const python = spawn("python3", [
    `${process.cwd()}/manga_analyzer.py`
  ], {
    env: { ...process.env },
  });

  let stdout = "";
  let stderr = "";

  python.stdin.write(input);
  python.stdin.end();

  python.stdout.on("data", (d) => { stdout += d.toString(); });
  python.stderr.on("data", (d) => { stderr += d.toString(); });

  python.on("close", (code) => {
    if (code !== 0) {
      req.log.error({ stderr, stdout, code }, "Python analyzer failed");
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error) { res.status(500).json({ error: parsed.error }); return; }
      } catch { /* ignore */ }
      res.status(500).json({ error: stderr.slice(0, 300) || "Analysis failed" });
      return;
    }
    try {
      const result = JSON.parse(stdout);
      if (result.error) {
        res.status(500).json({ error: result.error });
        return;
      }
      res.json(result);
    } catch {
      res.status(500).json({ error: "Failed to parse analyzer output" });
    }
  });
});

export default router;
