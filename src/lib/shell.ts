// Defined only by mobile/vite.config.ts. The desktop app and its tests keep their defaults.
declare const __CDAPP_MOBILE__: boolean;
export const mobileShell = typeof __CDAPP_MOBILE__ !== "undefined" && __CDAPP_MOBILE__;

// Android's Tauri IPC uses postMessage. Avoid expanding a binary body to millions
// of JSON numbers. All full chunks end on a base64 block boundary.
export function mobileUploadBody(bytes: Uint8Array) {
  const chunk = 3 * 8192;
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunk))));
  }
  return { base64: parts.join("") };
}
