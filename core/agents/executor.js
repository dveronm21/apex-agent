// core/agents/executor.js — Ejecución por paso (modo clásico, sin tools).
// NOTA de deuda técnica (auditoría 2026-04-20): este executor sólo invoca al LLM y no
// usa herramientas — cualquier "resultado" es texto generado, no efecto real. Se
// conserva por compatibilidad con el modo "classic"; el camino recomendado es
// mode=autonomous (ReAct) o mode=project (decomposer + code.generate).
// T2: si el LLM falla, marcamos el paso como error explícito para que critic lo
// detecte en vez de que el executor entregue string placeholder.
import { askCreative, LLMError } from "../llm.js";

export async function executor(plan) {
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  if (!steps.length) return String(plan.answer || plan.reasoning || "");

  const outs = [];
  for (const step of steps) {
    let text;
    try {
      text = await askCreative(
        `Agente ejecutor. Produce una salida CONCRETA y BREVE para el paso.
No inventes hechos específicos; si no sabes, dilo.

Paso: ${step}

Salida:`
      );
    } catch (e) {
      const reason = e instanceof LLMError ? `LLM no disponible (${e.kind})` : `error: ${e.message}`;
      text = `[ERROR: ${reason}]`;
    }
    outs.push(`STEP: ${String(step).trim()}\nRESULT: ${String(text).trim()}`);
  }
  return outs.join("\n\n");
}
