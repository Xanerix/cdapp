package io.github.mistyry.cdapp.mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.KeyStore
import java.util.concurrent.Executors
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Only Rust can call this plugin. The WebView capability exposes the login commands.
@TauriPlugin
class AuthPlugin(private val host: Activity) : Plugin(host) {
  private val worker = Executors.newSingleThreadExecutor()
  private val vault = SessionVault(host.applicationContext)
  private var challenge: CaptchaDialog? = null

  @Command
  fun credentials(invoke: Invoke) {
    worker.execute {
      try {
        val args = invoke.getArgs()
        val slot = args.getString("platform")
        require(slot == "kook" || slot == "oopz")
        val result = JSObject()
        when (args.getString("op")) {
          "write" -> vault.write(slot, args.getString("value"))
          "read" -> vault.read(slot)?.let { result.put("value", it) }
          "delete" -> vault.clear(slot)
          else -> error("Unknown operation")
        }
        invoke.resolve(result)
      } catch (_: Exception) {
        invoke.reject("无法访问设备安全存储")
      }
    }
  }

  @Command
  fun kookPolicy(invoke: Invoke) {
    val path = when (invoke.getArgs().getString("policy")) {
      "terms" -> "protocol.html"
      "privacy" -> "privacy.html"
      else -> return invoke.reject("未知的协议")
    }
    host.runOnUiThread {
      try {
        host.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://www.kookapp.cn/$path?external=true")))
        invoke.resolve(JSObject())
      } catch (_: Exception) {
        invoke.reject("无法打开 KOOK 协议")
      }
    }
  }

  @Command
  fun captcha(invoke: Invoke) {
    host.runOnUiThread {
      if (challenge != null || host.isFinishing || host.isDestroyed) {
        invoke.reject("当前无法打开人机验证")
        return@runOnUiThread
      }
      try {
        val dialog = CaptchaDialog(host, invoke.getArgs()) { url ->
          challenge = null
          invoke.resolve(JSObject().apply { put("url", url) })
        }
        challenge = dialog
        dialog.open()
      } catch (_: Exception) {
        challenge = null
        invoke.reject("无法启动人机验证")
      }
    }
  }

  override fun onDestroy(activity: AppCompatActivity) {
    challenge?.cancel()
    worker.shutdown()
    super.onDestroy(activity)
  }
}

// Serial access on the plugin worker. Preferences contain only the IV and sealed session.
internal class SessionVault(context: Context) {
  private val prefs = context.getSharedPreferences("cdapp.sessions", Context.MODE_PRIVATE)
  private val store by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }
  private fun alias(slot: String) = "cdapp.session.v1.$slot"
  private fun key(slot: String) = store.getKey(alias(slot), null) as? SecretKey

  private fun newKey(slot: String): SecretKey {
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(
        alias(slot), KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256).build()
    )
    return generator.generateKey()
  }

  fun write(slot: String, value: String) {
    require(value.isNotEmpty())
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key(slot) ?: newKey(slot))
    cipher.updateAAD(alias(slot).toByteArray())
    val sealed = cipher.doFinal(value.toByteArray())
    check(cipher.iv.size == 12)
    val blob = Base64.encodeToString(cipher.iv + sealed, Base64.NO_WRAP)
    check(prefs.edit().putString(slot, blob).commit())
  }

  fun read(slot: String): String? {
    val blob = prefs.getString(slot, null) ?: return null
    try {
      val existing = key(slot)
      if (existing == null) {
        clear(slot)
        return null
      }
      val data = Base64.decode(blob, Base64.NO_WRAP)
      require(data.size > 12 + 16)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, existing, GCMParameterSpec(128, data, 0, 12))
      cipher.updateAAD(alias(slot).toByteArray())
      return String(cipher.doFinal(data, 12, data.size - 12), Charsets.UTF_8)
    } catch (_: AEADBadTagException) {
      clear(slot)
    } catch (_: KeyPermanentlyInvalidatedException) {
      clear(slot)
    } catch (_: IllegalArgumentException) {
      clear(slot)
    }
    return null
  }

  fun clear(slot: String) {
    check(prefs.edit().remove(slot).commit())
    if (store.containsAlias(alias(slot))) store.deleteEntry(alias(slot))
  }
}
