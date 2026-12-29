import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Markdown, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import { useState } from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import type { HostAppearanceSettings } from "../shared/appearance";
import {
  buildAnswers,
  dismissSubmitsEmpty,
  EMPTY_ANSWER,
  type FormAnswer,
  type FormQuestion,
  isAnswered,
  showsTextInput,
  textReplaced,
  toggleOption,
  typeAnswer,
} from "../shared/question-form";
import type { useMessages } from "./messages";
import { noOutlineInputStyle, pointerCursorStyle } from "./web";

/** Mount with `key={request.id}` so a new question starts with empty answers. */
export function QuestionForm({
  request,
  questions,
  theme,
  appearance,
  compact,
  t,
  onRespond,
}: {
  request: AgentPermissionRequest;
  questions: readonly FormQuestion[];
  theme: PluginTheme;
  appearance: HostAppearanceSettings;
  compact: boolean;
  t: ReturnType<typeof useMessages>["t"];
  onRespond(requestId: string, response: AgentPermissionResponse): Promise<void>;
}) {
  const { colors } = theme;
  const { height } = useWindowDimensions();
  const [answers, setAnswers] = useState<readonly FormAnswer[]>(() =>
    questions.map(() => EMPTY_ANSWER),
  );
  const [responding, setResponding] = useState(false);
  const fontSize = appearance.uiBaseFontSize;
  const smallFont = Math.max(11, fontSize - 1);
  const complete = questions.every((q, i) => isAnswered(q, answers[i]));

  const update = (index: number, change: (answer: FormAnswer) => FormAnswer) =>
    setAnswers((prev) => prev.map((answer, i) => (i === index ? change(answer) : answer)));

  const respond = (response: AgentPermissionResponse) => {
    setResponding(true);
    void onRespond(request.id, response).finally(() => setResponding(false));
  };
  const submit = (submitted: readonly FormAnswer[]) =>
    respond({
      behavior: "allow",
      updatedInput: { ...request.input, answers: buildAnswers(questions, submitted) },
    });
  const dismiss = () =>
    dismissSubmitsEmpty(questions)
      ? submit([])
      : respond({ behavior: "deny", message: "Dismissed by user" });

  const renderButton = (label: string, primary: boolean, disabled: boolean, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          minHeight: compact ? 40 : 30,
          paddingHorizontal: 14,
          borderRadius: 6,
          justifyContent: "center",
          alignItems: "center",
          backgroundColor: primary ? colors.accent : colors.surface1,
          borderWidth: 1,
          borderColor: primary ? colors.accent : colors.border,
          opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
        },
        pointerCursorStyle,
      ]}
    >
      <Text
        style={{
          fontSize: Math.max(12, fontSize - 1),
          fontWeight: "600",
          color: primary ? colors.accentForeground : colors.foreground,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  return (
    <View
      style={{
        marginHorizontal: 10,
        marginBottom: 8,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        maxHeight: height * 0.5,
      }}
    >
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerStyle={{ padding: 10, gap: 14 }}
        keyboardShouldPersistTaps="handled"
      >
        {questions.map((q, qIndex) => (
          <View key={`${qIndex}:${q.question}`} style={{ gap: 6 }}>
            <Text style={{ fontSize: smallFont, fontWeight: "600", color: colors.foregroundMuted }}>
              {q.header}
            </Text>
            <Markdown>{q.question}</Markdown>
            <View
              accessibilityRole={q.multiSelect ? undefined : "radiogroup"}
              accessibilityLabel={q.multiSelect ? undefined : q.question}
              style={{ gap: 4 }}
            >
              {q.options.map((option, optionIndex) => {
                const checked = answers[qIndex].selected.includes(optionIndex);
                return (
                  <Pressable
                    key={`${optionIndex}:${option.label}`}
                    accessibilityRole={q.multiSelect ? "checkbox" : "radio"}
                    accessibilityLabel={[option.label, option.description, option.preview]
                      .filter(Boolean)
                      .join(". ")}
                    accessibilityState={{ checked, disabled: responding }}
                    disabled={responding}
                    onPress={() => update(qIndex, (a) => toggleOption(q, a, optionIndex))}
                    style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
                      {
                        minHeight: compact ? 44 : 32,
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: 8,
                        paddingHorizontal: 8,
                        paddingVertical: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: checked ? colors.accent : colors.border,
                        backgroundColor:
                          checked || pressed || hovered ? colors.surface2 : "transparent",
                      },
                      pointerCursorStyle,
                    ]}
                  >
                    <View
                      style={{
                        width: 16,
                        height: 16,
                        marginTop: 2,
                        borderRadius: q.multiSelect ? 4 : 8,
                        borderWidth: 1,
                        alignItems: "center",
                        justifyContent: "center",
                        borderColor: checked ? colors.accent : colors.foregroundMuted,
                        backgroundColor: checked ? colors.accent : "transparent",
                      }}
                    >
                      {checked ? (
                        <Icon name="Check" size={11} color={colors.accentForeground} />
                      ) : null}
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ fontSize, fontWeight: "500", color: colors.foreground }}>
                        {option.label}
                      </Text>
                      {option.description ? (
                        <Text style={{ fontSize: smallFont, color: colors.foregroundMuted }}>
                          {option.description}
                        </Text>
                      ) : null}
                      {option.preview ? (
                        <Text
                          style={{
                            fontSize: smallFont,
                            fontFamily: "monospace",
                            color: colors.foregroundMuted,
                          }}
                        >
                          {option.preview}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>
            {showsTextInput(q) ? (
              <TextInput
                value={answers[qIndex].text}
                onChangeText={(text: string) => update(qIndex, (a) => typeAnswer(q, a, text))}
                editable={!responding}
                multiline
                placeholder={q.placeholder ?? t("questionOtherPlaceholder")}
                placeholderTextColor={colors.foregroundMuted}
                accessibilityLabel={`${q.header}: ${t("questionOtherPlaceholder")}`}
                style={[
                  {
                    minHeight: compact ? 44 : 34,
                    maxHeight: 120,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    fontSize,
                    color: textReplaced(q, answers[qIndex])
                      ? colors.foregroundMuted
                      : colors.foreground,
                  },
                  noOutlineInputStyle,
                ]}
              />
            ) : null}
          </View>
        ))}
      </ScrollView>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "flex-end",
          gap: 8,
          padding: 10,
          borderTopWidth: 1,
          borderTopColor: colors.border,
        }}
      >
        {renderButton(
          questions.find((q) => q.dismissLabel)?.dismissLabel ?? t("questionDismiss"),
          false,
          responding,
          dismiss,
        )}
        {renderButton(t("questionSubmit"), true, responding || !complete, () => submit(answers))}
      </View>
    </View>
  );
}
