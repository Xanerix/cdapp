(() => {
  "use strict";
  const { appId, callbackUrl } = document.currentScript.dataset;
  const dark = document.documentElement.dataset.theme === "dark";
  const loading = document.getElementById("captcha-loading");
  let finished = false;

  function finish(ret, fields) {
    if (finished) return;
    finished = true;
    const params = new URLSearchParams({ ret, ...fields });
    window.location.replace(callbackUrl + "?" + params);
  }

  const fail = () => finish(1);
  const cancel = () => finish(2);
  function callback(res) {
    if (res?.ret === 0) {
      finish(0, { ticket: res.ticket || "", randStr: res.randstr || "" });
    } else if (res?.ret === 2) {
      cancel();
    } else {
      fail();
    }
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  });

  function watchIframe() {
    if (!document.body || typeof MutationObserver !== "function") return;
    const observer = new MutationObserver(() => {
      const frame = document.querySelector("iframe");
      if (!frame) return;
      observer.disconnect();
      frame.addEventListener("load", () => loading?.classList.add("hidden"), { once: true });
      frame.addEventListener("error", fail, { once: true });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function start() {
    if (typeof TencentCaptcha !== "function") {
      fail();
      return;
    }
    watchIframe();
    try {
      const captcha = new TencentCaptcha(appId, callback, {
        type: "embed",
        enableDarkMode: dark ? "force" : false,
        needFeedBack: false,
      });
      captcha.show();
    } catch {
      fail();
    }
  }

  const sdk = document.createElement("script");
  sdk.src = "https://turing.captcha.qcloud.com/TJCaptcha.js";
  sdk.async = true;
  sdk.addEventListener("load", start, { once: true });
  sdk.addEventListener("error", fail, { once: true });
  document.head.appendChild(sdk);
})();
