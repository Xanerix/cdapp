import { expect, test } from "bun:test";
import {
  KOOK_DURATION_OPTIONS,
  KOOK_TIMES_OPTIONS,
  formatInviteExpireCountdown,
  formatInviteUsage,
  formatKookRemainExp,
  formatKookRemainTimes,
  normalizeKookDuration,
  normalizeKookTimes,
} from "../inviteFormat";
import {
  extractInviteLinks,
  parseInviteLink,
  parseStandaloneInviteText,
  unwrapKookAutoLinks,
  wrapKookBareUrls,
} from "../inviteLink";
import { parseEmbeds } from "../content";
import { inline as parseInline, parse as parseKmd } from "../kmarkdown";

test("parseInviteLink 识别 KOOK 与 OOPZ 全域名、路径前缀与 oopz 协议并拦截非法地址", () => {
  expect(parseInviteLink("https://kook.top/6iH7o0")).toEqual({
    platform: "kook",
    code: "6iH7o0",
    url: "https://kook.vip/6iH7o0",
  });
  expect(parseInviteLink("https://kook.vip/tPgXnz/")).toEqual({
    platform: "kook",
    code: "tPgXnz",
    url: "https://kook.vip/tPgXnz",
  });
  expect(parseInviteLink("https://chuanyu.co/Ab_9-x")).toEqual({
    platform: "kook",
    code: "Ab_9-x",
    url: "https://kook.vip/Ab_9-x",
  });
  expect(parseInviteLink("https://www.kookapp.cn/app/invite/bdX0e8")).toEqual({
    platform: "kook",
    code: "bdX0e8",
    url: "https://www.kookapp.cn/app/invite/bdX0e8",
  });
  expect(parseInviteLink("https://kaiheila.cn/inv/wa5fa7")).toEqual({
    platform: "kook",
    code: "wa5fa7",
    url: "https://www.kookapp.cn/app/invite/wa5fa7",
  });

  expect(parseInviteLink("https://oopz.cn/i/QU4dGZ")).toEqual({
    platform: "oopz",
    code: "QU4dGZ",
    url: "https://oopz.cn/i/QU4dGZ",
  });
  expect(parseInviteLink("https://www.oopz.cn/i/ONv4uW/")).toEqual({
    platform: "oopz",
    code: "ONv4uW",
    url: "https://oopz.cn/i/ONv4uW",
  });
  expect(parseInviteLink("https://oopz.vip/s/SqCode1")).toEqual({
    platform: "oopz",
    code: "SqCode1",
    url: "https://oopz.cn/s/SqCode1",
  });
  expect(parseInviteLink("https://www.oopz.vip/t/Room88/")).toEqual({
    platform: "oopz",
    code: "Room88",
    url: "https://oopz.cn/t/Room88",
  });
  expect(parseInviteLink("oopz://oopz.cn/i/QU4dGZ")).toEqual({
    platform: "oopz",
    code: "QU4dGZ",
    url: "https://oopz.cn/i/QU4dGZ",
  });
  expect(parseInviteLink("oopz://oopz.vip/s/Ab_9-x")).toEqual({
    platform: "oopz",
    code: "Ab_9-x",
    url: "https://oopz.cn/s/Ab_9-x",
  });
  expect(parseInviteLink("oopz://i/Direct01")).toEqual({
    platform: "oopz",
    code: "Direct01",
    url: "https://oopz.cn/i/Direct01",
  });
  expect(parseInviteLink("oopz://t/Talk99?src=chat")).toEqual({
    platform: "oopz",
    code: "Talk99",
    url: "https://oopz.cn/t/Talk99",
  });

  expect(parseInviteLink("https://kookapp.cn/app/channels/123/456")).toBeNull();
  expect(parseInviteLink("https://oopz.cn/download")).toBeNull();
  expect(parseInviteLink("oopz://evil.com/i/QU4dGZ")).toBeNull();
  expect(parseInviteLink("oopz://oopz.cn:8080/i/QU4dGZ")).toBeNull();
  expect(parseInviteLink("https://user:pass@kook.vip/6iH7o0")).toBeNull();
  expect(parseInviteLink("https://kook.vip:8443/6iH7o0")).toBeNull();
  expect(parseInviteLink("javascript:alert(1)")).toBeNull();
  expect(parseInviteLink("https://kook.vip/a/b")).toBeNull();
});

