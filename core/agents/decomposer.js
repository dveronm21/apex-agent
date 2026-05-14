// core/agents/decomposer.js — Orchestrator-Decomposer.
// Convierte un objetivo complejo en un plan concreto de archivos+comandos (HTN simplificado).
import { askStrictJSON } from "../llm.js";

const COMPLEX_HINTS = [
  /crea(r)?\s+(un|una)?\s*(proyecto|app|aplicaci[oó]n|juego|web|api|servicio|sistema|bot)/i,
  /empaquet/i, /\bzip\b/i, /\bscaffold\b/i, /refactor/i,
  /multi[- ]?archivo/i, /\breact\b/i, /\bvue\b/i, /\bnode\b/i,
  /\bfastapi\b/i, /\bflask\b/i, /\bpython\b/i, /\bninja\b/i, /\barcade\b/i
];

export function looksComplex(objective) {
  const t = String(objective || "");
  if (t.length > 120) return true;
  return COMPLEX_HINTS.some(re => re.test(t));
}

const SYS = `Eres un arquitecto de software. Recibes un objetivo del usuario y devuelves un PLAN JSON listo para ejecutar.

DEVUELVE EXACTAMENTE:
{
  "root": "<carpeta raíz del proyecto, kebab-case>",
  "stack": "<tecnologías, 1 línea>",
  "files": [
    { "path": "<ruta relativa SOLO con extensiones de texto>", "spec": "<qué contenido debe tener ese archivo, específico y accionable>" }
  ],
  "postActions": [
    { "kind": "shell" | "zip", "cmd": "...", "source": "...", "out": "..." }
  ]
}

REGLAS DURAS:
- PROHIBIDO incluir archivos binarios (.png, .jpg, .jpeg, .gif, .ico, .mp3, .wav, .mp4, .ttf, .woff, .pdf, .exe, .zip).
  Un LLM NO puede generar contenido binario.
- Si el proyecto necesita "sprites" o "imágenes", los archivos de código deben DIBUJARLAS con primitivas:
    HTML5 Canvas: ctx.fillRect, ctx.arc, ctx.drawImage sobre OffscreenCanvas generado, SVG inline, emojis como ⚔️🥷👹.
    Pygame: pygame.draw.rect, pygame.draw.circle, pygame.Surface con fill.
    CSS puro / SVG inline para interfaces.
- Audio: usar Web Audio API con osciladores, o pygame.mixer.Sound con buffers sintéticos.
- Entre 3 y 10 archivos. Cada archivo auto-contenido y COMPLETO (no stubs, no TODOs).
- README.md SIEMPRE incluido con cómo correr el proyecto.
- Si el objetivo menciona "empaquetar" o "zip", añade { "kind": "zip", "source": "<root>", "out": "<root>.zip" } en postActions.
- No inventes URLs ni librerías externas que no uses explícitamente.`;

// Extensiones que NO puede generar un LLM
const BINARY_EXT = /\.(png|jpe?g|gif|bmp|webp|ico|svg\.png|mp3|wav|ogg|mp4|webm|mov|ttf|otf|woff2?|pdf|exe|zip|tar|gz|7z|rar|psd|ai|sketch|fig)$/i;

export async function decompose(objective) {
  const prompt = `${SYS}

OBJETIVO:
${objective}

JSON:`;
  let plan;
  try {
    plan = await askStrictJSON(prompt);
  } catch {
    return null; // Orchestrator caerá a ReAct libre.
  }
  if (!plan || typeof plan !== "object") return null;
  if (!plan.root || !Array.isArray(plan.files) || plan.files.length === 0) return null;
  // sanitizar
  plan.root = String(plan.root).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60) || "project";
  plan.files = plan.files
    .filter(f => f && f.path && f.spec)
    .filter(f => !BINARY_EXT.test(String(f.path)))   // ANTI-BINARIO
    .slice(0, 12)
    .map(f => ({ path: String(f.path), spec: String(f.spec) }));
  plan.postActions = Array.isArray(plan.postActions) ? plan.postActions.slice(0, 5) : [];
  return plan;
}
