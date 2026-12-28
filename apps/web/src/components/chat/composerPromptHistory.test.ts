import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { withoutSpaceAfterShellPrefix } from "@t3tools/shared/shellCommand";
import { describe, expect, it } from "vite-plus/test";

import {
  buildComposerPromptHistoryEntries,
  recallableComposerPrompt,
  stepComposerPromptHistory,
  type ComposerPromptHistoryPosition,
} from "./composerPromptHistory";

const SHELL_ON = { shellCommands: true };

const entries = buildComposerPromptHistoryEntries(
  [
    { id: "m1", role: "user", text: "first" },
    { id: "a1", role: "assistant", text: "reply" },
    { id: "m2", role: "user", text: "second" },
    { id: "m3", role: "user", text: "third" },
  ],
  SHELL_ON,
);

function backward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "backward", entries, position, currentPrompt });
}

function forward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "forward", entries, position, currentPrompt });
}

describe("recallableComposerPrompt", () => {
  it("removes canonical references without restoring dangling chips", () => {
    const sent =
      "Look at [Terminal](t3-context://v1/terminal/term-1) please\n    indented  code\n![image](t3-context://v1/image/img-1)";
    expect(recallableComposerPrompt(sent)).toBe("Look at please\n    indented  code");
    expect(recallableComposerPrompt("![image](t3-context://v1/image/img-1)")).toBe("");
  });

  it("keeps the first line's indentation", () => {
    const code = '    if ready:\n        print("go")';
    expect(recallableComposerPrompt(code)).toBe(code);
    expect(recallableComposerPrompt(`Ultrathink:\n${code}`)).toBe(code);
    expect(recallableComposerPrompt(`![image](t3-context://v1/image/img-1)\n${code}`)).toBe(code);
  });

  it("strips only real trailing review comments", () => {
    const review = (note: string) =>
      `<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">${note}</review_comment>`;
    const prose = "Handle <review_comment> tags:";
    expect(recallableComposerPrompt(`${prose}\n\n${review("note")}`)).toBe(prose);
    const fenced = review("\n```diff\n+</review_comment>\n```\n");
    expect(recallableComposerPrompt(`Fix\n${review("a")}\n${fenced}`)).toBe("Fix");
    const bigDiff = review(`\n\`\`\`diff\n${"x".repeat(32_001)}\n\`\`\`\n`);
    expect(recallableComposerPrompt(`Fix\n${bigDiff}`)).toBe("Fix");
    const example = "Use <review_comment>example</review_comment>";
    expect(recallableComposerPrompt(example)).toBe(example);
  });

  it("strips appended context blocks back to the text the user wrote", () => {
    const terminal = (line: number) =>
      `<terminal_context>\n- shell line ${line}:\n  okay\n</terminal_context>`;
    const kept = `Why does this fail?\n${terminal(1)}\nIs it the shell?`;
    expect(recallableComposerPrompt(`${kept}\n\n${terminal(4)}`)).toBe(kept);
    expect(
      recallableComposerPrompt(`Explain @shell:4 now\n\n${terminal(4)}\n\n${terminal(7)}`),
    ).toBe("Explain now");
    for (const [sent, expected] of [
      ["version @shell:4.5", "version @shell:4.5"],
      ["请看@shell:4", "请看@shell:4"],
      ["see @shell:4px and @shell:4", "see @shell:4px and"],
      ["Check @shell:4.", "Check."],
    ]) {
      expect(recallableComposerPrompt(`${sent}\n\n${terminal(4)}`)).toBe(expected);
    }
    const inline = "Write <preview_annotation>\na\n</preview_annotation> or <preview_annotation>";
    expect(recallableComposerPrompt(`${inline}\nb\n</preview_annotation>`)).toBe(
      `${inline}\nb\n</preview_annotation>`,
    );
  });
});

