// core/runtime/react_loop.js — ReAct autónomo: Think → Act (tool) → Observe → Repeat.
// T3: Reflexion loop — lección tras cada fallo, inyectada en el prompt siguiente.
// T7: Auto-evolución — lecciones persistentes entre sesiones (Live-SWE-agent pattern).
import crypto from "node:crypto";
import { ask, askJSON, LLMError } from "../llm.js";
import { listTools, toolsPromptCatalog, runTool } from "../tools/index.js";
import { Scratchpad, saveArtifact, ltmWrite, saveEvolutionLesson, loadEvolutionLessons } from "../memory/store.js";
import { Stop } from "../safety/guard.js";

const MAX_STEPS = Number(process.env.APEX_MAX_STEPS || 12);
const MAX_REPEATS = 2;
const MAX_TOOL_CALLS = 3;
const MAX_OBS_IN_CONTEXT = 1200;

const SYS_BASE = `Eres APEX, un agente autónomo en un loop ReAct.
En CADA paso devuelves UN ÚNICO objeto JSON, con una de estas dos formas EXACTAS:

  { "thought": "<1 oración>", "tool": "<nombre.exacto>", "args": { "<clave>": "<valor>" } }
o
  { "thought": "<1 oración>", "final": "<respuesta final>" }

EJEMPLOS VÁLIDOS:
  { "thought": "listo la carpeta", "tool": "fs.list", "args": { "dir": "." } }
  { "thought": "creo la carpeta", "tool": "fs.mkdir", "args": { "path": "apex_test" } }
  { "thought": "creo el archivo", "tool": "fs.write", "args": { "path": "apex_test/notas.txt", "content": "hola" } }
  { "thought": "ejecuto el archivo", "tool": "code.run", "args": { "path": "suma.js" } }
  { "thought": "ya tengo lo pedido", "tool": "agent.finish", "args": { "answer": "Archivo creado." } }

REGLAS DURAS:
- "args" contiene VALORES DIRECTOS. MAL: {"path":{"type":"string","value":"X"}}. BIEN: {"path":"X"}.
- "tool" es UNO de los nombres EXACTOS del catálogo. No abrevies.
- Si generás código, usa code.run para verificar que funciona antes de hacer agent.finish.
- Si no tienes tool adecuada, devuelve "final" explicando la limitación. NO inventes URLs ni datos.
- No repitas tool+args idénticos. Si la observación fue error, cambia estrategia.
- El workspace es SOLO /app/data/workspace (sandbox).`;

function buildSYS(evolutionLessons) {
  if (!evolutionLessons.length) return SYS_BASE;
  const lessonBlock = evolutionLessons
    .slice(0, 5)
    .map((l, i) => `  ${i + 1}. [${l.failureType}] ${l.lesson}`)
    .join("\n");
  return `${SYS_BASE}

LECCIONES APRENDIDAS EN SESIONES ANTERIORES (aplica estas correcciones):
${lessonBlock}`;
}

function hashCall(name, args) {
  return crypto.createHash("sha1").update(name + "|" + JSON.stringify(args || {})).digest("hex").slice(0, 10);
}

function renderHistory(scratch) {
  return scratch.entries.map((e, i) => {
    if (e.kind === "thought")      return `#${i} THOUGHT: ${e.content}`;
    if (e.kind === "action")       return `#${i} ACTION: ${e.content}`;
    if (e.kind === "observation")  return `#${i} OBSERVATION: ${e.content}`;
    if (e.kind === "lesson")       return `#${i} REFLEXION: ${e.content}`;
    return `#${i} ${e.kind.toUpperCase()}: ${e.content}`;
  }).join("\n");
}

// Genera una lección de 1 oración a partir de un fallo. Fire-and-forget si el LLM falla.
async function reflexion(tool, obsText) {
  const prompt = `El agente acaba de recibir un error al llamar a la herramienta "${tool}".
Resultado: ${obsText.slice(0, 600)}

En UNA oración corta, ¿qué debería hacer diferente la próxima vez para evitar este error?
Responde SOLO con la lección, sin preámbulo.`;
  try {
    const lesson = await ask(prompt, { temperature: 0.1 });
    return typeof lesson === "string" && lesson.trim() ? lesson.trim() : null;
  } catch {
    return null;
  }
}