test("kmarkdown 在 oopz 模式下将合法 oopz:// 邀请链接解析为安全可点击链接", () => {
  const oopzBlocks = parseKmd("点这里 oopz://oopz.vip/s/Ab_9，还有 oopz://t/Room1!", {
    oopz: true,
  });
  expect(oopzBlocks).toEqual([
    {
      t: "p",
      c: [
        { t: "text", v: "点这里 " },
        {
          t: "link",
          href: "https://oopz.cn/s/Ab_9",
          c: [{ t: "text", v: "oopz://oopz.vip/s/Ab_9" }],
        },
        { t: "text", v: "，还有 " },
        {
          t: "link",
          href: "https://oopz.cn/t/Room1",
          c: [{ t: "text", v: "oopz://t/Room1" }],
        },
        { t: "text", v: "!" },
      ],
    },
  ]);

  const nonOopz = parseKmd("oopz://i/QU4dGZ", { oopz: false });
  expect(nonOopz).toEqual([{ t: "p", c: [{ t: "text", v: "oopz://i/QU4dGZ" }] }]);

  const badScheme = parseKmd("oopz://evil.com/i/QU4dGZ", { oopz: true });
  expect(badScheme).toEqual([
    { t: "p", c: [{ t: "text", v: "oopz://evil.com/i/QU4dGZ" }] },
  ]);
});

test("wrapKookBareUrls 与 extractInviteLinks 正确处理裸链接、标点与代码/链接排除", () => {
  expect(wrapKookBareUrls("来玩 https://kook.vip/6iH7o0，快进！")).toBe(
    "来玩 [https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)，快进！",
  );
  expect(wrapKookBareUrls("看 https://kook.top/abc.")).toBe(
    "看 [https://kook.top/abc](https://kook.top/abc).",
  );
  const complex = [
    "已有 [门户](https://kook.vip/keep1) 与 (link)https://kook.vip/keep2(link)",
    "行内 `https://kook.vip/inCode` 不动",
    "```",
    "https://kook.vip/inFence",
    "```",
    "裸链 https://kook.vip/wrapMe。",
  ].join("\n");
  expect(wrapKookBareUrls(complex)).toBe(
    [
      "已有 [门户](https://kook.vip/keep1) 与 (link)https://kook.vip/keep2(link)",
      "行内 `https://kook.vip/inCode` 不动",
      "```",
      "https://kook.vip/inFence",
      "```",
      "裸链 [https://kook.vip/wrapMe](https://kook.vip/wrapMe)。",
    ].join("\n"),
  );

  expect(extractInviteLinks(complex, "kook").map((x) => x.code)).toEqual([
    "keep1",
    "keep2",
    "wrapMe",
  ]);
  expect(
    parseStandaloneInviteText("[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)"),
  ).toMatchObject({ platform: "kook", code: "6iH7o0" });
  expect(parseStandaloneInviteText("说明 https://kook.vip/6iH7o0")).toBeNull();
});

test("KOOK 7×7 邀请档位与管理表格格式化严格匹配官方行为", () => {
  expect(KOOK_DURATION_OPTIONS.map((x) => x.value)).toEqual([
    1800, 3600, 21600, 43200, 86400, 604800, 0,
  ]);
  expect(KOOK_TIMES_OPTIONS.map((x) => x.value)).toEqual([-1, 1, 5, 10, 25, 50, 100]);

  expect(normalizeKookDuration(3600)).toBe(3600);
  expect(normalizeKookDuration(999)).toBe(604800);
  expect(normalizeKookTimes(25)).toBe(25);
  expect(normalizeKookTimes(999)).toBe(-1);

  expect(formatKookRemainExp(-1, 0)).toBe("永久有效");
  expect(formatKookRemainExp(0, 0)).toBe("永久有效");
  expect(formatKookRemainExp(604800, 604800)).toBe("7天内有效");
  expect(formatKookRemainExp(3600, 3600)).toBe("1小时内有效");
  expect(formatKookRemainExp(1800, 1800)).toBe("30分钟内有效");

  expect(formatKookRemainTimes(-1)).toBe("不限次数");
  expect(formatKookRemainTimes(5)).toBe("剩余 5 次");

  expect(formatInviteUsage(-1, -1)).toBe("无限制");
  expect(formatInviteUsage(10, 7)).toBe("3/10");

  expect(formatInviteExpireCountdown(0, 0, 1000)).toBe("永久");
  expect(formatInviteExpireCountdown(5000, 255, 1000)).toBe("已作废");
  expect(formatInviteExpireCountdown(500, 0, 1000)).toBe("已过期");
  expect(formatInviteExpireCountdown(1000 + 90_061_000, 0, 1000)).toBe("01:01:01:01");
});

