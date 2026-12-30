// Runs in the separate verification window. No phone, password or app commands.
(() => {
  const { provider, instance } = document.documentElement.dataset;
  const status = document.querySelector('[role="status"]');
  let finished = false;
  let watchdog = 0;
  function finish(ret, ticket, randStr) {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    const query = new URLSearchParams({ ret: String(ret) });
    if (ticket) query.set("ticket", ticket);
    if (randStr) query.set("randStr", randStr);
    location.replace("https://kook-verify.localhost/?" + query.toString());
  }
  document.getElementById("cancel").onclick = () => finish(2);
  const unavailable = () => finish(3);
  const ready = () => {
    clearTimeout(watchdog);
    status.textContent = "请完成下方验证";
  };
  const script = document.createElement("script");
  script.onerror = unavailable;
  watchdog = setTimeout(unavailable, 30000);
  script.onload = () => {
    if (finished) return;
    try {
      if (provider === "yidun") {
        window.initNECaptcha({
          captchaId: instance,
          mode: "popup",
          width: Math.min(320, window.innerWidth - 24) + "px",
          apiVersion: 2,
          onVerify(error, result) {
            if (!error && result?.validate) finish(0, result.validate);
          },
          onClose: () => finish(2),
        }, widget => {
          if (finished) return;
          ready();
          widget.verify();
        }, unavailable);
      } else {
        const widget = new window.TencentCaptcha(instance, result => {
          if (result?.ret === 2) return finish(2);
          if (result?.ret !== 0 || !result.ticket || !result.randstr) return finish(1);
          finish(0, result.ticket, result.randstr);
        }, { ready });
        widget.show();
        ready();
      }
    } catch {
      unavailable();
    }
  };
  script.src = provider === "yidun"
    ? "https://cstaticdun.126.net/load.min.js"
    : "https://turing.captcha.qcloud.com/TCaptcha.js";
  document.head.appendChild(script);
})();
