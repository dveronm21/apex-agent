// core/agents/debate.js — Critic multi-agente: Debater-Pro / Debater-Contra / Judge.
// Patrón PROClaim/DebateCV 2026: dos posiciones adversariales + moderador que pondera.
// +4% accuracy sobre single critic (Agent+Critic paper, arxiv 2602.13213).
import { askJSON, askStrictJSON, LLMError } from "../llm.js";

const VERDICT_VALID = new Set(["ok", "improve", "fail"]);

function safeVerdict(obj, fallback = "fail") {
  if (!obj || typeof obj !== "object") return { verdict: fallback, score: 0, issues: [], suggestions: [] };
  if (!VERDICT_VALID.has(obj.verdict)) obj.verdict = fallback;
  if (typeof obj.score !== "number" || obj.score < 0 || obj.score > 10) obj.score = 0;
  if (!Array.isArray(obj.issues)) obj.issues = [];
  if (!Array.isArray(obj.suggestions)) obj.suggestions = [];
  return obj;
}

async function debaterPro(objective, result) {
  const prompt = `Eres el Abogado Defensor del resultado. Tu rol es argumentar a FAVOR de que el resultado cumple el objetivo.
Devuelve JSON: { "verdict": "ok" | "improve", "score": 0..10, "strengths": ["..."], "issues": ["..."] }

Objetivo: ${objective}
Resultado: ${String(result).slice(0, 3000)}
JSON:`;
  try {
    const obj = await askJSON(prompt, { temperature: 0.2 });
    return safeVerdict(obj, "improve");
  } catch (e) {
    const why = e instanceof LLMError ? e.kind : e.message;
    return { verdict: "fail", score: 0, strengths: [], issues: [`debater_pro LLM error: ${why}`] };
  }
}

async function debaterContra(objective, result) {
  const prompt = `Eres el Fiscal crítico del resultado. Tu rol es encontrar TODOS los fallos y razones por las que el resultado NO cumple el objetivo.
Devuelve JSON: { "verdict": "improve" | "fail", "score": 0..10, "issues": ["..."], "suggestions": ["..."] }

Objetivo: ${objective}
Resultado: ${String(result).slice(0, 3000)}
JSON:`;
  try {
    const obj = await askJSON(prompt, { temperature: 0.2 });
    return safeVerdict(obj, "fail");
  } catch (e) {
    const why = e instanceof LLMError ? e.kind : e.message;
    return { verdict: "fail", score: 0, issues: [`debater_contra LLM error: ${why}`], suggestions: [] };
  }
}

async function judge(objective, result, pro, contra) {
  const prompt = `Eres el Juez imparcial. Evalúa el resultado teniendo en cuenta los argumentos de ambos debaters.

OBJETIVO: ${objective}
RESULTADO: ${String(result).slice(0, 2000)}

ARGUMENTOS A FAVOR (score ${pro.score}/10):
Fortalezas: ${(pro.strengths || []).join("; ") || "ninguna"}
Problemas menores: ${(pro.issues || []).join("; ") || "ninguno"}

ARGUMENTOS EN CONTRA (score ${contra.score}/10):
Problemas: ${(contra.issues || []).join("; ") || "ninguno"}
Sugerencias: ${(contra.suggestions || []).join("; ") || "ninguna"}

Emite un veredicto FINAL ponderando ambas posiciones.
Devuelve JSON: { "verdict": "ok" | "improve" | "fail", "score": 0..10, "issues": ["..."], "suggestions": ["..."], "confidence": 0..1 }
JSON:`;
  try {
    const obj = await askStrictJSON(prompt);
    const v = safeVerdict(obj, "fail");
    if (typeof v.confidence !== "number" || v.confidence < 0 || v.confidence > 1) v.confidence = 0.5;
    return v;
  } catch (e) {
    const why = e instanceof LLMError ? e.kind : e.message;
    // Judge falla: colapsar de forma conservadora al veredicto más pesimista
    const worst = (pro.score + contra.score) / 2 < 5 ? "fail" : "improve";
    return {
      verdict: worst,
      score: Math.round((pro.score + contra.score) / 2),
      issues: [`judge LLM error: ${why}`, ...(contra.issues || [])],
      suggestions: contra.suggestions || [],
      confidence: 0.3
    };
  }
}

/**
 * Evaluación multi-agente adversarial de un resultado.
 * @returns {{ verdict, score, issues, suggestions, confidence, debate: {pro, contra} }}
 */
export async function debate(objective, result) {
  const [pro, contra] = await Promise.all([
    debaterPro(objective, result),
    debaterContra(objective, result)
  ]);

  const verdict = await judge(objective, result, pro, contra);
  return {
    ...verdict,
    debate: { pro, contra }
  };
}
