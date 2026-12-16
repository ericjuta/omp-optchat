import type { CompactionRequest } from '../../src/memory.ts';
import { RULER } from '../../src/prompts.ts';

const base = '(about 70 words), the length of this ruler:';
const lead = 'Combine repeated facts first. Keep distinct decisions, directives and source tags. Use this byte ruler:';

/** Replay only. Use the builder’s whole-merge measurement, never parse quoted data. */
export function risk825Instruction({ meta, instruction, mergeSample, feedback }: CompactionRequest): string {
  if (meta.node !== 'merge' || meta.attempt !== 1 || meta.retry !== null || feedback.length ||
      mergeSample?.limitBytes !== 512 || !(mergeSample.level > 0 && mergeSample.sourceBytes >= 825)) return instruction;
  const [task, estimate, ruler] = instruction.split('\n', 3);
  if (!/^Compaction: merge lines \d+\+\d+ and \d+\+\d+, adjacent, into one line of at most 512 bytes$/.test(task!) ||
      estimate !== base || ruler !== RULER) return instruction;
  return instruction.replace(base, lead);
}
