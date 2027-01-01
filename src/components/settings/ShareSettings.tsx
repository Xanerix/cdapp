import { Show, createSignal, onMount } from "solid-js";
import { api, errorText, type AgoraRegionPreference } from "../../lib/api";
import { sharing } from "../../stores/share";
import { voicePlatform } from "../../stores/voice";
import { watching } from "../../stores/watch";
import { Note, Row, Section, Select } from "./parts";

export default function ShareSettings() {
  const [prefs, setPrefs] = createSignal<AgoraRegionPreference>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const description = () => {
    const value = prefs();
    if (!value) return;
    return (value.region ?? value.system) === "china" ? "使用中国大陆接入点" : "由声网自动选择接入点";
  };

  onMount(() => {
    void api.kookAgoraRegion().then(setPrefs, (e) => setError(errorText(e)));
  });

  async function change(value: string) {
    const previous = prefs();
    if (!previous || saving()) return;
    const region = value === "china" || value === "auto" ? value : null;
    setSaving(true);
    setError("");
    setPrefs({ ...previous, region });
    try {
      setPrefs(await api.setKookAgoraRegion(region));
    } catch (e) {
      setPrefs(previous);
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="KOOK 屏幕共享"
      notes={
        <>
          <Show when={voicePlatform() === "kook" && (sharing() || watching())}><Note>共享和观看全部结束后生效。</Note></Show>
          <Show when={error()}>{(message) => <Note warn>{message()}</Note>}</Show>
        </>
      }
    >
      <Row label="声网接入区域" for="st-agora-region" desc={description()}>
        <Select id="st-agora-region" label="声网接入区域" value={prefs()?.region ?? "system"} disabled={!prefs() || saving()} onChange={(v) => void change(v)}>
          <option value="system">跟随系统语言</option>
          <option value="china">中国大陆</option>
          <option value="auto">自动</option>
        </Select>
      </Row>
    </Section>
  );
}