export async function runAgent({ sessionId, objective, emit = () => {} }) {
  // Cargar lecciones de evolución antes de iniciar
  const evolutionLessons = await loadEvolutionLessons(5).catch(() => []);
  const SYS = buildSYS(evolutionLessons);

  const scratch = new Scratchpad(sessionId);
  const catalog = toolsPromptCatalog();
  const callHistory = [];
  let finalAnswer = null;
  let stepIndex = 0;
  let failureCount = 0;

  scratch.add("objective", objective);
  emit({ type: "start", sessionId, objective, maxSteps: MAX_STEPS });

  try {
    while (stepIndex < MAX_STEPS) {
      if (Stop.isRequested(sessionId)) {
        const reason = Stop.state(sessionId)?.reason || "stop";
        emit({ type: "stopped", reason });
        scratch.add("system", `STOP honored (${reason})`);
        break;
      }

      const prompt = `${SYS}

HERRAMIENTAS DISPONIBLES:
${catalog}

OBJETIVO:
${objective}

HISTORIAL:
${renderHistory(scratch)}

Paso ${stepIndex + 1}/${MAX_STEPS}. Devuelve JSON.`;

      let decision;
      try {
        decision = await askJSON(prompt, { temperature: 0.2 });
      } catch (e) {
        const why = e instanceof LLMError ? `LLM no disponible (${e.kind})` : e.message;
        scratch.add("system", `LLM error en paso ${stepIndex + 1}: ${why}`);
        emit({ type: "error", error: why });
        finalAnswer = `LLM no disponible: ${why}. Abortando.`;
        break;
      }
      if (!decision || typeof decision !== "object") {
        scratch.add("system", "decision inválida; forzando finish");
        finalAnswer = "No pude producir una decisión válida. Abortando.";
        break;
      }

      if (typeof decision.final === "string" && decision.final.trim()) {
        scratch.add("thought", decision.thought || "");
        finalAnswer = decision.final.trim();
        emit({ type: "final", final: finalAnswer });
        break;
      }

      const tool = decision.tool;
      const args = decision.args || {};
      if (!tool) {
        scratch.add("system", "sin tool ni final; abortando");
        finalAnswer = "El agente no propuso una acción válida.";
        break;
      }

      const h = hashCall(tool, args);
      const lastTwo = callHistory.slice(-MAX_REPEATS).map(c => c.hash);
      const repeating = lastTwo.length === MAX_REPEATS && lastTwo.every(x => x === h);
      if (repeating) {
        scratch.add("system", `bucle detectado en ${tool}; forzando finish.`);
        emit({ type: "loop-break", tool });
        finalAnswer = `El loop repitió ${tool} sin progreso.`;
        break;
      }

      const toolCount = callHistory.filter(c => c.tool === tool).length;
      if (toolCount >= MAX_TOOL_CALLS) {
        scratch.add("observation",
          `AVISO: "${tool}" ya fue llamado ${toolCount} veces. BLOQUEADO. Usa otro tool o agent.finish.`);
        emit({ type: "tool-blocked", tool, count: toolCount });
        stepIndex++;
        continue;
      }
      callHistory.push({ hash: h, tool, step: stepIndex });

      scratch.add("thought", decision.thought || "");
      scratch.add("action", `${tool} ${JSON.stringify(args)}`);
      emit({ type: "action", step: stepIndex + 1, tool, args });

      const obs = await runTool(tool, args, { sessionId });
      let obsText = JSON.stringify(obs);

      // Memory Pointer Pattern
      if (obsText.length > MAX_OBS_IN_CONTEXT) {
        const ref = await saveArtifact(sessionId, `obs_${stepIndex}`, obsText);
        obsText = `{"ok":${obs.ok !== false},"artifact":"${ref.ref}","size":${ref.size},"preview":${JSON.stringify(obsText.slice(0, 400))}}`;
      }

      scratch.add("observation", obsText);
      emit({ type: "observation", step: stepIndex + 1, ok: obs.ok !== false, preview: obsText.slice(0, 400) });

      // Reflexion loop: si el tool falló, generar lección y añadirla al contexto
      if (obs.ok === false) {
        failureCount++;
        const lesson = await reflexion(tool, obsText);
        if (lesson) {
          scratch.add("lesson", lesson);
          emit({ type: "reflexion", step: stepIndex + 1, lesson });
        }
      }

      if (tool === "agent.finish" && obs.ok) {
        finalAnswer = obs.final || "";
        emit({ type: "final", final: finalAnswer });
        break;
      }
      stepIndex++;
    }

    let success = true;
    if (!finalAnswer) {
      finalAnswer = "Se agotó el presupuesto de pasos sin respuesta final.";
      success = false;
      emit({ type: "budget-exhausted" });
    }

    // Long-term memory (solo éxitos reales)
    const looksLikeFailure =
      !success ||
      /^se agot|no pude|no sé|unknown tool|error:/i.test(finalAnswer);

    if (!looksLikeFailure) {
      await ltmWrite({ sessionId, objective, summary: finalAnswer.slice(0, 500), steps: stepIndex + 1 });
    }

    // Auto-evolución: si hubo fallos repetidos, guardar lección consolidada
    if (failureCount >= 2 || looksLikeFailure) {
      const lessons = scratch.entries.filter(e => e.kind === "lesson");
      if (lessons.length) {
        const consolidated = lessons.map(l => l.content).join(" | ").slice(0, 400);
        await saveEvolutionLesson({
          sessionId,
          objective,
          lesson: consolidated,
          failureType: looksLikeFailure ? "goal_failure" : "partial_failure"
        }).catch(() => {});
        emit({ type: "evolution-saved", lessons: lessons.length });
      }
    }

    emit({ type: "end", steps: stepIndex + 1 });
    return {
      sessionId,
      objective,
      steps: stepIndex + 1,
      final: finalAnswer,
      trace: scratch.entries
    };
  } finally {
    Stop.clear(sessionId);
  }
}
