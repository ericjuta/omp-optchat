/** Run with bun evals/compressor/density-examples.ts. No external inputs. */
import { mergeDensity } from "./density.ts";

const note = "The review is still open. Check the draft before sharing it. ";
const names = "src/orbit/PlanCache.ts --no-write ORBIT_STALE_17 planCacheKey v2.3.4 #918";
const files = "lib/sky/maps.json sky_map_v4 --dry-run src/atlas/MapView.ts ERR_MAP_MISSING";
const multilingual = "草稿を公開しないでください。 Vérifier le café ☕. ";

export const examples = [
  { name: "short", left: "user: Keep the draft.", right: "talk: Noted." },
  { name: "prose", left: `user: ${note.repeat(5)}`, right: `talk: ${note.repeat(5)}` },
  { name: "full children", left: `user: ${note.repeat(8)}`, right: `talk: ${note.repeat(8)}` },
  { name: "multilingual", left: `user: ${multilingual.repeat(5)}`, right: `talk: ${note.repeat(5)}` },
  { name: "code", left: `user: Do not rename ${names}. ${note.repeat(3)}`, right: `echo: ${files} ${note.repeat(3)}` },
  { name: "both", left: `user: Keep ${names}. ${multilingual.repeat(3)}`, right: `echo: ${files} ${note.repeat(3)}` },
  { name: "one repeated path", left: `tool: ${"src/orbit/PlanCache.ts ".repeat(14)}`, right: `echo: ${note.repeat(5)}` },
] as const;

if (import.meta.main) {
  const previews = examples.map(({ name, left, right }) => ({ name, ...mergeDensity(`${left}\n${right}`) }));
  console.log(JSON.stringify({ providerCalls: 0, previews }, null, 2));
}
