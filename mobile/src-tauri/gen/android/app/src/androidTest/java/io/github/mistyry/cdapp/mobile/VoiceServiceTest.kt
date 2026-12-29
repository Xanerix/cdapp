package io.github.mistyry.cdapp.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** No credentials or RTC room. Run on an isolated emulator started with -no-audio. */
@RunWith(AndroidJUnit4::class)
class VoiceServiceTest {
  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
  private val app get() = instrumentation.targetContext
  private fun notice(): Notification? = app.getSystemService(NotificationManager::class.java)
    .activeNotifications.firstOrNull { it.id == VoiceService.NOTIFICATION }?.notification

  private fun waitFor(condition: () -> Boolean) {
    val deadline = SystemClock.elapsedRealtime() + 8000
    while (SystemClock.elapsedRealtime() < deadline) {
      if (condition()) return
      SystemClock.sleep(100)
    }
    assertTrue("voice service state not reached", condition())
  }

  // Same channel count and rate requested by the KOOK capture chain.
  // Discard all samples, keeping only the count from the last two seconds.
  private fun checkBackgroundInput(activity: android.app.Activity) {
    val format = AudioFormat.Builder().setSampleRate(48000)
      .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build()
    val recorder = AudioRecord.Builder()
      .setAudioSource(MediaRecorder.AudioSource.MIC)
      .setAudioFormat(format)
      .setBufferSizeInBytes(maxOf(19200, AudioRecord.getMinBufferSize(48000,
        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)))
      .build()
    val scratch = ShortArray(1920)
    try {
      assertEquals(AudioRecord.STATE_INITIALIZED, recorder.state)
      recorder.startRecording()
      waitFor { recorder.activeRecordingConfiguration != null }
      assertFalse(recorder.activeRecordingConfiguration!!.isClientSilenced)
      instrumentation.runOnMainSync { assertTrue(activity.moveTaskToBack(true)) }
      waitFor { !activity.hasWindowFocus() }
      val started = SystemClock.elapsedRealtime()
      var tailSamples = 0
      while (SystemClock.elapsedRealtime() - started < 12000) {
        val n = recorder.read(scratch, 0, scratch.size, AudioRecord.READ_NON_BLOCKING)
        assertTrue("AudioRecord read error $n", n >= 0)
        if (SystemClock.elapsedRealtime() - started >= 10000) tailSamples += n
        SystemClock.sleep(20)
      }
      assertFalse(activity.hasWindowFocus())
      assertEquals(AudioRecord.RECORDSTATE_RECORDING, recorder.recordingState)
      assertNotNull(recorder.activeRecordingConfiguration)
      assertFalse("Android silenced the background client", recorder.activeRecordingConfiguration!!.isClientSilenced)
      assertTrue("No sustained audio in the final 2 seconds: $tailSamples", tailSamples > 48000)
      android.util.Log.i("CdappVoiceTest", "background input frames in final 2s=$tailSamples silenced=false")
    } finally {
      if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) recorder.stop()
      recorder.release()
      scratch.fill(0)
    }
  }

  @Test
  fun preservesForegroundMicAndIgnoresOldControls() {
    assumeTrue(Build.VERSION.SDK_INT >= 30 && (Build.HARDWARE == "ranchu" || Build.HARDWARE == "goldfish"))
    assertEquals(PackageManager.PERMISSION_GRANTED, app.checkSelfPermission(Manifest.permission.RECORD_AUDIO))
    val activity = instrumentation.startActivitySync(Intent(app, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    waitFor { activity.hasWindowFocus() }
    val calls = LinkedBlockingQueue<String>()
    val generation = 810L
    val next = generation + 1
    try {
      assertTrue(VoiceService.begin(app, generation, "KOOK") { calls.offer(it) })
      VoiceService.status(generation, "connected", false, 0)
      waitFor { notice()?.actions?.size == 1 }
      assertTrue(notice()?.extras?.getCharSequence(Notification.EXTRA_TEXT).toString().contains("关闭"))
      instrumentation.runOnMainSync {
        assertTrue(VoiceService.enableMicrophone(generation, 3))
      }
      waitFor { notice()?.actions?.size == 2 }
      val controls = notice()!!.actions
      val stale = controls.last().actionIntent
      // Keep a real Android foreground service active while the Activity is stopped.
      if (InstrumentationRegistry.getArguments().getString("virtualInput") == "true") {
        checkBackgroundInput(activity)
      } else {
        instrumentation.runOnMainSync { activity.moveTaskToBack(true) }
        waitFor { !activity.hasWindowFocus() }
        SystemClock.sleep(12000)
      }
      VoiceService.status(generation, null, true, 2)
      instrumentation.runOnMainSync { assertTrue(VoiceService.running(generation)) }
      assertEquals(2, notice()?.actions?.size)
      assertNull(calls.poll())
      controls.first().actionIntent.send()
      assertEquals("mute", calls.poll(5, TimeUnit.SECONDS))
      VoiceService.status(generation, null, true, 4)
      waitFor { notice()?.actions?.size == 1 }
      notice()!!.actions.last().actionIntent.send()
      assertEquals("leave", calls.poll(5, TimeUnit.SECONDS))
      VoiceService.end(generation)
      waitFor { notice() == null }
      app.startActivity(Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      waitFor { activity.hasWindowFocus() }
      assertTrue(VoiceService.begin(app, next, "OOPZ") { calls.offer(it) })
      waitFor { notice()?.actions?.size == 1 }
      stale.send()
      assertNull(calls.poll(750, TimeUnit.MILLISECONDS))
      instrumentation.runOnMainSync { assertTrue(VoiceService.running(next)) }
    } finally {
      VoiceService.end(generation)
      VoiceService.end(next)
      waitFor { notice() == null }
    }
  }
}
