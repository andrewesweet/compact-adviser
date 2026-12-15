import type {
  ModelInfo,
  SessionMessageAssistant,
  SessionMessageCompactionCompleted,
  SessionMessageInfo,
} from "@opencode/client";
import type { MessageLike, ToolUseLike } from "./snapshot.ts";

/** The terminal event must agree with the persisted end of this exact execution. */
export function checkpoint(messages: SessionMessageInfo[], executionEventID: string) {
  const idle = messages.at(-1);
  if (
    idle?.type !== "idle" ||
    idle.outcome !== "succeeded" ||
    idle.id !== executionEventID.replace(/^evt_/, "msg_")
  )
    return;
  const compact = messages.findLastIndex(
    (message): message is SessionMessageCompactionCompleted =>
      message.type === "compaction" && message.status === "completed",
  );
  const summary = messages[compact];
  const tail = messages.slice(compact + 1, -1);
  const user = tail.findLastIndex((message) => message.type === "user");
  // A native compaction can settle its own execution, including on failure.
  if (user <= tail.findLastIndex((message) => message.type === "idle")) return;
  const latest = tail.slice(user + 1).findLast((message) => message.type === "assistant");
  if (latest?.finish !== "stop" || latest.error || !latest.tokens) return;
  const { input, output, reasoning, cache } = latest.tokens;
  const tokens = input + output + reasoning + cache.read + cache.write;
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  return {
    latest,
    tokens,
    tail,
    summary: summary?.type === "compaction" && summary.status === "completed" ? summary : undefined,
  };
}

export function modelLimit(latest: SessionMessageAssistant, models: readonly ModelInfo[]) {
  return (
    models.find(
      (model) => model.providerID === latest.model.providerID && model.id === latest.model.id,
    )?.limit.context ?? Number.NaN
  );
}

export function projectMessages(tail: readonly SessionMessageInfo[]) {
  const messages: MessageLike[] = [];
  let hasImages = false;
  for (const message of tail) {
    if (message.type === "user") {
      hasImages ||= message.files?.some((file) => file.mime.startsWith("image/")) ?? false;
      messages.push({ role: "user", text: message.text, toolUses: [] });
    }
    if (message.type !== "assistant") continue;
    const text: string[] = [];
    const toolUses: ToolUseLike[] = [];
    for (const part of message.content) {
      if (part.type === "text") text.push(part.text);
      if (part.type !== "tool") continue;
      const state = part.state;
      if (state.status !== "completed" && state.status !== "error") continue;
      const content = state.content ?? [];
      hasImages ||= content.some((item) => item.type === "file" && item.mime.startsWith("image/"));
      toolUses.push({
        tool: part.name,
        input: state.input,
        text: content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n"),
        ...(state.status === "error" ? { isError: true } : {}),
      });
    }
    messages.push({ role: "assistant", text: text.join("\n"), toolUses });
  }
  return { messages, hasImages };
}
