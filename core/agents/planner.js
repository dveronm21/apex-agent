// core/agents/planner.js — Planner estructurado con clasificación de intent y recuerdo LTM.
import { askStrictJSON, LLMError } from "../llm.js";
import { ltmSearch } from "../memory/store.js";

const SYSTEM = `Eres un agente planner. Devuelves SIEMPRE JSON válido.
- Si el input es saludo o pregunta casual: { "intent": "chat", "answer": "<respuesta breve>" }
- Si es un objetivo/tarea: { "intent": "task", "steps": ["1. ...", "2. ...", ...], "reasoning": "<breve>" }
Máximo 5 pasos, concretos y verificables. No inventes URLs ni hechos.`;

export async function planner(objective) {
  const memoryHits = await ltmSearch(objective, 3);
  const memCtx = memoryHits.length
    ? `\nMemoria previa relevante:\n${memoryHits.map(r => `- ${r.objective}: ${r.summary}`).join("\n")}`
    : "";

  const prompt = `${SYSTEM}

Objetivo del usuario:
${objective}
${memCtx}

Responde SOLO con un objeto JSON.`;

  let obj;
  try {
    obj = await askStrictJSON(prompt);
  } catch (e) {
    const reason = e instanceof LLMError ? `LLM no disponible (${e.kind})` : `LLM error: ${e.message}`;
    return { intent: "chat", answer: `No pude planificar: ${reason}.` };
  }
  if (!obj || typeof obj !== "object") {
    return { intent: "task", steps: [`1. ${objective}`], reasoning: "fallback: LLM no devolvió JSON" };
  }
  if (obj.intent === "chat" && typeof obj.answer === "string") return obj;
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    return { intent: "task", steps: [`1. ${objective}`], reasoning: "fallback: sin pasos" };
  }
  obj.intent = "task";
  obj.steps = obj.steps.slice(0, 5).map((s, i) => /^\d+\./.test(s.trim()) ? s : `${i + 1}. ${s}`);
  return obj;
}