test("A-01: parseLink 拒绝跨方括号吞噬并抑制合法链接内部的嵌套链接与自动链接", () => {
  expect(parseInline("[前置] 与 [官网](https://kookapp.cn)")).toEqual([
    { t: "text", v: "[前置] 与 " },
    { t: "link", href: "https://kookapp.cn/", c: [{ t: "text", v: "官网" }] },
  ]);
  expect(parseInline("[[内层](https://kookapp.cn)]")).toEqual([
    { t: "text", v: "[" },
    { t: "link", href: "https://kookapp.cn/", c: [{ t: "text", v: "内层" }] },
    { t: "text", v: "]" },
  ]);
  expect(parseInline("[转义\\[a\\]](https://kookapp.cn)")).toEqual([
    { t: "link", href: "https://kookapp.cn/", c: [{ t: "text", v: "转义[a]" }] },
  ]);

  expect(parseInline("[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)")).toEqual([
    {
      t: "link",
      href: "https://kook.vip/6iH7o0",
      c: [{ t: "text", v: "https://kook.vip/6iH7o0" }],
    },
  ]);
  expect(
    parseInline(
      "[**https://a.com** \\[子\\](https://b.com) oopz://i/QU4dGZ](https://kook.vip/6iH7o0)",
      0,
      { oopz: true },
    ),
  ).toEqual([
    {
      t: "link",
      href: "https://kook.vip/6iH7o0",
      c: [
        { t: "b", c: [{ t: "text", v: "https://a.com" }] },
        { t: "text", v: " [子](https://b.com) oopz://i/QU4dGZ" },
      ],
    },
  ]);
  expect(
    parseInline("[子](https://b.com) https://a.com oopz://i/QU4dGZ", 0, {
      oopz: true,
      inLink: true,
    }),
  ).toEqual([{ t: "text", v: "[子](https://b.com) https://a.com oopz://i/QU4dGZ" }]);
});

