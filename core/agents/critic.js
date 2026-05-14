// core/agents/critic.js — Crítica estructurada (reflection) con JSON. Fail-safe.
// Endurecido en T2: cualquier anomalía (LLM caído, JSON inválido, verdict desconocido)
// colapsa a "fail" en vez de "ok". Motivación: un critic que se declara "ok" ante
// fallos propios enmascara bugs del executor y alimenta loops de auto-confirmación.
import { askJSON, LLMError } from "../llm.js";

export async function critic(objective, result) {
  const prompt = `Eres un crítico estricto. Evalúa si el resultado cumple el objetivo.
Devuelve JSON: { "verdict": "ok" | "improve" | "fail", "score": 0..10, "issues": ["..."], "suggestions": ["..."] }

Objetivo:
${objective}

Resultado:
${String(result).slice(0, 4000)}

JSON:`;

  let obj;
  try {
    obj = await askJSON(prompt, { temperature: 0 });
  } catch (e) {
    const msg = e instanceof LLMError ? `LLM no disponible (${e.kind})` : `LLM error: ${e.message}`;
    return { verdict: "fail", score: 0, issues: [msg], suggestions: [] };
  }

  if (!obj || typeof obj !== "object") {
    return {
      verdict: "fail",
      score: 0,
      issues: ["critic LLM devolvió JSON inválido"],
      suggestions: []
    };
  }

  if (!["ok", "improve", "fail"].includes(obj.verdict)) {
    return {
      verdict: "fail",
      score: typeof obj.score === "number" ? obj.score : 0,
      issues: [
        ...(Array.isArray(obj.issues) ? obj.issues : []),
        `verdict desconocido "${obj.verdict}" — forzado a fail`
      ],
      suggestions: Array.isArray(obj.suggestions) ? obj.suggestions : []
    };
  }

  if (typeof obj.score !== "number") obj.score = 0;
  if (!Array.isArray(obj.issues)) obj.issues = [];
  if (!Array.isArray(obj.suggestions)) obj.suggestions = [];
  return obj;
}
