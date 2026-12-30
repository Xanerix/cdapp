import { expect, test } from "bun:test";
import { parseInline, parseReleaseNotes } from "../releaseNotes";

test("parseInline 解析行内代码与未闭合反引号", () => {
  expect(parseInline("支持 `NSIS` 与 `v0.2.0` 自动更新")).toEqual([
    { kind: "text", text: "支持 " },
    { kind: "code", text: "NSIS" },
    { kind: "text", text: " 与 " },
    { kind: "code", text: "v0.2.0" },
    { kind: "text", text: " 自动更新" },
  ]);
  expect(parseInline("保留 `未闭合反引号")).toEqual([
    { kind: "text", text: "保留 `未闭合反引号" },
  ]);
});

test("parseReleaseNotes 解析标题、列表与段落", () => {
  const blocks = parseReleaseNotes(
    "## 新增\r\n- 支持 `Windows` 自动更新\r\n* 新增更新设置页\r\n\r\n普通说明第一行\n第二行\n### 修复\n+ 修复锁竞争",
  );
  expect(blocks).toEqual([
    { kind: "heading", text: "新增" },
    {
      kind: "list",
      items: [
        [
          { kind: "text", text: "支持 " },
          { kind: "code", text: "Windows" },
          { kind: "text", text: " 自动更新" },
        ],
        [{ kind: "text", text: "新增更新设置页" }],
      ],
    },
    {
      kind: "paragraph",
      tokens: [{ kind: "text", text: "普通说明第一行 第二行" }],
    },
    { kind: "heading", text: "修复" },
    {
      kind: "list",
      items: [[{ kind: "text", text: "修复锁竞争" }]],
    },
  ]);
  expect(parseReleaseNotes("   \n\r\n")).toEqual([]);
});
