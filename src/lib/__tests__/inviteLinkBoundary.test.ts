import { expect, test } from "bun:test";
import {
  extractInviteLinks,
  unwrapKookAutoLinks,
  wrapKookBareUrls,
} from "../inviteLink";
import { inline as parseInline, parse as parseKmd } from "../kmarkdown";

test("extractInviteLinks 截断紧邻中文附言、Emoji、OOPZ PUA、全角引号书名号、破折号省略号与半角括号中文备注", () => {
  const cases: Array<{
    input: string;
    expected: Array<{ platform: "kook" | "oopz"; code: string; url: string }>;
  }> = [
    {
      input: "https://kook.vip/AbCd12速来",
      expected: [{ platform: "kook", code: "AbCd12", url: "https://kook.vip/AbCd12" }],
    },
    {
      input: "https://oopz.cn/i/QU4dGZ速来",
      expected: [{ platform: "oopz", code: "QU4dGZ", url: "https://oopz.cn/i/QU4dGZ" }],
    },
    {
      input: "oopz://t/Room88速来",
      expected: [{ platform: "oopz", code: "Room88", url: "https://oopz.cn/t/Room88" }],
    },
    {
      input: "https://oopz.cn/i/QU4dGZ😂",
      expected: [{ platform: "oopz", code: "QU4dGZ", url: "https://oopz.cn/i/QU4dGZ" }],
    },
    {
      input: "https://oopz.cn/i/QU4dGZ\u{10320f}",
      expected: [{ platform: "oopz", code: "QU4dGZ", url: "https://oopz.cn/i/QU4dGZ" }],
    },
    {
      input: "“https://kook.vip/AbCd12”",
      expected: [{ platform: "kook", code: "AbCd12", url: "https://kook.vip/AbCd12" }],
    },
    {
      input: "‘https://kook.vip/AbCd12’",
      expected: [{ platform: "kook", code: "AbCd12", url: "https://kook.vip/AbCd12" }],
    },
    {
      input: "「https://oopz.cn/i/QU4dGZ」",
      expected: [{ platform: "oopz", code: "QU4dGZ", url: "https://oopz.cn/i/QU4dGZ" }],
    },
    {
      input: "『https://oopz.cn/t/Room88』",
      expected: [{ platform: "oopz", code: "Room88", url: "https://oopz.cn/t/Room88" }],
    },
    {
      input: "《https://oopz.cn/i/QU4dGZ》",
      expected: [{ platform: "oopz", code: "QU4dGZ", url: "https://oopz.cn/i/QU4dGZ" }],
    },
    {
      input: "〈https://oopz.cn/s/Ab_9〉",
      expected: [{ platform: "oopz", code: "Ab_9", url: "https://oopz.cn/s/Ab_9" }],
    },
    {
      input: "https://kook.vip/AbCd12—备注",
      expected: [{ platform: "kook", code: "AbCd12", url: "https://kook.vip/AbCd12" }],
    },
    {
      input: "https://kook.vip/AbCd12…",
      expected: [{ platform: "kook", code: "AbCd12", url: "https://kook.vip/AbCd12" }],
    },
    {
      input: "https://kook.vip/AbCd12(速来)",
      expected: [{ platform: "kook", code: "AbCd12", url: "https://kook.vip/AbCd12" }],
    },
    {
      input: "https://oopz.cn/i/QU4dGZ\x7f后缀",
      expected: [{ platform: "oopz", code: "QU4dGZ", url: "https://oopz.cn/i/QU4dGZ" }],
    },
  ];

  for (const { input, expected } of cases) {
    expect(extractInviteLinks(input)).toEqual(expected);
  }
});