describe("buildComposerPromptHistoryEntries", () => {
  it("skips messages sent by automations, agents, and T3 Code", () => {
    const typed = buildComposerPromptHistoryEntries(
      [
        { id: "m1", role: "user", text: "typed" },
        {
          id: "m2",
          role: "user",
          text: "scheduled",
          scheduledTaskId: ScheduledTaskId.make("task"),
        },
        {
          id: "scheduled-task-message:task:1:scheduled",
          role: "user",
          text: "[Triggered by schedule task: Daily]\n\nlegacy scheduled",
        },
        { id: "m3", role: "user", text: "from agent", createdBy: "agent", creationSource: "mcp" },
        {
          id: "m4",
          role: "user",
          text: "from server",
          createdBy: "agent",
          creationSource: "server",
        },
      ],
      SHELL_ON,
    );
    expect(typed.map((entry) => entry.id)).toEqual(["m1"]);
  });

  it("recalls a shell command in shell mode and `!` prose as prose", () => {
    const recalled = buildComposerPromptHistoryEntries(
      [
        { id: "m1", role: "user", text: "! npm test", shellCommand: true },
        { id: "m2", role: "user", text: "! npm test" },
      ],
      SHELL_ON,
    );
    expect(recalled).toMatchObject([
      { id: "m1", prompt: "!npm test", shellMode: true },
      { id: "m2", prompt: "! npm test", shellMode: false },
    ]);
    expect(
      stepComposerPromptHistory({
        direction: "backward",
        entries: recalled,
        position: { entryId: "m2", recalled: "! npm test" },
        currentPrompt: "! npm test",
      }),
    ).toMatchObject({
      position: { entryId: "m1", recalled: "!npm test" },
      prompt: "!npm test",
      shellMode: true,
    });
  });

  it("recalls a command's message as its text where shell commands are off", () => {
    const recalled = buildComposerPromptHistoryEntries(
      [
        { id: "m1", role: "user", text: "! npm test", shellCommand: true },
        { id: "m2", role: "user", text: "! npm test" },
      ],
      { shellCommands: false },
    );
    // As before shell commands: the same text collapses into one prose entry.
    expect(recalled).toMatchObject([{ id: "m2", prompt: "! npm test", shellMode: false }]);
  });

  it("recalls a stopped command as a command even where commands can't run", () => {
    const recalled = buildComposerPromptHistoryEntries(
      [
        {
          id: "stopped",
          role: "user",
          text: "! npm test",
          shellCommand: true,
          shellCommandStopped: true,
        },
      ],
      { shellCommands: false },
    );
    // The agent never saw it; as prose it would be sent to the agent.
    expect(recalled).toMatchObject([{ id: "stopped", prompt: "!npm test", shellMode: true }]);
  });

  it("keeps stepping past a recalled command, whose draft drops the space after `!`", () => {
    const history = buildComposerPromptHistoryEntries(
      [
        { id: "m1", role: "user", text: "first" },
        { id: "m2", role: "user", text: "! npm test", shellCommand: true },
        { id: "m3", role: "user", text: "last" },
      ],
      SHELL_ON,
    );
    const step = (
      direction: "backward" | "forward",
      position: ComposerPromptHistoryPosition | null,
      currentPrompt: string,
    ) => stepComposerPromptHistory({ direction, entries: history, position, currentPrompt });
    const command = step("backward", { entryId: "m3", recalled: "last" }, "last")!;
    // What the draft store keeps of the recalled command.
    const stored = withoutSpaceAfterShellPrefix(command.prompt);
    expect(step("backward", command.position, stored)?.prompt).toBe("first");
    expect(step("forward", command.position, stored)?.prompt).toBe("last");
  });
});

describe("stepComposerPromptHistory", () => {
  it("walks back from the newest entry", () => {
    const first = backward(null, "");
    expect(first).toMatchObject({
      position: { entryId: "m3", recalled: "third" },
      prompt: "third",
      shellMode: false,
    });
    expect(backward(first!.position, "third")?.prompt).toBe("second");
  });

  it("walks forward and empties the composer past the newest entry", () => {
    const newer = forward({ entryId: "m2", recalled: "second" }, "second");
    expect(newer?.prompt).toBe("third");
    expect(forward(newer!.position, "third")).toEqual({
      position: null,
      prompt: "",
      mentions: { threadContexts: [], environmentContexts: [] },
      shellMode: false,
    });
  });

  it("treats an edited recall as a fresh draft", () => {
    const position: ComposerPromptHistoryPosition = { entryId: "m3", recalled: "third" };
    expect(backward(position, "third edited")).toBeNull();
    expect(forward(position, "third edited")).toBeNull();
    expect(backward(position, "")?.position).toEqual({ entryId: "m3", recalled: "third" });
  });
});
