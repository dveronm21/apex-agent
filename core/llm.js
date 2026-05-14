// core/llm.js — Cliente Ollama robusto: timeouts, reintentos, circuit breaker tipado, JSON mode.
// T2: ask() arroja LLMError (no devuelve string placeholder → evita goal drift).
// T6: model routing — perfiles STRICT (planner), CREATIVE (writer), FAST (classification).
const OLLAMA_BASE = process.env.OLLAMA_HOST || "http://localhost:11434";
const DEFAULT_MODEL = process.env.APEX_MODEL || "llama3";
// APEX_FAST_MODEL: modelo pequeño para tareas de classification/resumen.
// Ejemplo: "qwen2.5:1.5b" o "phi3:mini". Si no está seteado, usa el mismo que DEFAULT_MODEL.
const FAST_MODEL = process.env.APEX_FAST_MODEL || DEFAULT_MODEL;
const REQUEST_TIMEOUT_MS = Number(process.env.APEX_LLM_TIMEOUT_MS || 120000);
const MAX_RETRIES = Number(process.env.APEX_LLM_RETRIES || 2);

export class LLMError extends Error {
  constructor(message, { kind = "llm", cause, attempts } = {}) {
    super(message);
    this.name = "LLMError";
    this.kind = kind; // "breaker_open" | "retries_exhausted" | "http" | "timeout"
    if (cause) this.cause = cause;
    if (attempts != null) this.attempts = attempts;
  }
}

// Circuit breaker simple
const breaker = { failures: 0, openUntil: 0, threshold: 5, cooldownMs: 30000 };

function isBreakerOpen() {
  return Date.now() < breaker.openUntil;
}
function recordFailure() {
  breaker.failures += 1;
  if (breaker.failures >= breaker.threshold) {
    breaker.openUntil = Date.now() + breaker.cooldownMs;
    breaker.failures = 0;
  }
}
function recordSuccess() {
  breaker.failures = 0;
  breaker.openUntil = 0;
}

async function callOllama({ prompt, system, model, format, temperature, stream }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const body = {
      model: model || DEFAULT_MODEL,
      prompt,
      stream: stream === true,
      options: { temperature: temperature ?? 0.2 }
    };
    if (system) body.system = system;
    if (format) body.format = format;

    const res = await fetch(`${OLLAMA_BASE}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error(`Ollama HTTP ${res.status} ${txt.slice(0, 200)}`);
      err.httpStatus = res.status;
      throw err;
    }
    if (stream) return res.body;
    const data = await res.json();
    return data.response ?? "";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pide texto al LLM. Arroja LLMError si no se puede cumplir la petición.
 * Nunca devuelve un string placeholder que simule respuesta válida.
 */
export async function ask(prompt, opts = {}) {
  if (isBreakerOpen()) {
    throw new LLMError("circuit breaker open", { kind: "breaker_open" });
  }
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const out = await callOllama({ prompt, ...opts });
      recordSuccess();
      return out;
    } catch (err) {
      lastErr = err;
      recordFailure();
      if (attempt < MAX_RETRIES) {
        const backoff = 500 * Math.pow(2, attempt);
        await new Promise(r => setTimeout(r, backoff));
      }
    }
  }
  const kind = lastErr?.name === "AbortError" ? "timeout" : "retries_exhausted";
  throw new LLMError(
    `LLM error after ${MAX_RETRIES + 1} attempts: ${lastErr?.message || "unknown"}`,
    { kind, cause: lastErr, attempts: MAX_RETRIES + 1 }
  );
}

/**
 * Pide JSON estructurado. Arroja LLMError si el LLM falla.
 * Devuelve null si el LLM respondió pero no se pudo parsear JSON (decisión de caller).
 */
export async function askJSON(prompt, opts = {}) {
  const raw = await ask(prompt, { ...opts, format: "json", temperature: opts.temperature ?? 0 });
  return safeParseJSON(raw);
}

// --- Model routing (T6) -------------------------------------------------------

/**
 * Perfil STRICT: planner, critic, clasificación. Baja temperatura, modelo principal.
 * Uso: generatePlan, juzgar verdicts, clasificar intents.
 */
export async function askStrict(prompt, opts = {}) {
  return ask(prompt, { ...opts, temperature: 0, model: DEFAULT_MODEL });
}

/**
 * Perfil CREATIVE: executor, code.generate, scaffold. Alta temperatura, modelo principal.
 * Uso: generar código, redactar texto, brainstorming.
 */
export async function askCreative(prompt, opts = {}) {
  return ask(prompt, { ...opts, temperature: 0.5, model: DEFAULT_MODEL });
}

/**
 * Perfil FAST: classification, resumen de observaciones, extracción de entidades.
 * Usa APEX_FAST_MODEL (modelo pequeño). Si no está configurado, usa el modelo por defecto.
 * Uso: decidir si un objetivo es "chat" vs "task", resumir outputs largos.
 */
export async function askFast(prompt, opts = {}) {
  return ask(prompt, { ...opts, temperature: 0.1, model: FAST_MODEL });
}

/**
 * Perfil JSON + STRICT para planner/critic.
 */
export async function askStrictJSON(prompt, opts = {}) {
  const raw = await askStrict(prompt, { ...opts, format: "json" });
  return safeParseJSON(raw);
}

/**
 * Perfil JSON + FAST para clasificación rápida.
 */
export async function askFastJSON(prompt, opts = {}) {
  const raw = await askFast(prompt, { ...opts, format: "json" });
  return safeParseJSON(raw);
}

export function safeParseJSON(raw) {
  if (!raw || typeof raw !== "string") return null;
  try { return JSON.parse(raw); } catch {}
  const m = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (m) {
    try { return JSON.parse(m[0]); } catch {}
  }
  return null;
}

export async function health() {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`, { method: "GET" });
    return res.ok;
  } catch { return false; }
}

export function breakerState() {
  return { open: isBreakerOpen(), openUntil: breaker.openUntil, failures: breaker.failures };
}

export function resetBreaker() {
  breaker.failures = 0;
  breaker.openUntil = 0;
}
