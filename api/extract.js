// Vercel serverless function (FREE): forwards the image + prompt to Google Gemini.
//
// Keys:   GEMINI_API_KEY    (required)
//         GEMINI_API_KEY_2  (optional backup, used only if the first key fails / is out of quota)
// Model:  GEMINI_MODEL      (optional, default "gemini-flash-latest")
//         GEMINI_MODELS     (optional, comma-separated list tried in order, e.g. "gemini-3.8-flash,gemini-3-flash-preview";
//                            use models that do NOT redirect to each other, since redirected names share one free quota)
//         STRICT_MODEL=1    (optional: use only the FIRST model of the list, never fall back)
//
//         GEMINI_THINKING   (optional) low | medium | high: lets the model think first (better on tricky layouts, slower)
//
// Order tried: preferred model on key 1, preferred model on key 2, then (unless STRICT_MODEL=1) the other models.
export const config = { maxDuration: 60 };

const exhausted = {}; // "model|key#" -> time until which its DAILY free quota is used up (kept while the function is warm)
const goodVariant = {}; // per-model "thinking" setting that worked (kept while the function is warm)

const sleep = ms => new Promise(r => setTimeout(r, ms));

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });

  if (process.env.ACCESS_CODE && req.headers["x-access-code"] !== process.env.ACCESS_CODE) {
    return res.status(401).json({ error: "unauthorized" });
  }

  const { prompt, image, mediaType } = req.body || {};
  if (!prompt) return res.status(400).json({ error: "bad_request" }); // image is optional (text-only edits)

  const keys = [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_2]
    .map(k => (k || "").trim())
    .filter(Boolean);
  if (!keys.length) return res.status(500).json({ error: "server_not_configured" });

  // Preferred model first, then fallbacks
  // Built-in list: gemini-3.6-flash and gemini-3.5-flash only (no lite / 3.8 / preview models).
  // To use something else, set GEMINI_MODELS in Vercel (comma-separated, tried in order).
  const models = ["gemini-3.6-flash", "gemini-3.5-flash"];
  // GEMINI_MODELS (Vercel setting): your own ordered list replaces the default list above
  // (A comma-separated list typed into GEMINI_MODEL by mistake is accepted too.)
  const listOf = v => (v || "").split(",").map(x => x.trim()).filter(Boolean);
  let custom = listOf(process.env.GEMINI_MODELS);
  if (!custom.length && listOf(process.env.GEMINI_MODEL).length > 1) custom = listOf(process.env.GEMINI_MODEL);
  if (custom.length) { models.length = 0; models.push(...new Set(custom)); }
  // STRICT_MODEL=1 (Vercel setting): use only the preferred model, never silently fall back to a different one
  if (process.env.STRICT_MODEL === "1") models.splice(1);

  // Every (model, key) pair in the order described above
  const combos = [];
  for (const model of models) keys.forEach((key, ki) => combos.push({ model, key, ki }));

  // Speed: turn model "thinking" down/off. Different Gemini generations name this differently,
  // so try the variants in order and remember the one each model accepts.
  // GEMINI_THINKING (optional Vercel setting): low | medium | high. Lets the model reason before answering,
  // which helps with tall / stacked / irregular table layouts. Slower, so the time limits are raised when it is set.
  const THINK = (process.env.GEMINI_THINKING || "").trim().toLowerCase();
  const BUDGET = { low: 1024, medium: 4096, high: 8192 };
  const VARIANTS = BUDGET[THINK] ? [
    { thinkingConfig: { thinkingLevel: THINK } },
    { thinkingConfig: { thinkingBudget: BUDGET[THINK] } },
    {},
  ] : [
    { thinkingConfig: { thinkingBudget: 0 } },
    { thinkingConfig: { thinkingLevel: "low" } },
    {},
  ];
  const REQ_MS = BUDGET[THINK] ? 48000 : 38000;   // most we wait for one Gemini request
  const TOTAL_MS = BUDGET[THINK] ? 48000 : 40000; // stop starting new attempts after this
  const HARD_MS = 55000;                          // never run past this (Vercel's limit here is 60s), so we always answer cleanly
  const makeBody = v => JSON.stringify({
    contents: [{ role: "user", parts: [
      ...(image ? [{ inline_data: { mime_type: mediaType || "image/jpeg", data: image } }] : []),
      { text: prompt },
    ] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", ...VARIANTS[v] },
  });

  const started = Date.now();
  const busy = new Set(); // models that answered 'high demand' / timed out: no point trying them on the other key
  const tried = [];
  let lastStatus = 502;

  for (const { model, key, ki } of combos) {
    if (busy.has(model)) continue;
    const tag = `${model} (key ${ki + 1})`;
    const ex = exhausted[`${model}|${ki}`];
    if (ex && ex > Date.now()) { tried.push(`${tag}: skipped (daily free quota already used, about ${Math.ceil((ex - Date.now()) / 3600000)}h left)`); continue; }
    let v = goodVariant[model] ?? 0;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (Date.now() - started > TOTAL_MS) break; // leave room to answer before the function limit
      // Give up on one slow Gemini request after 22s so we can answer cleanly (and the page can retry) instead of a 504
      const left = HARD_MS - (Date.now() - started);
      if (left < 6000) break; // not enough time for another try
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), Math.min(REQ_MS, left));
      try {
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: makeBody(v), signal: ctl.signal }
        );
        const out = await r.json().catch(() => ({}));
        clearTimeout(timer);

        if (r.ok) {
          goodVariant[model] = v;
          const text = (out.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
          try {
            const data = JSON.parse(text.replace(/```json|```/g, "").trim());
            return res.status(200).json({ data, model, key: ki + 1 });
          } catch {
            tried.push(`${tag}: invalid JSON`);
            break; // try the next combination
          }
        }

        lastStatus = r.status;
        const msg = out?.error?.message || "";
        // This model doesn't accept that thinking setting: try the next variant on the same attempt
        if (r.status === 400 && /think/i.test(msg) && v < VARIANTS.length - 1) { v++; attempt--; continue; }
        tried.push(`${tag}: HTTP ${r.status} ${msg.replace(/\s+/g, " ").slice(0, 600)}`); // keep Google's full explanation (metric, limit, retry time)

        // Daily free quota used up: remember it so the next requests go straight to the other key / model
        if (r.status === 429 && /per ?day|retry in \d+h/i.test(msg)) exhausted[`${model}|${ki}`] = Date.now() + 3 * 3600 * 1000;

        // A key that is rejected (bad / revoked / restricted) won't recover: move on to the next combination
        if ((r.status === 401 || r.status === 403) && keys.length > 1) break;

        // Busy, overloaded, out of quota, or model missing: retry once, then try the next combination
        const retryable =
          r.status >= 500 || [404, 408, 409, 429].includes(r.status) ||
          /demand|overload|unavailable|quota|exhausted|try again/i.test(msg);
        if (retryable) {
          if (r.status >= 500 || /demand|overload|unavailable/i.test(msg)) busy.add(model);
          if (attempt === 1 && !/quota|exhausted/i.test(msg) && r.status !== 404 && r.status !== 429) { await sleep(2500); continue; }
          break;
        }
        // Real errors (bad request) won't be fixed by another model or key
        return res.status(502).json({ error: "upstream_error", detail: `[${tag}] (HTTP ${r.status}) ${msg}` });
      } catch (e) {
        clearTimeout(timer);
        busy.add(model); // timed out
        tried.push(`${tag}: timed out waiting for Gemini (${String(e).slice(0, 40)})`);
        break;
      }
    }
  }

  const error = lastStatus === 429 ? "rate_limited" : "upstream_error";
  return res.status(lastStatus === 429 ? 429 : 502).json({
    error,
    detail: "All models/keys were busy or out of free quota. Wait a minute and try again.\n\nTried (models in use: " + models.join(", ") + "):\n" + tried.join("\n"),
  });
}
