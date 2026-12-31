import { For, Match, Switch, createMemo } from "solid-js";
import { parseReleaseNotes, type InlineToken } from "../../lib/releaseNotes";

function InlineRun(p: { tokens: InlineToken[] }) {
  return (
    <For each={p.tokens}>
      {(tok) => (tok.kind === "code" ? <code>{tok.text}</code> : tok.text)}
    </For>
  );
}

export default function ReleaseNotes(p: { notes: string }) {
  const blocks = createMemo(() => parseReleaseNotes(p.notes));
  return (
    <div class="upd-notes-body">
      <For
        each={blocks()}
        fallback={<p class="upd-notes-empty">暂无更新说明</p>}
      >
        {(block) => (
          <Switch>
            <Match when={block.kind === "heading" && block}>
              {(b) => <h4>{b().text}</h4>}
            </Match>
            <Match when={block.kind === "list" && block}>
              {(b) => (
                <ul>
                  <For each={b().items}>
                    {(item) => (
                      <li>
                        <InlineRun tokens={item} />
                      </li>
                    )}
                  </For>
                </ul>
              )}
            </Match>
            <Match when={block.kind === "paragraph" && block}>
              {(b) => (
                <p>
                  <InlineRun tokens={b().tokens} />
                </p>
              )}
            </Match>
          </Switch>
        )}
      </For>
    </div>
  );
}