test("A-02 & A-03: 反斜杠跳过、(font) 保留、紧邻左方括号保护、平衡圆括号与编辑回显去包装对称", () => {
  expect(wrapKookBareUrls("\\https://kook.vip/6iH7o0")).toBe("\\https://kook.vip/6iH7o0");
  expect(extractInviteLinks("\\https://kook.vip/6iH7o0 \\oopz://i/QU4dGZ")).toEqual([]);
  expect(wrapKookBareUrls("\\\\https://kook.vip/6iH7o0")).toBe(
    "\\\\[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)",
  );
  expect(extractInviteLinks("\\\\https://kook.vip/6iH7o0").map((x) => x.code)).toEqual([
    "6iH7o0",
  ]);

  const fontWrapped = "(font)https://kook.vip/6iH7o0(font)[primary]";
  expect(wrapKookBareUrls(fontWrapped)).toBe(fontWrapped);
  expect(extractInviteLinks(fontWrapped, "kook").map((x) => x.code)).toEqual(["6iH7o0"]);
  expect(wrapKookBareUrls("(font)https://kook.vip/6iH7o0(font)[unknown]")).toBe(
    "(font)[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)(font)[unknown]",
  );

  expect(wrapKookBareUrls("[https://example.com]")).toBe("[https://example.com]");
  expect(wrapKookBareUrls("[前置] https://kook.vip/6iH7o0")).toBe(
    "[前置] [https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)",
  );

  const wiki = "看 https://en.wikipedia.org/wiki/Foo_(bar)。";
  const wikiWire = wrapKookBareUrls(wiki);
  expect(wikiWire).toBe(
    "看 [https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_\\(bar\\))。",
  );
  expect(parseKmd(wikiWire)).toEqual([
    {
      t: "p",
      c: [
        { t: "text", v: "看 " },
        {
          t: "link",
          href: "https://en.wikipedia.org/wiki/Foo_(bar)",
          c: [{ t: "text", v: "https://en.wikipedia.org/wiki/Foo_(bar)" }],
        },
        { t: "text", v: "。" },
      ],
    },
  ]);
  expect(unwrapKookAutoLinks(wikiWire)).toBe(wiki);

  expect(wrapKookBareUrls("(https://en.wikipedia.org/wiki/Foo_(bar))")).toBe(
    "([https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_\\(bar\\)))",
  );
  expect(wrapKookBareUrls("https://kook.vip/6iH7o0(未闭合备注")).toBe(
    "[https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)(未闭合备注",
  );
  expect(extractInviteLinks("(https://oopz.cn/i/QU4dGZ?x=(1))").map((x) => x.code)).toEqual([
    "QU4dGZ",
  ]);
  expect(
    parseKmd("(oopz://t/Room1?from=(chat))", { oopz: true }),
  ).toEqual([
    {
      t: "p",
      c: [
        { t: "text", v: "(" },
        {
          t: "link",
          href: "https://oopz.cn/t/Room1",
          c: [{ t: "text", v: "oopz://t/Room1?from=(chat)" }],
        },
        { t: "text", v: ")" },
      ],
    },
  ]);

  const mixedWire = [
    "自动链 [https://kook.vip/6iH7o0](https://kook.vip/6iH7o0)",
    "手写链 [官网](https://kookapp.cn)",
    "代码 `[https://a.com](https://a.com)`",
    "(font)[https://b.com](https://b.com)(font)[tips]",
  ].join("\n");
  const unwrapped = unwrapKookAutoLinks(mixedWire);
  expect(unwrapped).toBe(
    [
      "自动链 https://kook.vip/6iH7o0",
      "手写链 [官网](https://kookapp.cn)",
      "代码 `[https://a.com](https://a.com)`",
      "(font)[https://b.com](https://b.com)(font)[tips]",
    ].join("\n"),
  );
  expect(wrapKookBareUrls(unwrapped)).toBe(mixedWire);
});

test("A-06 & A-07 & A-09: parseEmbeds 处理 TALKROOM 前缀与字段清空，同码保序去重，普通文本快速返回", () => {
  const embeds = parseEmbeds([
    {
      type: "oopz-invite",
      itemType: "TALKROOM",
      code: "Room88",
      name: "午夜歌房",
      channelId: "tr-88",
      channelName: "午夜歌房",
      channelType: "VOICE",
      status: "INVITE_NORMAL",
    },
    {
      type: "oopz-invite",
      itemType: "TEXT_CHANNEL",
      code: "Room88",
      name: "重复同码应去重",
      channelName: "闲聊",
      status: "INVITE_NORMAL",
    },
    {
      type: "invite",
      code: "KookDup",
      expireTime: 500,
      data: { type: "text", name: "首张服卡", channel_type: 1, channel_name: "大厅" },
    },
    {
      type: "card",
      modules: [
        {
          type: "invite",
          code: "KookDup",
          expireTime: 500,
          data: { type: "text", name: "重复服卡", channel_type: 1, channel_name: "二厅" },
        },
        {
          type: "invite",
          code: "KookNext",
          expireTime: 500,
          data: { type: "voice", name: "第二张服卡", channel_type: 2, channel_name: "语音" },
        },
      ],
    },
  ])!;

  expect(embeds.length).toBe(3);
  expect(embeds[0]).toEqual({
    t: "oopz-invite",
    code: "Room88",
    url: "https://oopz.cn/t/Room88",
    name: "午夜歌房",
    avatar: null,
    expired: false,
  });
  expect(embeds[1]).toMatchObject({ t: "kook-invite", code: "KookDup", name: "首张服卡" });
  expect(embeds[2]).toMatchObject({ t: "kook-invite", code: "KookNext", name: "第二张服卡" });

  expect(extractInviteLinks("这是一条完全不含协议头的长聊天消息".repeat(50))).toEqual([]);
});

