const DEFAULT_TIMEOUT_MS = 19000;
const FALLBACK_MODEL = "gemini-3.5-flash-lite";
const ALLOWED_THINKING_LEVELS = new Set(["minimal", "low", "medium", "high"]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const configuredModel = (env.GEMINI_MODEL || "gemini-4-hydrogen").trim();

    const parsedTimeout = Number.parseInt(env.GEMINI_TIMEOUT, 10);
    const upstreamTimeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? parsedTimeout
        : DEFAULT_TIMEOUT_MS;

    const rawThinkingLevel = (
      env.GEMINI_THINKING_LEVEL ||
      env.GEMMINI_THINKING_LEVEL ||
      ""
    )
      .trim()
      .toLowerCase();
    const configuredThinkingLevel = ALLOWED_THINKING_LEVELS.has(rawThinkingLevel)
      ? rawThinkingLevel
      : null;

    const corsHeaders = {
      "Access-Control-Allow-Origin": url.origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Expose-Headers":
        "X-Gemini-Model, X-Gemini-Thinking-Level, X-Gemini-Timeout-Ms",
    };

    const jsonResponse = (payload, status = 200, extraHeaders = {}) =>
      new Response(
        typeof payload === "string" ? payload : JSON.stringify(payload),
        {
          status,
          headers: {
            "Content-Type": "application/json",
            ...corsHeaders,
            ...extraHeaders,
          },
        }
      );

    // 1. Handle CORS preflight
    if (
      request.method === "OPTIONS" &&
      (url.pathname === "/api/gemini" || url.pathname === "/api/config")
    ) {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    // 2. Expose active model, thinking level, and timeout to the frontend (safe, no secrets)
    if (url.pathname === "/api/config" && request.method === "GET") {
      return jsonResponse({
        model: configuredModel,
        fallbackModel: FALLBACK_MODEL,
        thinkingLevel: configuredThinkingLevel,
        timeoutMs: upstreamTimeoutMs,
      });
    }

    // 3. Proxy endpoint: POST /api/gemini
    if (url.pathname === "/api/gemini" && request.method === "POST") {
      const origin = request.headers.get("Origin") || "";
      const allowedHost = url.hostname;
      if (origin && !origin.includes(allowedHost)) {
        return jsonResponse({ error: "Forbidden origin" }, 403);
      }

      if (!env.GEMINI_API_KEY) {
        return jsonResponse(
          { error: "Missing GEMINI_API_KEY in Worker secrets." },
          500
        );
      }

      // Allow explicit fallback override via ?model=..., otherwise use env.GEMINI_MODEL
      const requestedModel = (url.searchParams.get("model") || "").trim();
      const model = requestedModel || configuredModel;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), upstreamTimeoutMs);

      try {
        const rawBody = await request.text();
        let bodyToSend = rawBody;

        // Inject thinkingConfig.thinkingLevel when configured in env
        if (configuredThinkingLevel && rawBody) {
          try {
            const parsed = JSON.parse(rawBody);
            parsed.generationConfig = parsed.generationConfig || {};
            parsed.generationConfig.thinkingConfig = {
              ...(parsed.generationConfig.thinkingConfig || {}),
              thinkingLevel: configuredThinkingLevel,
            };
            bodyToSend = JSON.stringify(parsed);
          } catch (_) {
            // If body isn't valid JSON, forward it unchanged
          }
        }

        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          model
        )}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

        const upstream = await fetch(geminiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: bodyToSend,
          signal: controller.signal,
        });

        const responseText = await upstream.text();
        const extraHeaders = {
          "X-Gemini-Model": model,
          "X-Gemini-Timeout-Ms": String(upstreamTimeoutMs),
        };
        if (configuredThinkingLevel) {
          extraHeaders["X-Gemini-Thinking-Level"] = configuredThinkingLevel;
        }

        return jsonResponse(responseText, upstream.status, extraHeaders);
      } catch (err) {
        if (err.name === "AbortError") {
          return jsonResponse(
            {
              error: `Upstream timeout after ${upstreamTimeoutMs / 1000}s`,
              model,
              timeoutMs: upstreamTimeoutMs,
            },
            504,
            {
              "X-Gemini-Model": model,
              "X-Gemini-Timeout-Ms": String(upstreamTimeoutMs),
            }
          );
        }

        return jsonResponse(
          {
            error: "Proxy error calling Gemini API",
            model,
            details: err.message,
          },
          502,
          {
            "X-Gemini-Model": model,
            "X-Gemini-Timeout-Ms": String(upstreamTimeoutMs),
          }
        );
      } finally {
        clearTimeout(timeoutId);
      }
    }

    // 4. Serve static files from public/
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};