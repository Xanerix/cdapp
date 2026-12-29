package io.github.mistyry.cdapp.mobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

@InvokeArg
class PrepareArgs {
  var generation: Long = 0
  var kook: Boolean = false
  var probe: Boolean = false
  var gain: Int = 100
  lateinit var events: Channel
}

private const val NO_MIC = -10001
private const val NOT_ACTIVE = -10002
private const val NO_FOCUS = -10003
private const val SDK_ERROR = -10004
private const val NO_SERVICE = -10008

private fun Invoke.result(code: Int = 0) = resolve(JSObject().apply { put("code", code) })

// Only the Rust voice commands can reach this plugin. In particular no token or
// native engine API is made available to the web content.
@TauriPlugin(permissions = [
  Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "mic"),
  Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notices")
])
class VoicePlugin(private val host: Activity) : Plugin(host) {
  private val manager = host.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val worker = Executors.newSingleThreadExecutor()
  private val rtc = AgoraAudio(host.applicationContext)
  @Volatile private var current: PrepareArgs? = null
  @Volatile private var visible = true
  private var focus: AudioFocusRequest? = null
  private var prompting = false
  private var askedNotifications = false

  private fun granted() =
    host.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

  private fun isActive(generation: Long) =
    visible && !host.isFinishing && !host.isDestroyed && current?.generation == generation

  // Never block the UI thread or destroy the SDK from one of its own callbacks.
  private fun run(invoke: Invoke, block: () -> Int) {
    val job = Runnable {
      val code = try {
        block()
      } catch (e: Exception) {
        if (BuildConfig.DEBUG) android.util.Log.w("CdappAudio", e.javaClass.simpleName)
        SDK_ERROR
      } catch (e: LinkageError) {
        if (BuildConfig.DEBUG) android.util.Log.w("CdappAudio", e.javaClass.simpleName)
        -10005
      }
      invoke.result(code)
    }
    try {
      worker.execute(job)
    } catch (_: RejectedExecutionException) {
      invoke.result(NOT_ACTIVE)
    }
  }

  private fun release() {
    current?.let { VoiceService.end(it.generation) }
    current = null
    focus?.let { manager.abandonAudioFocusRequest(it) }
    focus = null
    rtc.close()
  }

  @Command
  fun callNotifications(invoke: Invoke) {
    host.runOnUiThread {
      if (Build.VERSION.SDK_INT < 33 || !visible || prompting || askedNotifications ||
        host.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
        invoke.result()
      } else {
        askedNotifications = true
        prompting = true
        try {
          requestPermissionForAlias("notices", invoke, "onNotices")
        } catch (_: IllegalStateException) {
          prompting = false
          invoke.result()
        }
      }
    }
  }

  @PermissionCallback
  fun onNotices(invoke: Invoke) {
    prompting = false
    // Denying notification display must not prevent joining a voice room.
    invoke.result()
  }

