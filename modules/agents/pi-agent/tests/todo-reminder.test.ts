import { test } from "node:test";
import assert from "node:assert/strict";
import todoReminder, { lib } from "../extensions/todo-reminder.ts";

const task = (id: number, status: string, subject = `task ${id}`, activeForm?: string) => ({ id, subject, status, activeForm });
const state = (tasks: unknown[]) => ({ type: "custom", customType: "rpiv-todo-state", data: { tasks, nextId: 9 } });
const result = (tasks: unknown[]) => ({ type: "message", message: { role: "toolResult", toolName: "todo", details: { tasks, nextId: 9 } } });

test("state entries win over todo tool results, last write wins", () => {
  assert.deepEqual(lib.latestTasks([result([task(1, "pending")])]).map((t) => t.id), [1]);
  const branch = [state([task(2, "pending")]), result([task(3, "pending")]), state([task(4, "in_progress")])];
  assert.deepEqual(lib.latestTasks(branch).map((t) => t.id), [4]);
  assert.deepEqual(lib.latestTasks([state([{ id: "x" }])]), []);
});

test("reminder lists only open tasks and is absent when none are open", () => {
  assert.equal(lib.reminder([task(1, "completed"), task(2, "deleted")]), undefined);
  const text = lib.reminder([task(1, "completed"), task(2, "in_progress", "Fix it", "fixing it"), task(3, "pending", "Test it")])!;
  assert.match(text, /#2 \[in_progress\] fixing it/);
  assert.match(text, /#3 \[pending\] Test it/);
  assert.doesNotMatch(text, /#1/);
});

test("inject appends without breaking role alternation", () => {
  const chat = lib.inject({ messages: [{ role: "tool", content: "ok" }] }, "R")!;
  assert.deepEqual(chat.messages, [{ role: "tool", content: "ok" }, { role: "user", content: "R" }]);
  const anthropic = lib.inject({ messages: [{ role: "user", content: [{ type: "tool_result" }] }] }, "R")!;
  assert.deepEqual(anthropic.messages, [{ role: "user", content: [{ type: "tool_result" }, { type: "text", text: "R" }] }]);
  const responses = lib.inject({ input: [] }, "R")!;
  assert.deepEqual(responses.input, [{ role: "user", content: [{ type: "input_text", text: "R" }] }]);
  assert.equal(lib.inject({ contents: [] }, "R"), undefined);
});

test("the hook leaves the payload alone without open tasks", async () => {
  let handler: any;
  todoReminder({ on: (_name: string, h: unknown) => (handler = h) } as any);
  const ctx = (branch: unknown[]) => ({ sessionManager: { getBranch: () => branch } });
  const payload = { messages: [{ role: "tool", content: "ok" }] };
  assert.equal(await handler({ payload }, ctx([state([task(1, "completed")])])), undefined);
  const patched = await handler({ payload }, ctx([state([task(1, "pending")])]));
  assert.equal(patched.messages.length, 2);
  assert.equal(payload.messages.length, 1);
});
