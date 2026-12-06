import type { Inline, Names, PhraseInline } from "./kmarkdownTypes";

export type { PhraseInline };

export function mentionLabel(n: Inline & { t: "met" | "rol" | "chn" }, names: Names): string {
  if (n.t === "met") {
    if (n.id === "all") return "@全体成员";
    if (n.id === "here") return "@在线成员";
    return `@${names.user(n.id) ?? "未知用户"}`;
  }
  if (n.t === "rol") return `@${names.role(n.id) ?? "未知角色"}`;
  return `#${names.channel(n.id) ?? "未知频道"}`;
}

function inlinePlain(nodes: Inline[], names?: Names, preserveLines = false): string {
  let out = "";
  for (const n of nodes) {
    switch (n.t) {
      case "text":
      case "code":
        out += n.v;
        break;
      case "br":
        out += preserveLines ? "\n" : " ";
        break;
      case "emj":
        out += n.name;
        break;
      case "oopz-emj":
        out += `[${n.name}]`;
        break;
      case "img":
        out += "[图片]";
        break;
      case "sticker":
        out += "[贴纸]";
        break;
      case "met":
      case "rol":
      case "chn":
        out += names ? mentionLabel(n, names) : n.t === "chn" ? "#未知频道" : "@未知用户";
        break;
      default:
        out += inlinePlain(n.c, names, preserveLines);
    }
  }
  return out;
}

export function toPhrase(nodes: Inline[], names?: Names, preserveLines = false): PhraseInline[] {
  const out: PhraseInline[] = [];
  for (const n of nodes) {
    switch (n.t) {
      case "text":
      case "code":
      case "emj":
      case "oopz-emj":
      case "met":
      case "rol":
      case "chn":
        out.push(n);
        break;
      case "br":
        out.push({ t: "text", v: preserveLines ? "\n" : " " });
        break;
      case "b":
      case "i":
      case "s":
      case "u":
        out.push({ t: n.t, c: toPhrase(n.c, names, preserveLines) });
        break;
      case "font":
        out.push({ t: "font", theme: n.theme, c: toPhrase(n.c, names, preserveLines) });
        break;
      case "link":
        out.push(...toPhrase(n.c, names, preserveLines));
        break;
      case "spl":
        out.push({ t: "text", v: inlinePlain(n.c, names, preserveLines) });
        break;
      case "img":
        out.push({ t: "text", v: "[图片]" });
        break;
      case "sticker":
        out.push({ t: "text", v: "[贴纸]" });
        break;
    }
  }
  return out;
}
