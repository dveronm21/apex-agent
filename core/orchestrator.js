// core/orchestrator.js — Orquestador con dos modos: "classic" (plan→exec→critic) y "autonomous" (ReAct).
import crypto from "node:crypto";
import { planner } from "./agents/planner.js";
import { executor } from "./agents/executor.js";
import { critic } from "./agents/critic.js";
import { debate } from "./agents/debate.js";
import { decompose, looksComplex } from "./agents/decomposer.js";
import { runTool } from "./tools/index.js";
import { runAgent } from "./runtime/react_loop.js";
import { ltmWrite } from "./memory/store.js";

export async function runSystem(objective, opts = {}) {
  const mode = opts.mode || "autonomous";
  const sessionId = opts.sessionId || crypto.randomBytes(5).toString("hex");

  const emit = opts.emit || (() => {});

  if (mode === "autonomous") {
    // Pre-paso: si parece complejo, activamos modo "project" con decomposer.
    if (looksComplex(objective)) {
      emit({ type: "orchestrator", info: "objetivo complejo detectado — modo project" });
      const plan = await decompose(objective);
      if (plan) {
        emit({ type: "plan", plan });
        const ctx = { sessionId };
        const results = {};  // path -> {ok, error, bytes}

        async function generate(file, attempt) {
          const fullPath = `${plan.root}/${file.path}`;
          const reinforcement = attempt > 1
            ? `\n\n[INTENTO ${attempt}] El intento anterior falló. Genera el archivo COMPLETO y FUNCIONAL desde cero. Solo código, sin markdown, sin explicaciones.`
            : "";
          emit({ type: "action", tool: "code.generate", args: { path: fullPath, attempt } });
          const out = await runTool("code.generate", {
            path: fullPath,
            spec: `${file.spec}\n\nContexto del proyecto: ${plan.stack || ""}\nObjetivo del usuario: ${objective}${reinforcement}`
          }, ctx);
          emit({ type: "observation", ok: out.ok !== false, preview: JSON.stringify(out).slice(0, 300) });
          results[file.path] = out;
          return out;
        }

        // Primera pasada
        for (const f of plan.files) await generate(f, 1);

        // Self-repair: reintentar los que fallaron (máximo 1 vez)
        const failed = plan.files.filter(f => !results[f.path] || results[f.path].ok === false);
        if (failed.length) {
          emit({ type: "orchestrator", info: `self-repair: reintento ${failed.length} archivos` });
          for (const f of failed) await generate(f, 2);
        }

        // Evaluar éxito global
        const stillFailed = plan.files.filter(f => !results[f.path] || results[f.path].ok === false);
        const okFiles = plan.files.length - stillFailed.length;

        // PostActions solo si >=80% de archivos OK
        const completionRate = okFiles / Math.max(1, plan.files.length);
        if (completionRate >= 0.8) {
          for (const pa of (plan.postActions || [])) {
            if (pa.kind === "zip") {
              const zipArgs = { source: pa.source || plan.root, out: pa.out || `${plan.root}.zip` };
              emit({ type: "action", tool: "archive.zip", args: zipArgs });
              const out = await runTool("archive.zip", zipArgs, ctx);
              emit({ type: "observation", ok: out.ok !== false, preview: JSON.stringify(out).slice(0, 300) });
            } else if (pa.kind === "shell" && pa.cmd) {
              emit({ type: "action", tool: "shell.exec", args: { cmd: pa.cmd } });
              const out = await runTool("shell.exec", { cmd: pa.cmd }, ctx);
              emit({ type: "observation", ok: out.ok !== false, preview: JSON.stringify(out).slice(0, 300) });
            }
          }
        } else {
          emit({ type: "orchestrator", info: `${stillFailed.length} archivos fallaron; omito postActions` });
        }

        const final = stillFailed.length === 0
          ? `Proyecto "${plan.root}" generado (${okFiles}/${plan.files.length} archivos). Stack: ${plan.stack || "n/a"}.`
          : `Proyecto "${plan.root}" parcial: ${okFiles}/${plan.files.length} archivos OK. Fallaron: ${stillFailed.map(f => f.path).join(", ")}.`;

        if (stillFailed.length === 0) {
          await ltmWrite({ sessionId, objective, summary: final, steps: plan.files.length });
        }
        emit({ type: "final", final });
        emit({ type: "end", steps: plan.files.length });
        return { sessionId, mode: "project", plan, final, results };
      }
      emit({ type: "orchestrator", info: "decompose falló, cae a ReAct libre" });
    }
    return runAgent({ sessionId, objective, emit });
  }

  // Modo clásico (retrocompatible con v1 pero endurecido)
  const plan = await planner(objective);
  if (plan.intent === "chat") {
    await ltmWrite({ sessionId, objective, summary: plan.answer, steps: 0 });
    return { sessionId, mode, plan, result: plan.answer, review: { verdict: "ok", score: 10 } };
  }

  let result = await executor(plan);
  // Modo clásico: usar debate multi-agente en lugar de critic único
  let review = await debate(objective, result);

  if (review.verdict === "improve") {
    const refined = { ...plan, steps: plan.steps.map(s => `${s} (refinar con: ${review.suggestions?.[0] || "más detalle"})`) };
    result = await executor(refined);
    review = await debate(objective, result);
  }

  await ltmWrite({ sessionId, objective, summary: result.slice(0, 500), steps: plan.steps.length });
  return { sessionId, mode, plan, result, review };
}
