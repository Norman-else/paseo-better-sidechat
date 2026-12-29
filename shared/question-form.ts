import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

export interface FormQuestion {
  question: string;
  header: string;
  options: { label: string; description?: string; preview?: string }[];
  multiSelect: boolean;
  allowOther: boolean;
  allowEmpty: boolean;
  placeholder?: string;
  dismissLabel?: string;
}

/** One entry per question: chosen option indexes and the typed answer. */
export interface FormAnswer {
  selected: readonly number[];
  text: string;
}

export const EMPTY_ANSWER: FormAnswer = { selected: [], text: "" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const optionalString = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Returns null for anything that is not a well-formed question, so the plain banner is used. */
export function parseQuestions(
  request: Pick<AgentPermissionRequest, "kind" | "input">,
): FormQuestion[] | null {
  const raw = request.kind === "question" ? request.input?.questions : undefined;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const valid = raw.every(
    (q) =>
      isRecord(q) &&
      typeof q.question === "string" &&
      typeof q.header === "string" &&
      Array.isArray(q.options) &&
      q.options.every((o) => isRecord(o) && typeof o.label === "string"),
  );
  if (!valid) return null;
  return (raw as Record<string, unknown>[]).map((q) => ({
    question: q.question as string,
    header: q.header as string,
    options: (q.options as Record<string, unknown>[]).map((o) => ({
      label: o.label as string,
      description: optionalString(o.description),
      preview: optionalString(o.preview),
    })),
    multiSelect: q.multiSelect === true,
    allowOther: q.allowOther === true || q.isOther === true,
    allowEmpty: q.allowEmpty === true,
    placeholder: optionalString(q.placeholder),
    dismissLabel: optionalString(q.dismissLabel),
  }));
}

export const showsTextInput = (q: FormQuestion) => q.options.length === 0 || q.allowOther;

export function toggleOption(q: FormQuestion, answer: FormAnswer, index: number): FormAnswer {
  const has = answer.selected.includes(index);
  if (q.multiSelect) {
    return {
      ...answer,
      selected: has
        ? answer.selected.filter((i) => i !== index)
        : [...answer.selected, index].sort((a, b) => a - b),
    };
  }
  // Only one of them is the answer, but the typed text stays so a mis-tap cannot lose it.
  return { ...answer, selected: has ? [] : [index] };
}

export function typeAnswer(q: FormQuestion, answer: FormAnswer, text: string): FormAnswer {
  return { selected: !q.multiSelect && text.length > 0 ? [] : answer.selected, text };
}

/** A picked single choice is sent instead of the typed text, which is only kept. */
export const textReplaced = (q: FormQuestion, answer: FormAnswer) =>
  !q.multiSelect && answer.selected.length > 0;

export function isAnswered(q: FormQuestion, answer: FormAnswer): boolean {
  if (answer.selected.length > 0) return true;
  return showsTextInput(q) && (answer.text.trim().length > 0 || q.allowEmpty);
}

/** Paseo's answer format: keyed by both header and full question text. */
export function buildAnswers(
  questions: readonly FormQuestion[],
  answers: readonly FormAnswer[],
): Record<string, string> {
  const result: Record<string, string> = {};
  questions.forEach((q, index) => {
    const answer = answers[index] ?? EMPTY_ANSWER;
    const parts = answer.selected.map((i) => q.options[i].label);
    const text = showsTextInput(q) && !textReplaced(q, answer) ? answer.text.trim() : "";
    if (text) parts.push(text);
    if (parts.length === 0 && !(q.allowEmpty && q.options.length === 0)) return;
    result[q.header] = parts.join(", ");
    result[q.question] = parts.join(", ");
  });
  return result;
}

/** Dismissing a purely optional text prompt submits it empty instead of denying it. */
export const dismissSubmitsEmpty = (questions: readonly FormQuestion[]) =>
  questions.every((q) => q.allowEmpty && q.options.length === 0);
