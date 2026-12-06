export type FontTheme =
  | "primary"
  | "success"
  | "danger"
  | "warning"
  | "info"
  | "secondary"
  | "body"
  | "tips"
  | "pink"
  | "purple";

export const FONT_THEMES = new Set<FontTheme>([
  "primary",
  "success",
  "danger",
  "warning",
  "info",
  "secondary",
  "body",
  "tips",
  "pink",
  "purple",
]);

export const ESCAPABLE = "\\`*_~()[]>-#+.!|{}<";

export type ParseOptions = { oopz?: boolean; inLink?: boolean };

export type Inline =
  | { t: "text"; v: string }
  | { t: "br" }
  | { t: "b" | "i" | "s" | "u" | "spl"; c: Inline[] }
  | { t: "font"; theme: FontTheme; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "link"; href: string; c: Inline[] }
  | { t: "met"; id: string }
  | { t: "rol"; id: string }
  | { t: "chn"; id: string }
  | { t: "emj"; name: string; id: string }
  | { t: "oopz-emj"; hex: string; name: string }
  | { t: "img"; key: string; w?: number; h?: number }
  | { t: "sticker"; id: string };

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "pre"; lang: string; v: string }
  | { t: "quote"; c: Block[] }
  | { t: "hr" };

export type Names = {
  user: (id: string) => string | undefined;
  role: (id: string) => string | undefined;
  channel: (id: string) => string | undefined;
};

export type PhraseInline =
  | { t: "text"; v: string }
  | { t: "b" | "i" | "s" | "u"; c: PhraseInline[] }
  | { t: "font"; theme: FontTheme; c: PhraseInline[] }
  | { t: "code"; v: string }
  | { t: "met"; id: string }
  | { t: "rol"; id: string }
  | { t: "chn"; id: string }
  | { t: "emj"; name: string; id: string }
  | { t: "oopz-emj"; hex: string; name: string };
