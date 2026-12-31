/** Offline only. No case label or answer is an input to a context policy. */
export type RecordText = { kind: 'user' | 'talk' | 'tool' | 'echo' | 'note' | 'work'; text: string; resultFor?: number };
export type Piece = { start: number; n: number; text: string; originalOffset?: number };
export type History = {
  messages: RecordText[];
  view: Piece[];
  /** Key `${start}:${n}`. Contains existing summaries, including built leaves. */
  nodes: Map<string, string>;
};
export type Context = { pieces: Piece[]; bytes: number; prefixBytes: number };
