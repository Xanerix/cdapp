import { listen as subscribe } from "@tauri-apps/api/event";
import { formatErr, logUiAnomaly } from "../diag";

export type { UnlistenFn } from "@tauri-apps/api/event";

export const listen: typeof subscribe = (event, handler, options) => {
  const result = subscribe(event, handler, options);
  void result.catch((e) => logUiAnomaly(`listen:${event}`, `订阅应用事件失败：${formatErr(e)}`));
  return result;
};