test("wrapKookBareUrls 与 unwrapKookAutoLinks 在全量非 ASCII 边界与半角括号中文备注上严格对称", () => {
  const cases: Array<[string, string]> = [
    [
      "https://kook.vip/AbCd12速来",
      "[https://kook.vip/AbCd12](https://kook.vip/AbCd12)速来",
    ],
    [
      "https://oopz.cn/i/QU4dGZ速来",
      "[https://oopz.cn/i/QU4dGZ](https://oopz.cn/i/QU4dGZ)速来",
    ],
    [
      "https://oopz.cn/i/QU4dGZ😂",
      "[https://oopz.cn/i/QU4dGZ](https://oopz.cn/i/QU4dGZ)😂",
    ],
    [
      "https://oopz.cn/i/QU4dGZ\u{10320f}",
      "[https://oopz.cn/i/QU4dGZ](https://oopz.cn/i/QU4dGZ)\u{10320f}",
    ],
    [
      "“https://kook.vip/AbCd12”",
      "“[https://kook.vip/AbCd12](https://kook.vip/AbCd12)”",
    ],
    [
      "‘https://kook.vip/AbCd12’",
      "‘[https://kook.vip/AbCd12](https://kook.vip/AbCd12)’",
    ],
    [
      "「https://oopz.cn/i/QU4dGZ」",
      "「[https://oopz.cn/i/QU4dGZ](https://oopz.cn/i/QU4dGZ)」",
    ],
    [
      "『https://oopz.cn/t/Room88』",
      "『[https://oopz.cn/t/Room88](https://oopz.cn/t/Room88)』",
    ],
    [
      "《https://oopz.cn/i/QU4dGZ》",
      "《[https://oopz.cn/i/QU4dGZ](https://oopz.cn/i/QU4dGZ)》",
    ],
    [
      "〈https://oopz.cn/s/Ab_9〉",
      "〈[https://oopz.cn/s/Ab_9](https://oopz.cn/s/Ab_9)〉",
    ],
    [
      "https://kook.vip/AbCd12—备注",
      "[https://kook.vip/AbCd12](https://kook.vip/AbCd12)—备注",
    ],
    [
      "https://kook.vip/AbCd12…",
      "[https://kook.vip/AbCd12](https://kook.vip/AbCd12)…",
    ],
    [
      "https://kook.vip/AbCd12(速来)",
      "[https://kook.vip/AbCd12](https://kook.vip/AbCd12)(速来)",
    ],
  ];

  for (const [plain, wrapped] of cases) {
    expect(wrapKookBareUrls(plain)).toBe(wrapped);
    expect(unwrapKookAutoLinks(wrapped)).toBe(plain);
  }
});

