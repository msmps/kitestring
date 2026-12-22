import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

// Sessions can be much larger than one turn. Walk back to the prompt, joining
// bytes before decoding so a chunk boundary can't split a UTF-8 character.
function* lines(file) {
  const fd = openSync(file, "r");
  try {
    let end = fstatSync(fd).size;
    const limit = Math.max(0, end - 16 * 1024 * 1024);
    let tail = [];
    while (end > limit) {
      const size = Math.min(end - limit, 64 * 1024);
      end -= size;
      const chunk = Buffer.alloc(size);
      if (readSync(fd, chunk, 0, size, end) !== size) return;
      let right = size;
      while (right) {
        const left = chunk.lastIndexOf(10, right - 1) + 1;
        tail.push(chunk.subarray(left, right));
        if (!left && end) break;
        const line = Buffer.concat(tail.reverse()).toString();
        if (line) yield line;
        tail = [];
        right = left - 1;
        if (right < 0) break;
      }
    }
    if (!end && tail.length) yield Buffer.concat(tail.reverse()).toString();
  } finally {
    closeSync(fd);
  }
}

function readTurn(
  { transcript_path: path, session_id, prompt_id, hook_event_name },
  agentId,
) {
  if (
    !session_id ||
    !prompt_id ||
    !path ||
    basename(path) !== session_id + ".jsonl"
  )
    return;
  const file = agentId
    ? join(
        dirname(path),
        session_id,
        "subagents",
        "agent-" + agentId + ".jsonl",
      )
    : path;
  const rows = [];
  try {
    for (const line of lines(file)) {
      const row = JSON.parse(line);
      if (!["api-request", "assistant", "user"].includes(row.type)) continue;
      if (row.sessionId !== session_id || row.agentId !== agentId) continue;
      if (row.isMeta || row.isCompactSummary) continue;
      if (
        !agentId &&
        hook_event_name === "SessionEnd" &&
        !rows.length &&
        !row.isApiErrorMessage
      )
        return;
      if (row.promptId && row.promptId !== prompt_id) return;
      if (!Number.isFinite(Date.parse(row.timestamp))) continue;
      rows.push(row);
      if (row.type !== "user") continue;
      const content = row.message?.content;
      if (
        Array.isArray(content) &&
        content.some((p) => p.type === "tool_result")
      )
        continue;
      // Never guess from the last assistant reply or replay a resumed session.
      if (row.promptId === prompt_id) return rows.reverse();
      return;
    }
  } catch (error) {
    // Claude writes asynchronously. The file or the last line may not exist yet.
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
}

export function subagentTurn(event, id) {
  if (typeof id === "string" && /^[a-z0-9_-]{1,128}$/i.test(id))
    return readTurn(event, id);
}

export async function currentTurn(event) {
  // A Stop hook can run before the transcript writer has flushed the reply.
  let rows;
  for (const delay of [0, 50, 100, 150]) {
    if (delay) await wait(delay);
    rows = readTurn(event);
    const last = rows?.at(-1);
    if (event.hook_event_name === "SessionEnd") break;
    if (
      rows &&
      (event.hook_event_name !== "Stop" ||
        (last.type === "assistant" &&
          last.message?.stop_reason &&
          last.message.stop_reason !== "tool_use"))
    )
      break;
  }
  return rows;
}
