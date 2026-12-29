package io.github.mistyry.cdapp.mobile

import android.webkit.WebView
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import androidx.test.ext.junit.runners.AndroidJUnit4
import app.tauri.plugin.JSObject
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CaptchaDialogTest {
  @Test
  fun localSdkShellCanCancelWithoutNavigatingOrUsingAppIpc() {
    cancelPage("oopz-captcha.localhost", "void.oopz.vip")
  }

  @Test
  fun kookVerificationUsesItsOwnIsolatedOriginAndCanCancel() {
    cancelPage("kook-captcha.localhost", "kook-verify.localhost")
  }

  private fun cancelPage(local: String, callback: String) {
    val results = LinkedBlockingQueue<String>()
    val content = JSObject().apply {
      put("html", """<html><head><script src="/captcha.js"></script></head></html>""")
      put("css", "")
      put("hosts", JSONArray())
      if (local != "oopz-captcha.localhost") put("localHost", local)
      put("callbackHost", callback)
      // Exercise only the cancel callback. No Tencent request, SMS API or credential is used.
      put("js", """
        if (!window.ipc && !window.__TAURI_INTERNALS__ && location.hostname === '$local') {
          window.location.replace('https://$callback/?ret=2');
        }
      """)
      put("policy", "default-src 'self'; script-src 'self'; connect-src 'none'")
    }
    val inst = InstrumentationRegistry.getInstrumentation()
    lateinit var web: WebView
    inst.runOnMainSync {
      web = WebView(inst.targetContext)
      CaptchaPage(content).load(web) { results.offer(it) }
    }
    try {
      assertEquals("https://$callback/?ret=2", results.poll(15, TimeUnit.SECONDS))
      assertTrue(results.isEmpty())
    } finally {
      inst.runOnMainSync { web.stopLoading(); web.destroy() }
    }
  }
}
