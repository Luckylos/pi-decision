/** Default UTF-8 JSON byte budget for one evaluation request; the tool and the client share it. */
export const DEFAULT_MAX_INPUT_BYTES = 65_536;

/** Default UTF-8 JSON byte budget for local 128K-context evaluations (2 MiB). */
export const LOCAL_MAX_INPUT_BYTES = 2_097_152;

/** Questions one request may ask. More than this needs `chunkEvaluationRequest`, which splits and fans out. */
export const DEFAULT_MAX_QUESTIONS = 32;

/** What one request may ask on a backend. A backend can only narrow the schema's own bounds, never widen them. */
export interface BackendLimits {
  /** Questions in one request. */
  readonly maxQuestions: number;
  /** Options in one Choice question, at least. */
  readonly minChoiceOptions: number;
  /** Options in one Choice question, at most. */
  readonly maxChoiceOptions: number;
  /** Levels in one Score rubric, at most. */
  readonly maxScoreLevels: number;
}

/** The schema's own bounds: the limits of a backend that declares none. */
export const DEFAULT_BACKEND_LIMITS: BackendLimits = Object.freeze({ maxQuestions: DEFAULT_MAX_QUESTIONS, minChoiceOptions: 1, maxChoiceOptions: 64, maxScoreLevels: 32 });
