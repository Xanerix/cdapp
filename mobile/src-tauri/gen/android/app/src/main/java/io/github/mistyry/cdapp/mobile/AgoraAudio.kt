package io.github.mistyry.cdapp.mobile

import android.content.Context
import app.tauri.plugin.Channel
import app.tauri.plugin.JSObject
import io.agora.rtc2.ChannelMediaOptions
import io.agora.rtc2.Constants
import io.agora.rtc2.IRtcEngineEventHandler
import io.agora.rtc2.RtcEngine
import io.agora.rtc2.RtcEngineConfig

// All engine operations run on VoicePlugin's serial worker. Native callbacks
// carry the engine id so a delayed event cannot affect a replacement room.
internal class AgoraAudio(private val context: Context) {
  companion object {
    // Load from the application namespace. Android's system loader cannot
    // discover this bundled extension when the SDK asks for it via dlopen.
    fun checkLibraries(): Int {
      System.loadLibrary("agora_ffmpeg_extension")
      // This calls the SDK through JNI. The separate media engine version
      // may be empty until a real room has supplied the App ID.
      if (RtcEngine.getSdkVersion().isNullOrBlank()) return -10006
      return 0
    }
  }

  var id = 0L
    private set
  private var engine: RtcEngine? = null
  private var stream = -1
  private var publishing = false

  private fun options(mic: Boolean) = ChannelMediaOptions().apply {
    channelProfile = Constants.CHANNEL_PROFILE_LIVE_BROADCASTING
    clientRoleType = Constants.CLIENT_ROLE_BROADCASTER
    autoSubscribeAudio = true
    autoSubscribeVideo = false
    publishMicrophoneTrack = mic
    publishCameraTrack = false
    enableAudioRecordingOrPlayout = true
  }

  private var recordingGain = 100

  fun gain(value: Int): Int {
    val rc = engine?.adjustRecordingSignalVolume(value) ?: 0
    if (rc == 0) recordingGain = value
    return rc
  }

  fun join(args: JSObject, events: Channel, gain: Int): Int {
    close()
    val status = checkLibraries()
    if (status != 0) return status
    val session = args.getLong("id")
    val config = RtcEngineConfig().apply {
      mContext = context
      mAppId = args.getString("appId")
      mChannelProfile = Constants.CHANNEL_PROFILE_LIVE_BROADCASTING
      mEventHandler = Callbacks(session, events)
      mLogConfig = RtcEngineConfig.LogConfig().apply { level = Constants.LOG_LEVEL_NONE }
    }
    val e = RtcEngine.create(config) ?: return -7
    id = session
    engine = e
    recordingGain = gain.coerceIn(50, 200)
    // publishMicrophoneTrack alone does not stop local capture.
    val disabled = e.enableLocalAudio(false)
    if (disabled != 0) return disabled
    e.setAudioProfile(Constants.AUDIO_PROFILE_SPEECH_STANDARD)
    e.enableAudioVolumeIndication(200, 3, true)
    val rc = e.joinChannel(
      args.getString("token"), args.getString("room"),
      args.getLong("uid").toInt(), options(false)
    )
    if (rc == 0) stream = e.createDataStream(true, true)
    return rc
  }

  fun publish(on: Boolean): Int = try {
    setPublishing(on)
  } catch (e: Exception) {
    // An exception after enableLocalAudio(true) must also stop the recorder.
    close()
    throw e
  } catch (e: LinkageError) {
    close()
    throw e
  }

  private fun setPublishing(on: Boolean): Int {
    val e = engine ?: return -7
    if (!on) {
      // Stop capture even when a network-side channel update fails.
      e.muteLocalAudioStream(true)
      e.updateChannelMediaOptions(options(false))
      publishing = false
      val rc = e.enableLocalAudio(false)
      if (rc != 0) close()
      return rc
    }
    if (publishing) return 0
    var rc = e.enableLocalAudio(true)
    if (rc == 0) rc = e.adjustRecordingSignalVolume(recordingGain)
    if (rc == 0) rc = e.updateChannelMediaOptions(options(true))
    if (rc == 0) rc = e.muteLocalAudioStream(false)
    if (rc == 0) publishing = true else setPublishing(false)
    return rc
  }

  fun signal(data: String): Int {
    val e = engine ?: return -7
    if (stream < 0) stream = e.createDataStream(true, true)
    return if (stream < 0) stream else e.sendStreamMessage(stream, data.toByteArray(Charsets.UTF_8))
  }

  fun renew(token: String): Int = engine?.renewToken(token) ?: -7

  fun close() {
    val e = engine ?: return
    engine = null
    id = 0
    stream = -1
    publishing = false
    try {
      runCatching { e.muteLocalAudioStream(true) }
      runCatching { e.enableLocalAudio(false) }
      e.leaveChannel()
    } finally {
      RtcEngine.destroy()
    }
  }

  private class Callbacks(val id: Long, val events: Channel) : IRtcEngineEventHandler() {
    private fun send(type: String, vararg fields: Pair<String, Any>) =
      events.sendObject(mapOf("type" to type, "id" to id, *fields))

    override fun onJoinChannelSuccess(channel: String?, uid: Int, elapsed: Int) = send("joined")
    override fun onRejoinChannelSuccess(channel: String?, uid: Int, elapsed: Int) = send("rejoined")
    override fun onUserJoined(uid: Int, elapsed: Int) = send("peer", "uid" to uid.toUInt().toLong())
    override fun onUserOffline(uid: Int, reason: Int) = send("left", "uid" to uid.toUInt().toLong())
    override fun onConnectionStateChanged(state: Int, reason: Int) =
      send("connection", "state" to state, "reason" to reason)

    override fun onTokenPrivilegeWillExpire(token: String?) = send("renew")
    override fun onRequestToken() = send("renew")
    override fun onError(err: Int) = send("error", "code" to err)
    override fun onLocalAudioStateChanged(state: Int, reason: Int) {
      if (state == Constants.LOCAL_AUDIO_STREAM_STATE_FAILED) send("micFailed", "code" to reason)
      if (state == Constants.LOCAL_AUDIO_STREAM_STATE_ENCODING) send("micActive")
    }

    override fun onStreamMessage(uid: Int, streamId: Int, data: ByteArray?) {
      if (data != null && data.size in 1..1024) {
        send("data", "uid" to uid.toUInt().toLong(), "data" to String(data, Charsets.UTF_8))
      }
    }

    override fun onAudioVolumeIndication(speakers: Array<AudioVolumeInfo>?, totalVolume: Int) {
      if (speakers.isNullOrEmpty()) return
      val active = speakers.filter { it.uid != 0 && it.volume >= 12 }.map { it.uid.toUInt().toLong() }
      val local = speakers.firstOrNull { it.uid == 0 }?.volume
      if (active.isNotEmpty() || local != null) {
        send("levels", "peers" to active, "local" to (local ?: -1))
      }
    }
  }
}