test("kmarkdown inline 在 oopz 模式下分离裸链接与紧随 PUA 表情、Emoji、中文引号及附言", () => {
  expect(parseInline("https://oopz.cn/i/QU4dGZ\u{10320f}", 0, { oopz: true })).toEqual([
    {
      t: "link",
      href: "https://oopz.cn/i/QU4dGZ",
      c: [{ t: "text", v: "https://oopz.cn/i/QU4dGZ" }],
    },
    { t: "oopz-emj", hex: "10320f", name: "狗头" },
  ]);

  expect(parseInline("oopz://t/Room88\u{10320f}", 0, { oopz: true })).toEqual([
    {
      t: "link",
      href: "https://oopz.cn/t/Room88",
      c: [{ t: "text", v: "oopz://t/Room88" }],
    },
    { t: "oopz-emj", hex: "10320f", name: "狗头" },
  ]);

  expect(parseInline("oopz://t/Room88速来", 0, { oopz: true })).toEqual([
    {
      t: "link",
      href: "https://oopz.cn/t/Room88",
      c: [{ t: "text", v: "oopz://t/Room88" }],
    },
    { t: "text", v: "速来" },
  ]);

  expect(parseInline("https://oopz.cn/i/QU4dGZ😂", 0, { oopz: true })).toEqual([
    {
      t: "link",
      href: "https://oopz.cn/i/QU4dGZ",
      c: [{ t: "text", v: "https://oopz.cn/i/QU4dGZ" }],
    },
    { t: "text", v: "😂" },
  ]);

  expect(
    parseInline(
      "「https://oopz.cn/i/QU4dGZ」『https://oopz.cn/t/Room88』《https://oopz.cn/i/QU4dGZ》〈https://oopz.cn/s/Ab_9〉",
      0,
      { oopz: true },
    ),
  ).toEqual([
    { t: "text", v: "「" },
    {
      t: "link",
      href: "https://oopz.cn/i/QU4dGZ",
      c: [{ t: "text", v: "https://oopz.cn/i/QU4dGZ" }],
    },
    { t: "text", v: "」『" },
    {
      t: "link",
      href: "https://oopz.cn/t/Room88",
      c: [{ t: "text", v: "https://oopz.cn/t/Room88" }],
    },
    { t: "text", v: "』《" },
    {
      t: "link",
      href: "https://oopz.cn/i/QU4dGZ",
      c: [{ t: "text", v: "https://oopz.cn/i/QU4dGZ" }],
    },
    { t: "text", v: "》〈" },
    {
      t: "link",
      href: "https://oopz.cn/s/Ab_9",
      c: [{ t: "text", v: "https://oopz.cn/s/Ab_9" }],
    },
    { t: "text", v: "〉" },
  ]);

  expect(
    parseInline(
      "“https://kook.vip/AbCd12” ‘https://kook.vip/AbCd12’ https://kook.vip/AbCd12—备注 https://kook.vip/AbCd12… https://kook.vip/AbCd12(速来) https://kook.vip/AbCd12速来",
    ),
  ).toEqual([
    { t: "text", v: "“" },
    {
      t: "link",
      href: "https://kook.vip/AbCd12",
      c: [{ t: "text", v: "https://kook.vip/AbCd12" }],
    },
    { t: "text", v: "” ‘" },
    {
      t: "link",
      href: "https://kook.vip/AbCd12",
      c: [{ t: "text", v: "https://kook.vip/AbCd12" }],
    },
    { t: "text", v: "’ " },
    {
      t: "link",
      href: "https://kook.vip/AbCd12",
      c: [{ t: "text", v: "https://kook.vip/AbCd12" }],
    },
    { t: "text", v: "—备注 " },
    {
      t: "link",
      href: "https://kook.vip/AbCd12",
      c: [{ t: "text", v: "https://kook.vip/AbCd12" }],
    },
    { t: "text", v: "… " },
    {
      t: "link",
      href: "https://kook.vip/AbCd12",
      c: [{ t: "text", v: "https://kook.vip/AbCd12" }],
    },
    { t: "text", v: "(速来) " },
    {
      t: "link",
      href: "https://kook.vip/AbCd12",
      c: [{ t: "text", v: "https://kook.vip/AbCd12" }],
    },
    { t: "text", v: "速来" },
  ]);
});

test("显式 Markdown 非 ASCII 路径链接与配对 ASCII 圆括号裸链接零回归", () => {
  const mdChinese = "查阅 [中文百科](https://zh.wikipedia.org/wiki/中文) 了解详情";
  expect(wrapKookBareUrls(mdChinese)).toBe(mdChinese);
  expect(unwrapKookAutoLinks(mdChinese)).toBe(mdChinese);
  expect(parseKmd(mdChinese)).toEqual([
    {
      t: "p",
      c: [
        { t: "text", v: "查阅 " },
        {
          t: "link",
          href: "https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87",
          c: [{ t: "text", v: "中文百科" }],
        },
        { t: "text", v: " 了解详情" },
      ],
    },
  ]);

  const asciiParen = "参考 https://en.wikipedia.org/wiki/Foo_(bar) 条目";
  const asciiParenWrapped =
    "参考 [https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_\\(bar\\)) 条目";
  expect(wrapKookBareUrls(asciiParen)).toBe(asciiParenWrapped);
  expect(unwrapKookAutoLinks(asciiParenWrapped)).toBe(asciiParen);
  expect(parseInline(asciiParen)).toEqual([
    { t: "text", v: "参考 " },
    {
      t: "link",
      href: "https://en.wikipedia.org/wiki/Foo_(bar)",
      c: [{ t: "text", v: "https://en.wikipedia.org/wiki/Foo_(bar)" }],
    },
    { t: "text", v: " 条目" },
  ]);
});