test("A-4 (3A/3B/3C/3D): 左方括号截断、引用块内围栏代码跳过、自包裹链接字面量防吞字符与前导奇偶反斜杠", () => {
  const bracketUrl = "https://example.com/?a=1&b=[2]";
  const bracketWire = wrapKookBareUrls(bracketUrl);
  expect(bracketWire).toBe("[https://example.com/?a=1&b=](https://example.com/?a=1&b=)[2]");
  expect(unwrapKookAutoLinks(bracketWire)).toBe(bracketUrl);
  expect(parseInline(bracketUrl)).toEqual([
    {
      t: "link",
      href: "https://example.com/?a=1&b=",
      c: [{ t: "text", v: "https://example.com/?a=1&b=" }],
    },
    { t: "text", v: "[2]" },
  ]);

  const quoted = [
    "> 引文外 https://kook.vip/KeepQ1",
    "> ```js",
    "> https://kook.vip/SkipQMulti",
    "> ```",
    "> > ```https://kook.vip/SkipQSingle```",
    "> 结尾 https://kook.vip/KeepQ2",
  ].join("\n");
  const quotedWire = wrapKookBareUrls(quoted);
  expect(quotedWire).toBe(
    [
      "> 引文外 [https://kook.vip/KeepQ1](https://kook.vip/KeepQ1)",
      "> ```js",
      "> https://kook.vip/SkipQMulti",
      "> ```",
      "> > ```https://kook.vip/SkipQSingle```",
      "> 结尾 [https://kook.vip/KeepQ2](https://kook.vip/KeepQ2)",
    ].join("\n"),
  );
  expect(unwrapKookAutoLinks(quotedWire)).toBe(quoted);
  expect(extractInviteLinks(quoted, "kook").map((x) => x.code)).toEqual(["KeepQ1", "KeepQ2"]);

  const styledUrl = "https://example.com/a*b*c_**d**_~~e~~_(x)";
  const styledWire = wrapKookBareUrls(styledUrl);
  expect(parseInline(styledWire)).toEqual([
    {
      t: "link",
      href: styledUrl,
      c: [{ t: "text", v: styledUrl }],
    },
  ]);
  const tagUrl = "https://example.com/a`b`c_(ins)g(ins)_(spl)h(spl)";
  expect(
    parseInline(`[${tagUrl}](${tagUrl.replace(/[()]/g, "\\$&")})`),
  ).toEqual([
    {
      t: "link",
      href: "https://example.com/a%60b%60c_(ins)g(ins)_(spl)h(spl)",
      c: [{ t: "text", v: tagUrl }],
    },
  ]);
  expect(parseInline("[**链**](https://kookapp.cn)")).toEqual([
    {
      t: "link",
      href: "https://kookapp.cn/",
      c: [{ t: "b", c: [{ t: "text", v: "链" }] }],
    },
  ]);

  expect(parseInline("\\https://kook.vip/6iH7o0")).toEqual([
    { t: "text", v: "\\https://kook.vip/6iH7o0" },
  ]);
  expect(parseInline("\\\\\\https://kook.vip/6iH7o0")).toEqual([
    { t: "text", v: "\\\\https://kook.vip/6iH7o0" },
  ]);
  expect(parseInline("\\\\https://kook.vip/6iH7o0")).toEqual([
    { t: "text", v: "\\" },
    {
      t: "link",
      href: "https://kook.vip/6iH7o0",
      c: [{ t: "text", v: "https://kook.vip/6iH7o0" }],
    },
  ]);
  expect(parseInline("\\oopz://i/QU4dGZ", 0, { oopz: true })).toEqual([
    { t: "text", v: "\\oopz://i/QU4dGZ" },
  ]);
  expect(parseInline("\\\\oopz://i/QU4dGZ", 0, { oopz: true })).toEqual([
    { t: "text", v: "\\" },
    {
      t: "link",
      href: "https://oopz.cn/i/QU4dGZ",
      c: [{ t: "text", v: "oopz://i/QU4dGZ" }],
    },
  ]);
});
