import type { Channel } from "@tauri-apps/api/core";
import { invoke } from "./invoke";

export type UpdateChannel = "stable" | "nightly";

export type UpdateInfo = {
  currentVersion: string;
  version: string;
  notes: string;
  pubDate: string | null;
  releaseUrl: string;
};

export type UpdateProgress =
  | { stage: "downloading"; downloaded: number; total: number | null }
  | { stage: "verifying" }
  | { stage: "installing" };

export type UpdateStatus =
  | { phase: "idle" | "checking" | "up_to_date"; currentVersion: string; channel: UpdateChannel }
  | { phase: "available"; channel: UpdateChannel; info: UpdateInfo }
  | {
      phase: "downloading";
      channel: UpdateChannel;
      info: UpdateInfo;
      downloaded: number;
      total: number | null;
    }
  | { phase: "verifying" | "installing"; channel: UpdateChannel; info: UpdateInfo }
  | {
      phase: "error";
      currentVersion: string;
      channel: UpdateChannel;
      info: UpdateInfo | null;
      message: string;
    };

export type UpdateCheckResult =
  | { status: "up_to_date"; currentVersion: string; channel: UpdateChannel }
  | { status: "available"; channel: UpdateChannel; info: UpdateInfo };

export const updaterApi = {
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  updateSetChannel: (channel: UpdateChannel) =>
    invoke<UpdateStatus>("update_set_channel", { channel }),
  updateCheck: () => invoke<UpdateCheckResult>("update_check"),
  updateInstall: (progress: Channel<UpdateProgress>) => invoke<void>("update_install", { progress }),
};
