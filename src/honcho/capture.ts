export const MAX_CHUNK_CHARS = 24_000;

const TRIVIAL_REPLY =
  /^(yes|no|ok|okay|sure|thanks|thank you|y|n|yep|nope|yeah|nah|continue|go ahead|do it|proceed|go|k)[.!]*$/i;

export interface ExtractedMessage {
  role: "user" | "assistant";
  text: string;
  createdAtMs: number;
  seq: number;
  reasoningEnabled: boolean;
}

export interface RawThreadEventRow {
  seq: number;
  type: string;
  createdAt: number;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractTextFromBlocks(value: unknown, includeImages: boolean): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const block of value) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    const type = typeof block.type === "string" ? block.type : "";
    if (
      (type === "text" || type === "input_text" || type === "output_text") &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    } else if (typeof block.content === "string" && type === "text") {
      parts.push(block.content);
    } else if (
      includeImages &&
      (type === "image" || type === "localImage" || type === "input_image")
    ) {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

export function collapseSkillBlock(text: string): string {
  const match =
    /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/.exec(
      text,
    );
  if (!match) return text;
  const trailing = match[2]?.trim();
  return trailing ? `/skill:${match[1]} ${trailing}` : `/skill:${match[1]}`;
}

export function isTrivialReply(text: string): boolean {
  return TRIVIAL_REPLY.test(text.trim());
}

/**
 * Splits long text under Honcho's 25k-char message limit at newline or space boundaries.
 */
export function chunkText(text: string, max = MAX_CHUNK_CHARS): string[] {
  if (text.length <= max) return [text];
  const budget = Math.max(100, max - 16);
  const parts: string[] = [];
  let rest = text;
  while (rest.length > budget) {
    let cut = rest.lastIndexOf("\n", budget);
    if (cut < budget / 2) cut = rest.lastIndexOf(" ", budget);
    if (cut < budget / 2) cut = budget;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  if (rest.length > 0) parts.push(rest);
  return parts.map((part, idx) => `[Part ${idx + 1}/${parts.length}] ${part}`);
}

/**
 * Extracts clean user and assistant messages from raw BB thread events.
 * Drops tool calls, reasoning/thinking blocks, and system/error frames.
 */
export function extractMessagesFromEvents(
  events: readonly RawThreadEventRow[],
): { messages: ExtractedMessage[]; maxSeq: number } {
  const out: ExtractedMessage[] = [];
  let maxSeq = 0;

  // Track recent user text to avoid duplicating when both client/turn/start and item/completed(userMessage) fire
  let lastUserText: string | null = null;
  let lastUserSeq = -1;

  for (const evt of events) {
    if (evt.seq > maxSeq) maxSeq = evt.seq;
    const data = isRecord(evt.data) ? evt.data : null;
    if (!data) continue;

    if (evt.type === "item/completed") {
      const item = isRecord(data.item) ? data.item : null;
      if (!item) continue;
      const itemType = typeof item.type === "string" ? item.type : "";

      if (itemType === "userMessage") {
        const rawText =
          typeof item.text === "string"
            ? item.text
            : extractTextFromBlocks(item.content, true);
        const text = collapseSkillBlock(rawText.trim());
        if (!text) continue;
        if (text === lastUserText && evt.seq - lastUserSeq <= 5) continue;
        lastUserText = text;
        lastUserSeq = evt.seq;
        out.push({
          role: "user",
          text,
          createdAtMs: evt.createdAt,
          seq: evt.seq,
          reasoningEnabled: !isTrivialReply(text),
        });
      } else if (itemType === "agentMessage") {
        const status = typeof item.status === "string" ? item.status : "";
        if (status === "error" || status === "aborted" || status === "failed") {
          continue;
        }
        const rawText =
          typeof item.text === "string"
            ? item.text
            : extractTextFromBlocks(item.content, false);
        const text = rawText.trim();
        if (!text) continue;
        out.push({
          role: "assistant",
          text,
          createdAtMs: evt.createdAt,
          seq: evt.seq,
          reasoningEnabled: true,
        });
      }
      continue;
    }

    if (
      evt.type === "client/thread/start" ||
      evt.type === "client/turn/start"
    ) {
      const rawText =
        typeof data.prompt === "string"
          ? data.prompt
          : extractTextFromBlocks(data.input, true);
      const text = collapseSkillBlock(rawText.trim());
      if (!text) continue;
      if (text === lastUserText && evt.seq - lastUserSeq <= 5) continue;
      lastUserText = text;
      lastUserSeq = evt.seq;
      out.push({
        role: "user",
        text,
        createdAtMs: evt.createdAt,
        seq: evt.seq,
        reasoningEnabled: !isTrivialReply(text),
      });
    }
  }

  return { messages: out, maxSeq };
}
