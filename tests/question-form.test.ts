import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAnswers,
  dismissSubmitsEmpty,
  EMPTY_ANSWER,
  isAnswered,
  parseQuestions,
  toggleOption,
  typeAnswer,
} from "../shared/question-form";

const input = {
  questions: [
    { question: "Which one?", header: "Pick", options: [{ label: "A" }, { label: "B" }], allowOther: true },
    { question: "Which ones?", header: "Many", options: [{ label: "X" }, { label: "Y" }], multiSelect: true, allowOther: true },
  ],
};

test("only well-formed question requests become a form", () => {
  assert.equal(parseQuestions({ kind: "question", input })?.length, 2);
  assert.equal(parseQuestions({ kind: "tool", input }), null);
  assert.equal(parseQuestions({ kind: "question", input: { questions: [] } }), null);
  assert.equal(parseQuestions({ kind: "question", input: { questions: [{ question: "?" }] } }), null);
});

test("each option selects itself and answers use Paseo's keys", () => {
  const [one, many] = parseQuestions({ kind: "question", input })!;
  const first = toggleOption(one, toggleOption(one, EMPTY_ANSWER, 1), 0);
  const both = typeAnswer(many, toggleOption(many, toggleOption(many, EMPTY_ANSWER, 1), 0), " Z ");
  assert.deepEqual(buildAnswers([one, many], [first, both]), {
    Pick: "A",
    "Which one?": "A",
    Many: "X, Y, Z",
    "Which ones?": "X, Y, Z",
  });
});

test("a single choice replaces a typed answer but keeps its text", () => {
  const [one] = parseQuestions({ kind: "question", input })!;
  const typed = typeAnswer(one, toggleOption(one, EMPTY_ANSWER, 0), "other");
  assert.deepEqual(typed, { selected: [], text: "other" });
  const picked = toggleOption(one, typed, 1);
  assert.deepEqual(picked, { selected: [1], text: "other" });
  assert.equal(buildAnswers([one], [picked]).Pick, "B");
  assert.equal(buildAnswers([one], [toggleOption(one, picked, 1)]).Pick, "other");
  assert.equal(isAnswered(one, EMPTY_ANSWER), false);
  assert.equal(isAnswered(one, typeAnswer(one, EMPTY_ANSWER, "  ")), false);
});

test("skipping an optional text prompt sends an empty answer", () => {
  const questions = parseQuestions({
    kind: "question",
    input: { questions: [{ question: "Notes?", header: "Notes", options: [], allowEmpty: true }] },
  })!;
  assert.equal(dismissSubmitsEmpty(questions), true);
  assert.deepEqual(buildAnswers(questions, []), { Notes: "", "Notes?": "" });
});