  @Command
  fun prepareVoice(invoke: Invoke) = run(invoke) {
    val args = invoke.parseArgs(PrepareArgs::class.java)
    release()
    if (!visible) return@run NOT_ACTIVE
    if (!args.probe) {
      val provider = if (args.kook) "KOOK" else "OOPZ"
      val ready = VoiceService.begin(host.applicationContext, args.generation, provider) { action ->
        if (current?.generation == args.generation) {
          if (action == "leave") leave(args) else quiet()
        }
      }
      if (!ready) return@run NO_SERVICE
    }
    if (args.kook && !args.probe) {
      val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setOnAudioFocusChangeListener { change ->
          if ((change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
            && current?.generation == args.generation) quiet()
        }.build()
      val acquired = runCatching {
        manager.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      }.getOrDefault(false)
      if (!acquired) {
        VoiceService.end(args.generation)
        return@run NO_FOCUS
      }
      focus = req
    }
    current = args
    0
  }

  @Command
  fun releaseVoice(invoke: Invoke) = run(invoke) {
    if (current?.generation == invoke.getArgs().getLong("generation")) release()
    0
  }

  @Command
  fun voiceStatus(invoke: Invoke) {
    val args = invoke.getArgs()
    VoiceService.status(args.getLong("generation"), args.getString("phase", null),
      args.getBoolean("muted"), args.optLong("ticket"))
    invoke.result()
  }

  @Command
  fun inputGain(invoke: Invoke) = run(invoke) {
    val args = invoke.getArgs()
    val session = current ?: return@run NOT_ACTIVE
    if (args.getLong("generation") != session.generation || session.kook || session.probe) return@run NOT_ACTIVE
    val gain = args.getInt("gain").coerceIn(50, 200)
    val rc = rtc.gain(gain)
    if (rc == 0) session.gain = gain
    rc
  }

  // Only explicit unmute and user-initiated local mic tests request RECORD_AUDIO.
  @Command
  fun microphone(invoke: Invoke) {
    host.runOnUiThread {
      if (!isActive(invoke.getArgs().getLong("generation")) || prompting) {
        invoke.result(NOT_ACTIVE)
      } else if (granted()) {
        allowMicrophone(invoke)
      } else {
        prompting = true
        try {
          requestPermissionForAlias("mic", invoke, "onMicrophone")
        } catch (_: IllegalStateException) {
          prompting = false
          invoke.result(NOT_ACTIVE)
        }
      }
    }
  }

  @PermissionCallback
  fun onMicrophone(invoke: Invoke) {
    prompting = false
    allowMicrophone(invoke)
  }

  private fun allowMicrophone(invoke: Invoke) {
    val args = invoke.getArgs()
    val generation = args.getLong("generation")
    when {
      !isActive(generation) -> invoke.result(NOT_ACTIVE)
      !granted() -> invoke.result(NO_MIC)
      current?.probe == true -> invoke.result()
      VoiceService.enableMicrophone(generation, args.getLong("ticket")) -> invoke.result()
      else -> invoke.result(NO_SERVICE)
    }
  }

  @Command
  fun probeRtc(invoke: Invoke) = run(invoke) {
    val args = current ?: return@run NOT_ACTIVE
    if (args.generation != invoke.getArgs().getLong("generation")) return@run NOT_ACTIVE
    val status = AgoraAudio.checkLibraries()
    if (status != 0) return@run status
    args.events.sendObject(mapOf("type" to "probe", "generation" to args.generation))
    0
  }

  @Command
  fun rtcJoin(invoke: Invoke) = run(invoke) {
    val args = invoke.getArgs()
    val session = current ?: return@run NOT_ACTIVE
    if (session.kook || session.generation != args.getLong("generation")) return@run NOT_ACTIVE
    rtc.join(args, session.events, session.gain)
  }

  @Command
  fun rtcUpdate(invoke: Invoke) = run(invoke) {
    val args = invoke.getArgs()
    val id = args.getLong("id")
    if (rtc.id != id) return@run NOT_ACTIVE
    when (args.getString("op")) {
      "publish" -> {
        val on = args.getBoolean("on")
        if (on && (!visible || !granted())) return@run if (visible) NO_MIC else NOT_ACTIVE
        rtc.publish(on)
      }
      "signal" -> rtc.signal(args.getString("data"))
      "renew" -> rtc.renew(args.getString("token"))
      "leave" -> { rtc.close(); 0 }
      else -> NOT_ACTIVE
    }
  }

  private fun quiet() {
    val session = current ?: return
    // Stop native capture independently of the timing of the Rust callback.
    if (!session.kook) {
      worker.execute {
        if (current?.generation == session.generation) runCatching { rtc.publish(false) }
      }
    }
    session.events.sendObject(mapOf("type" to "mute", "generation" to session.generation))
  }

  private fun leave(session: PrepareArgs) {
    quiet()
    session.events.sendObject(mapOf("type" to "leave", "generation" to session.generation))
  }

  override fun onStop(activity: AppCompatActivity) {
    visible = false
    val session = current ?: return
    if (session.probe || prompting || !VoiceService.running(session.generation)) quiet()
  }

  override fun onResume(activity: AppCompatActivity) {
    visible = true
  }

  override fun onDestroy(activity: AppCompatActivity) {
    visible = false
    current?.let { leave(it) }
    worker.execute { runCatching { release() } }
    worker.shutdown()
  }
}
