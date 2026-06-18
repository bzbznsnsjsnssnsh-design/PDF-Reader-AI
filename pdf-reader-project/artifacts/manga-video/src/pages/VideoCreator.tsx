import { useState, useRef, useCallback, useEffect } from "react";
import * as pdfjsLib from "pdfjs-dist";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

const API = "/api";
const LS_PSID = "manga_psid";
const LS_PSIDTS = "manga_psidts";

function parseCookies(text: string) {
  let psid = "", psidts = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("#") || !line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    if (parts[5] === "__Secure-1PSID") psid = parts[6].trim();
    if (parts[5] === "__Secure-1PSIDTS") psidts = parts[6].trim();
  }
  return { psid, psidts };
}

interface ScriptPage { page: number; narration: string; duration: number; }

type AppState = "idle" | "extracting" | "generating" | "ready" | "playing" | "recording" | "done" | "error";

export default function VideoCreator() {
  const [appState, setAppState] = useState<AppState>("idle");
  const [pages, setPages] = useState<string[]>([]);
  const [thumbnails, setThumbnails] = useState<string[]>([]);
  const [script, setScript] = useState<ScriptPage[]>([]);
  const [title, setTitle] = useState("");
  const [currentPage, setCurrentPage] = useState(0);
  const [error, setError] = useState("");
  const [language, setLanguage] = useState<"en" | "ar">("en");
  const [psid, setPsid] = useState(() => localStorage.getItem(LS_PSID) ?? "");
  const [psidts, setPsidts] = useState(() => localStorage.getItem(LS_PSIDTS) ?? "");
  const [serverHasCookies, setServerHasCookies] = useState(false);
  const [showCookiePanel, setShowCookiePanel] = useState(false);
  const [cookieText, setCookieText] = useState("");
  const [cookieSaved, setCookieSaved] = useState(false);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordingSeconds, setRecordingSeconds] = useState(0);

  const fileRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunks = useRef<Blob[]>([]);
  const playbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    fetch(`${API}/manga/cookie-status`)
      .then(r => r.json())
      .then(d => { setServerHasCookies(d.configured); if (!d.configured && !psid) setShowCookiePanel(true); })
      .catch(() => {});
  }, [psid]);

  const cookiesReady = psid || serverHasCookies;

  const saveCookies = () => {
    const ex = parseCookies(cookieText);
    const fp = ex.psid || psid;
    if (!fp) return;
    localStorage.setItem(LS_PSID, fp);
    localStorage.setItem(LS_PSIDTS, ex.psid ? ex.psidts : psidts);
    setPsid(fp);
    setPsidts(ex.psid ? ex.psidts : psidts);
    setCookieSaved(true);
    setTimeout(() => { setCookieSaved(false); setShowCookiePanel(false); }, 1500);
  };

  const extractPages = async (file: File): Promise<string[]> => {
    const ab = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: ab }).promise;
    const total = Math.min(pdf.numPages, 15);
    const imgs: string[] = [];
    const thumbs: string[] = [];
    for (let i = 1; i <= total; i++) {
      const page = await pdf.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      const scale = Math.min(800 / vp.width, 800 / vp.height, 1.5);
      const scaled = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = scaled.width; canvas.height = scaled.height;
      const ctx2d = canvas.getContext("2d")!;
      await page.render({ canvasContext: ctx2d, canvas, viewport: scaled }).promise;
      const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
      imgs.push(dataUrl.split(",")[1]);
      if (i <= 8) thumbs.push(dataUrl);
    }
    setThumbnails(thumbs);
    return imgs;
  };

  const handleFile = useCallback(async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".pdf")) { setError("PDF فقط"); setAppState("error"); return; }
    setError(""); setScript([]); setTitle(""); setPages([]); setThumbnails([]); setRecordedBlob(null);
    try {
      setAppState("extracting");
      const imgs = await extractPages(file);
      setPages(imgs);
      setAppState("generating");
      const res = await fetch(`${API}/manga/script`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images: imgs, language, psid, psidts }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "فشل توليد السكريبت");
      setScript(data.script || []);
      setTitle(data.title || "Manga Video");
      setCurrentPage(0);
      setAppState("ready");
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "خطأ غير متوقع");
      setAppState("error");
    }
  }, [language, psid, psidts]);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f) handleFile(f);
  }, [handleFile]);

  const stopPlayback = useCallback(() => {
    if (playbackTimer.current) { clearTimeout(playbackTimer.current); playbackTimer.current = null; }
    window.speechSynthesis.cancel();
  }, []);

  const drawPageToCanvas = useCallback((pageIndex: number, pageDataUrl: string, narration: string, pageNum: number, total: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d")!;
    const img = new Image();
    img.onload = () => {
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const grad = ctx.createLinearGradient(0, canvas.height * 0.6, 0, canvas.height);
      grad.addColorStop(0, "rgba(0,0,0,0)");
      grad.addColorStop(1, "rgba(0,0,0,0.85)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "rgba(229,9,20,0.9)";
      ctx.fillRect(20, 20, 80, 4);
      ctx.fillStyle = "white";
      ctx.font = "bold 16px sans-serif";
      ctx.fillText(`${pageIndex + 1} / ${total}`, 20, 50);
      ctx.fillStyle = "rgba(255,255,255,0.95)";
      ctx.font = language === "ar" ? "18px 'Arial', sans-serif" : "18px 'Georgia', serif";
      const words = narration.split(" ");
      const lines: string[] = [];
      let cur = "";
      for (const w of words) {
        const test = cur ? `${cur} ${w}` : w;
        if (ctx.measureText(test).width > canvas.width - 80) { lines.push(cur); cur = w; }
        else cur = test;
      }
      if (cur) lines.push(cur);
      const lineH = 26;
      const startY = canvas.height - 40 - lines.length * lineH;
      ctx.textAlign = language === "ar" ? "right" : "left";
      const textX = language === "ar" ? canvas.width - 40 : 40;
      for (let li = 0; li < lines.length; li++) {
        ctx.fillText(lines[li], textX, startY + li * lineH);
      }
      ctx.textAlign = "left";
    };
    img.src = "data:image/jpeg;base64," + pageDataUrl;
    void pageIndex;
  }, [language]);

  const playPage = useCallback((index: number, isRecording: boolean) => {
    if (index >= script.length || index >= pages.length) {
      setAppState(isRecording ? "done" : "ready");
      setCurrentPage(0);
      if (isRecording && recorderRef.current && recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
      }
      return;
    }
    setCurrentPage(index);
    const s = script[index];
    drawPageToCanvas(index, pages[index], s.narration, index, script.length);

    const utt = new SpeechSynthesisUtterance(s.narration);
    utt.lang = language === "ar" ? "ar-SA" : "en-US";
    utt.rate = 0.85;
    utteranceRef.current = utt;

    const durationMs = (s.duration || 5) * 1000;
    let spoken = false;

    utt.onend = () => {
      if (!spoken) { spoken = true; playbackTimer.current = setTimeout(() => playPage(index + 1, isRecording), 800); }
    };
    utt.onerror = () => {
      if (!spoken) { spoken = true; playbackTimer.current = setTimeout(() => playPage(index + 1, isRecording), durationMs); }
    };

    playbackTimer.current = setTimeout(() => {
      if (!spoken) { spoken = true; playPage(index + 1, isRecording); }
    }, durationMs + 3000);

    window.speechSynthesis.speak(utt);
  }, [script, pages, drawPageToCanvas, language]);

  const startPlay = () => {
    stopPlayback();
    setAppState("playing");
    setCurrentPage(0);
    playPage(0, false);
  };

  const stopPlay = () => {
    stopPlayback();
    setAppState("ready");
  };

  const startRecord = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    stopPlayback();
    setRecordedBlob(null);
    recordedChunks.current = [];
    setRecordingSeconds(0);

    const stream = canvas.captureStream(30);
    const options = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
      ? { mimeType: "video/webm;codecs=vp9" }
      : { mimeType: "video/webm" };
    const recorder = new MediaRecorder(stream, options);
    recorderRef.current = recorder;

    recorder.ondataavailable = (e) => { if (e.data.size > 0) recordedChunks.current.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(recordedChunks.current, { type: "video/webm" });
      setRecordedBlob(blob);
      if (recordTimerRef.current) { clearInterval(recordTimerRef.current); recordTimerRef.current = null; }
      setAppState("done");
    };

    recorder.start(1000);
    setAppState("recording");
    recordTimerRef.current = setInterval(() => setRecordingSeconds(s => s + 1), 1000);
    playPage(0, true);
  };

  const downloadVideo = () => {
    if (!recordedBlob) return;
    const url = URL.createObjectURL(recordedBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title.replace(/\s+/g, "_") || "manga_video"}.webm`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const reset = () => {
    stopPlayback();
    setAppState("idle");
    setPages([]); setThumbnails([]); setScript([]); setTitle("");
    setRecordedBlob(null); setCurrentPage(0);
  };

  const isPlayingOrRecording = appState === "playing" || appState === "recording";
  const totalDuration = script.reduce((s, p) => s + (p.duration || 5), 0);

  const cPg = script[currentPage];

  return (
    <div className="min-h-screen bg-black text-white font-sans">
      <header className="border-b border-white/10 px-6 py-4 flex items-center justify-between bg-black/80 backdrop-blur-sm sticky top-0 z-40">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 bg-red-600 rounded flex items-center justify-center text-sm font-black">▶</div>
          <div>
            <h1 className="text-lg font-black tracking-tight">MANGA<span className="text-red-500">FILM</span></h1>
            <p className="text-xs text-white/40">AI Video Creator</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={() => setShowCookiePanel(true)} className={`text-xs px-3 py-1.5 rounded border transition-all ${cookiesReady ? "border-green-500/30 text-green-400 bg-green-500/10" : "border-yellow-500/30 text-yellow-400 bg-yellow-500/10"}`}>
            {cookiesReady ? "✅ جاهز" : "⚙️ أضف كوكيز"}
          </button>
          <div className="flex bg-white/5 rounded p-0.5">
            {(["en", "ar"] as const).map(l => (
              <button key={l} onClick={() => setLanguage(l)} className={`px-3 py-1 rounded text-xs font-medium transition-all ${language === l ? "bg-red-600 text-white" : "text-white/50 hover:text-white"}`}>{l.toUpperCase()}</button>
            ))}
          </div>
        </div>
      </header>

      {showCookiePanel && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={e => { if (e.target === e.currentTarget && cookiesReady) setShowCookiePanel(false); }}>
          <div className="bg-[#111] border border-white/10 rounded-2xl p-6 max-w-md w-full space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-red-400">⚙️ كوكيز Gemini</h2>
              {cookiesReady && <button onClick={() => setShowCookiePanel(false)} className="text-white/40 hover:text-white">✕</button>}
            </div>
            {serverHasCookies && <div className="text-green-400 text-sm bg-green-500/10 rounded-lg p-3">✅ الـ server عنده كوكيز — يمكنك البدء مباشرة</div>}
            <textarea value={cookieText} onChange={e => setCookieText(e.target.value)} placeholder="الصق ملف كوكيز Netscape..." rows={5} className="w-full bg-black/50 border border-white/10 rounded-xl p-3 text-xs font-mono text-white/70 resize-none focus:outline-none focus:border-red-500/50 placeholder-white/20" />
            <div className="flex gap-2">
              <button onClick={saveCookies} disabled={!cookieText.trim()} className="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 text-sm font-medium">
                {cookieSaved ? "✅ محفوظ!" : "💾 حفظ"}
              </button>
              {psid && <button onClick={() => { localStorage.removeItem(LS_PSID); localStorage.removeItem(LS_PSIDTS); setPsid(""); setPsidts(""); }} className="px-4 rounded-lg bg-white/5 hover:bg-white/10 text-sm border border-white/10">🗑️</button>}
            </div>
          </div>
        </div>
      )}

      <main className="max-w-5xl mx-auto px-6 py-8 space-y-8">
        {appState === "idle" || appState === "error" ? (
          <div className="space-y-6">
            <div className="text-center space-y-2 pt-4">
              <h2 className="text-3xl font-black">حوّل <span className="text-red-500">مانغا</span> إلى فيديو</h2>
              <p className="text-white/50">ارفع PDF → AI يكتب السكريبت → شاهد الفيديو أو حمّله</p>
            </div>
            <div
              onDrop={onDrop}
              onDragOver={e => e.preventDefault()}
              onClick={() => fileRef.current?.click()}
              className="border-2 border-dashed border-red-500/30 rounded-2xl p-20 text-center cursor-pointer hover:border-red-500/60 hover:bg-red-500/5 transition-all group"
            >
              <div className="text-7xl mb-4 group-hover:scale-110 transition-transform">🎬</div>
              <p className="text-white/80 text-xl font-bold mb-2">ارفع ملف PDF للمانغا</p>
              <p className="text-white/30 text-sm">اسحب وأفلت أو اضغط • حد 15 صفحة</p>
              <input ref={fileRef} type="file" accept=".pdf" className="hidden" onChange={e => e.target.files?.[0] && handleFile(e.target.files[0])} />
              {appState === "error" && <p className="mt-4 text-red-400 text-sm bg-red-500/10 rounded-lg px-4 py-2">⚠️ {error}</p>}
            </div>
          </div>
        ) : null}

        {(appState === "extracting" || appState === "generating") && (
          <div className="text-center py-20 space-y-6">
            <div className="w-16 h-16 rounded-full border-4 border-red-500 border-t-transparent animate-spin mx-auto" />
            <div>
              <p className="text-xl font-bold text-white/90">{appState === "extracting" ? "⚙️ استخراج الصفحات..." : "🤖 AI يكتب سكريبت الفيديو..."}</p>
              <p className="text-white/40 text-sm mt-1">{appState === "generating" ? "هذا قد يستغرق 30-60 ثانية" : ""}</p>
            </div>
            {thumbnails.length > 0 && (
              <div className="flex gap-2 justify-center flex-wrap">
                {thumbnails.slice(0, 6).map((t, i) => <img key={i} src={t} alt="" className="h-20 rounded border border-white/10 object-cover" />)}
              </div>
            )}
          </div>
        )}

        {(appState === "ready" || appState === "playing" || appState === "recording" || appState === "done") && (
          <div className="space-y-6">
            {title && (
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-2xl font-black">{title}</h2>
                  <p className="text-white/40 text-sm">{script.length} صفحة • {Math.round(totalDuration)}ث</p>
                </div>
                <button onClick={reset} className="text-xs px-3 py-1.5 rounded border border-white/10 hover:border-white/30 text-white/50 hover:text-white">ملف جديد</button>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
              <div className="lg:col-span-3 space-y-3">
                <div className="relative rounded-xl overflow-hidden bg-gray-900 aspect-video">
                  <canvas ref={canvasRef} width={854} height={480} className="w-full h-full object-contain" />
                  {!isPlayingOrRecording && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                      <button onClick={startPlay} className="w-16 h-16 rounded-full bg-red-600 hover:bg-red-500 flex items-center justify-center text-2xl transition-all shadow-lg shadow-red-500/30">▶</button>
                    </div>
                  )}
                  {appState === "recording" && (
                    <div className="absolute top-3 right-3 flex items-center gap-2 bg-black/70 rounded-full px-3 py-1.5">
                      <div className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                      <span className="text-xs font-mono text-red-400">{String(Math.floor(recordingSeconds/60)).padStart(2,"0")}:{String(recordingSeconds%60).padStart(2,"0")}</span>
                    </div>
                  )}
                </div>

                {isPlayingOrRecording && cPg && (
                  <div className="bg-white/5 rounded-xl p-4 border border-white/10">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs text-white/40">صفحة {currentPage + 1} من {script.length}</span>
                      <div className="flex-1 mx-4 h-1 bg-white/10 rounded-full overflow-hidden">
                        <div className="h-full bg-red-500 transition-all duration-500" style={{ width: `${((currentPage + 1) / script.length) * 100}%` }} />
                      </div>
                    </div>
                    <p className="text-white/80 text-sm italic" dir={language === "ar" ? "rtl" : "ltr"}>"{cPg.narration}"</p>
                  </div>
                )}

                <div className="flex gap-3 flex-wrap">
                  {appState === "ready" && (
                    <>
                      <button onClick={startPlay} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 font-bold transition-all">▶ تشغيل مع صوت</button>
                      <button onClick={startRecord} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 font-medium transition-all border border-white/10">⏺ تسجيل فيديو</button>
                    </>
                  )}
                  {(appState === "playing" || appState === "recording") && (
                    <button onClick={() => { stopPlay(); if (recorderRef.current?.state !== "inactive") recorderRef.current?.stop(); setAppState("ready"); }} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 font-medium transition-all">⏹ إيقاف</button>
                  )}
                  {appState === "done" && recordedBlob && (
                    <>
                      <button onClick={downloadVideo} className="flex items-center gap-2 px-6 py-2.5 rounded-xl bg-green-600 hover:bg-green-500 font-bold transition-all shadow-lg shadow-green-500/20">⬇ تحميل الفيديو (.webm)</button>
                      <button onClick={() => { setRecordedBlob(null); setAppState("ready"); }} className="px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 font-medium transition-all border border-white/10">تسجيل مجدداً</button>
                    </>
                  )}
                </div>

                {appState === "done" && !recordedBlob && (
                  <div className="flex gap-3">
                    <button onClick={startPlay} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 font-bold">▶ تشغيل مرة أخرى</button>
                    <button onClick={startRecord} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 font-medium border border-white/10">⏺ تسجيل</button>
                  </div>
                )}
              </div>

              <div className="lg:col-span-2 space-y-2 max-h-[500px] overflow-y-auto">
                <p className="text-xs text-white/30 uppercase tracking-wider px-1 mb-3">السكريبت</p>
                {script.map((s, i) => (
                  <div
                    key={i}
                    className={`rounded-xl p-3 border transition-all cursor-pointer ${i === currentPage && isPlayingOrRecording ? "border-red-500/50 bg-red-500/10" : "border-white/5 bg-white/3 hover:border-white/10"}`}
                    onClick={() => { if (!isPlayingOrRecording) { setCurrentPage(i); drawPageToCanvas(i, pages[i], s.narration, i, script.length); } }}
                  >
                    <div className="flex items-start gap-3">
                      {thumbnails[i] && <img src={thumbnails[i]} alt="" className="w-14 h-14 object-cover rounded-lg flex-shrink-0 border border-white/10" />}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <span className={`text-xs font-bold ${i === currentPage && isPlayingOrRecording ? "text-red-400" : "text-white/30"}`}>{i + 1}</span>
                          <span className="text-xs text-white/20">{s.duration}ث</span>
                        </div>
                        <p className="text-xs text-white/70 leading-relaxed line-clamp-3" dir={language === "ar" ? "rtl" : "ltr"}>{s.narration}</p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {thumbnails.length > 0 && appState === "ready" && (
              <div>
                <p className="text-xs text-white/30 uppercase tracking-wider mb-3">الصفحات</p>
                <div className="flex gap-2 overflow-x-auto pb-2">
                  {thumbnails.map((t, i) => (
                    <img key={i} src={t} alt="" onClick={() => { setCurrentPage(i); drawPageToCanvas(i, pages[i], script[i]?.narration || "", i, script.length); }} className={`h-20 w-auto rounded-lg border cursor-pointer flex-shrink-0 transition-all hover:scale-105 ${i === currentPage ? "border-red-500" : "border-white/10"}`} />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
