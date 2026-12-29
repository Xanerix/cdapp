package io.github.mistyry.cdapp.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/**
 * A user-initiated voice session owns exactly one foreground service.
 * The Activity, service and Tauri plugins run in the same process. Never
 * resurrect a room from an Intent or persist its credentials.
 */
class VoiceService : Service() {
  private class Call(
    val generation: Long,
    val provider: String,
    val controls: (String) -> Unit,
    val started: CompletableFuture<Boolean>
  ) {
    var phase = "connecting"
    var mic = false
    var ticket = 0L
    var owner: VoiceService? = null
  }

  companion object {
    const val CHANNEL = "voice_calls"
    const val NOTIFICATION = 702
    private const val START = "cdapp.voice.START"
    private const val MUTE = "cdapp.voice.MUTE."
    private const val LEAVE = "cdapp.voice.LEAVE."
    private val main = Handler(Looper.getMainLooper())
    // All state transitions run on main. The voice worker waits only for startup.
    private var call: Call? = null

    fun begin(context: Context, generation: Long, provider: String, controls: (String) -> Unit): Boolean {
      check(Looper.myLooper() != Looper.getMainLooper())
      val next = Call(generation, provider, controls, CompletableFuture())
      main.post {
        if (call != null) {
          next.started.complete(false)
          return@post
        }
        call = next
        try {
          val intent = Intent(context, VoiceService::class.java)
            .setAction(START).putExtra("generation", generation)
          ContextCompat.startForegroundService(context, intent)
        } catch (_: RuntimeException) {
          end(generation)
        }
      }
      return try {
        next.started.get(5, TimeUnit.SECONDS)
      } catch (_: Exception) {
        end(generation)
        false
      }
    }

    fun running(generation: Long) = call?.let { it.generation == generation && it.owner != null } == true

    // Called only on main, after an explicit unmute and while the Activity is visible.
    fun enableMicrophone(generation: Long, ticket: Long): Boolean {
      val active = call?.takeIf { it.generation == generation } ?: return false
      val service = active.owner ?: return false
      if (service.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        return false
      }
      active.ticket = ticket
      active.mic = true
      if (service.foreground(active)) return true
      active.mic = false
      return false
    }

    fun status(generation: Long, phase: String?, muted: Boolean, ticket: Long) {
      onMain {
        val active = call?.takeIf { it.generation == generation } ?: return@onMain
        val service = active.owner ?: return@onMain
        if (phase != null) active.phase = phase
        // A delayed status update may only remove microphone use, never start it.
        if (muted && active.mic && ticket >= active.ticket) {
          active.mic = false
          if (!service.foreground(active)) service.terminate(active)
        } else if (phase != null) {
          service.getSystemService(NotificationManager::class.java)
            .notify(NOTIFICATION, service.notice(active))
        }
      }
    }

    fun end(generation: Long) {
      onMain {
        val active = call?.takeIf { it.generation == generation } ?: return@onMain
        call = null
        active.started.complete(false)
        active.owner?.apply {
          stopForeground(STOP_FOREGROUND_REMOVE)
          stopSelf()
        }
        active.owner = null
      }
    }

    private fun onMain(task: () -> Unit) {
      if (Looper.myLooper() == Looper.getMainLooper()) task() else main.post(task)
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    val channel = NotificationChannel(CHANNEL, "语音通话", NotificationManager.IMPORTANCE_LOW)
    channel.description = "查看通话状态、闭麦或退出语音频道"
    channel.setShowBadge(false)
    getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val active = call
    if (active == null) {
      stopSelfResult(startId)
      return START_NOT_STICKY
    }
    val generation = active.generation
    when (intent?.action) {
      START -> if (intent.getLongExtra("generation", -1) == generation) {
        active.owner = this
        if (foreground(active)) active.started.complete(true) else end(generation)
      }
      MUTE + generation -> if (active.owner === this && active.mic) active.controls("mute")
      LEAVE + generation -> if (active.owner === this) active.controls("leave")
    }
    return START_NOT_STICKY
  }

  private fun foreground(active: Call): Boolean {
    var types = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
    if (active.mic && Build.VERSION.SDK_INT >= 30) {
      types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    }
    return try {
      ServiceCompat.startForeground(this, NOTIFICATION, notice(active), types)
      true
    } catch (e: RuntimeException) {
      if (BuildConfig.DEBUG) android.util.Log.w("CdappAudio", "foreground: " + e.javaClass.simpleName)
      false
    }
  }

  private fun notice(active: Call): Notification {
    val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    val home = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP), flags)
    fun action(type: String) = PendingIntent.getService(this, 0,
      Intent(this, VoiceService::class.java).setAction(type + active.generation), flags)
    val state = when (active.phase) {
      "connected" -> "通话中"
      "reconnecting" -> "正在重连"
      else -> "正在连接"
    }
    val text = if (active.mic) "麦克风已开启" else "麦克风已关闭"
    val n = NotificationCompat.Builder(this, CHANNEL)
      .setContentTitle(active.provider + " 语音 · " + state)
      .setContentText(text).setSmallIcon(R.drawable.ic_voice)
      .setContentIntent(home).setOnlyAlertOnce(true).setOngoing(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    if (active.mic) n.addAction(android.R.drawable.ic_lock_silent_mode, "闭麦", action(MUTE))
    n.addAction(android.R.drawable.ic_menu_close_clear_cancel, "退出语音", action(LEAVE))
    return n.build()
  }

  private fun terminate(active: Call) {
    if (active.owner !== this) return
    active.controls("leave")
    end(active.generation)
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    call?.let(::terminate)
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    call?.let(::terminate)
    super.onDestroy()
  }
}
