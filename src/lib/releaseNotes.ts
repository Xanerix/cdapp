export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string };

export type NoteBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: InlineToken[][] }
  | { kind: "paragraph"; tokens: InlineToken[] };

export function parseInline(raw: string): InlineToken[] {
  const out: InlineToken[] = [];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      out.push({ kind: "text", text: buf });
      buf = "";
    }
  };
  while (i < raw.length) {
    if (raw[i] === "`") {
      const end = raw.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ kind: "code", text: raw.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    buf += raw[i];
    i++;
  }
  flush();
  return out;
}

export function parseReleaseNotes(raw: string): NoteBlock[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const blocks: NoteBlock[] = [];
  let list: InlineToken[][] | null = null;
  let para: string[] = [];

  const flushList = () => {
    if (list && list.length > 0) blocks.push({ kind: "list", items: list });
    list = null;
  };
  const flushPara = () => {
    if (para.length > 0) {
      blocks.push({ kind: "paragraph", tokens: parseInline(para.join(" ")) });
      para = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      flushPara();
      continue;
    }
    const heading = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushList();
      flushPara();
      blocks.push({ kind: "heading", text: heading[1].trim() });
      continue;
    }
    const item = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (item) {
      flushPara();
      if (!list) list = [];
      list.push(parseInline(item[1].trim()));
      continue;
    }
    flushList();
    para.push(trimmed);
  }
  flushList();
  flushPara();
  return blocks;
}
