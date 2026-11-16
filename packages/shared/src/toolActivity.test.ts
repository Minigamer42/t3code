import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  deriveToolActivityPresentation,
  commandNotificationLabel,
  fileChangeOperation,
  mergeToolActivityData,
  truncatedCommandNotificationPrefix,
  dynamicToolSurface,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("normalizes command tools to a stable ran-command label", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "command_execution",
        title: "Terminal",
        detail: "Terminal",
        data: {
          command: "bun run lint",
        },
        fallbackSummary: "Terminal",
      }),
    ).toEqual({
      summary: "Ran command",
      detail: "bun run lint",
    });
  });

  it("uses structured file paths for read-file tools when available", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "Read File",
        detail: "Read File",
        data: {
          kind: "read",
          locations: [{ path: "/tmp/app.ts" }],
        },
        fallbackSummary: "Read File",
      }),
    ).toEqual({
      summary: "Read file",
      detail: "/tmp/app.ts",
    });
  });

  it("drops duplicated generic read-file detail when no path is available", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "Read File",
        detail: "Read File",
        data: {
          kind: "read",
          rawInput: {},
        },
        fallbackSummary: "Read File",
      }),
    ).toEqual({
      summary: "Read file",
    });
  });

  it("retains read paths through progress and failure states", () => {
    for (const [status, summary] of [
      ["inProgress", "Reading file"],
      ["completed", "Read file"],
      ["failed", "Read failed"],
      ["declined", "Read declined"],
    ] as const) {
      expect(
        deriveToolActivityPresentation({
          status,
          title: "Read",
          data: { toolName: "Read", rawInput: { file_path: "README" } },
        }),
      ).toEqual({ summary, detail: "README" });
    }
  });

  it("keeps search details while distinguishing file and web lifecycles", () => {
    expect(
      deriveToolActivityPresentation({
        lifecycle: "started",
        data: { toolName: "Grep", input: { pattern: "TODO", path: "apps/web" } },
      }),
    ).toEqual({ summary: "Searching files", detail: "TODO in web" });
    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        status: "failed",
        data: {
          item: { action: { type: "findInPage", pattern: "API", url: "https://example.com" } },
        },
      }),
    ).toEqual({ summary: "Web search failed", detail: "API in https://example.com" });
  });

  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });

  it("parses only single-command notifications and rejects multi-command summaries", () => {
    const command = (summary: string) => ({ source: { kind: "command" as const }, summary });

    for (const summary of [
      'Command "npm test" and command "npm run lint" finished',
      'Command "npm test" failed (exit 1) and command "npm run lint" finished',
      'Command "a" failed (exit 1), command was stopped (exit -15) and command "c" finished',
    ]) {
      expect(commandNotificationLabel(command(summary))).toBeUndefined();
      expect(truncatedCommandNotificationPrefix(command(summary))).toBeUndefined();
    }

    expect(commandNotificationLabel(command('Command "echo "a" and command" finished'))).toEqual({
      label: 'Command "echo "a" and command',
      command: 'echo "a" and command',
      suffix: '" finished',
    });
    expect(
      truncatedCommandNotificationPrefix(command('Command "pnpm test --filter…" failed (exit -1)')),
    ).toBe("pnpm test --filter");

    const counted = (commandCount: number) => ({
      source: { kind: "command" as const, commandCount },
      summary: 'Command "alpha" and command "beta…" finished',
    });
    expect(commandNotificationLabel(counted(1))?.suffix).toBe('" finished');
    expect(truncatedCommandNotificationPrefix(counted(1))).toBe('alpha" and command "beta');
    expect(commandNotificationLabel(counted(2))).toBeUndefined();
  });

  it("maps OpenCode 2 single-file patch statuses and leaves multi-file changes undefined", () => {
    const fileChange = (
      extra: Pick<
        Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
        "operation" | "changes"
      >,
    ): Extract<OrchestrationV2TurnItem, { type: "file_change" }> => ({
      id: TurnItemId.make("patch-item"),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: "patch",
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
      type: "file_change",
      fileName: "sample.txt",
      ...extra,
    });

    expect(
      fileChangeOperation(
        fileChange({ operation: "create", changes: [{ operation: "added", path: "sample.txt" }] }),
      ),
    ).toBe("create");
    expect(
      fileChangeOperation(
        fileChange({ operation: "edit", changes: [{ operation: "modified", path: "sample.txt" }] }),
      ),
    ).toBe("edit");
    expect(
      fileChangeOperation(
        fileChange({
          operation: "delete",
          changes: [{ operation: "deleted", path: "sample.txt" }],
        }),
      ),
    ).toBe("delete");
    expect(
      fileChangeOperation(
        fileChange({
          changes: [{ operation: "modified", path: "new.txt", oldPath: "old.txt" }],
        }),
      ),
    ).toBe("move");
    expect(
      fileChangeOperation(
        fileChange({
          operation: "edit",
          changes: [
            { operation: "modified", path: "a.ts" },
            { operation: "added", path: "b.ts" },
          ],
        }),
      ),
    ).toBeUndefined();
  });
});
