package io.github.mistyry.cdapp.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import app.tauri.plugin.JSObject
import java.io.ByteArrayInputStream

internal class CaptchaDialog(
  host: Activity,
  private val resources: JSObject,
  private val done: (String) -> Unit
) {
  private val dialog = Dialog(host, android.R.style.Theme_DeviceDefault_Light_NoActionBar)
  private val web = WebView(host)
  private val callback = "https://" + resources.getString("callbackHost") + "/"
  private val timeout = Runnable { finish(callback + "?ret=1") }
  private var closed = false

  fun open() {
    dialog.setContentView(web)
    dialog.setOnDismissListener { cancel() }
    dialog.show()
    dialog.window?.setLayout(MATCH_PARENT, MATCH_PARENT)
    web.postDelayed(timeout, 180_000)
    CaptchaPage(resources).load(web, ::finish)
  }

  fun cancel() = finish(callback + "?ret=2")

  private fun finish(url: String) {
    if (closed) return
    closed = true
    web.removeCallbacks(timeout)
    web.stopLoading()
    dialog.dismiss()
    (web.parent as? android.view.ViewGroup)?.removeView(web)
    Handler(Looper.getMainLooper()).post { web.destroy() }
    done(url)
  }
}

// This WebView has no JS bridge, app capability or access to app files.
internal class CaptchaPage(private val resources: JSObject) {
  private val local = resources.getString("localHost", "oopz-captcha.localhost")!!
  private val callbackHost = resources.getString("callbackHost")
  private val hosts = resources.getJSONArray("hosts").let { names ->
    (0 until names.length()).map { names.getString(it) }.toSet()
  }

  private fun allowed(url: Uri): Boolean {
    if (url.scheme != "https" || (url.port != -1 && url.port != 443) || url.userInfo != null) return false
    val host = url.host ?: return false
    if (host in hosts) return true
    // The Yidun SDK uses a unique subdomain for each challenge's network check.
    return "*.nstool.netease.com" in hosts &&
      host.substringAfter('.', "") == "nstool.netease.com" && host.indexOf('.') > 0
  }

  private fun response(mime: String, field: String): WebResourceResponse =
    WebResourceResponse(
      mime, "UTF-8", 200, "OK", mapOf(
        "Cache-Control" to "no-store",
        "X-Content-Type-Options" to "nosniff",
        "Content-Security-Policy" to resources.getString("policy")
      ), resources.getString(field).byteInputStream()
    )

  private fun denied() = WebResourceResponse(
    "text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf())
  )

  @SuppressLint("SetJavaScriptEnabled")
  fun load(web: WebView, finish: (String) -> Unit) {
    val main = Handler(Looper.getMainLooper())
    web.settings.apply {
      allowFileAccess = false
      allowContentAccess = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      javaScriptEnabled = true
      domStorageEnabled = true
      cacheMode = WebSettings.LOAD_NO_CACHE
    }
    web.webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (url.scheme == "https" && url.authority == local) {
          return when (url.path) {
            "/" -> response("text/html", "html")
            "/captcha.css" -> response("text/css", "css")
            "/captcha.js" -> response("application/javascript", "js")
            else -> denied()
          }
        }
        return if (!request.isForMainFrame && allowed(url)) null else denied()
      }

      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url
        if (!request.isForMainFrame) return url.toString() != "about:blank" && !allowed(url)
        if (url.scheme == "https" && url.authority == callbackHost && url.path == "/") {
          main.post { finish(url.toString()) }
        }
        return true
      }
    }
    web.loadUrl("https://$local/")
  }
}
