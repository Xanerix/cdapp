package io.github.mistyry.cdapp.mobile

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SessionVaultTest {
  private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
  private val prefs get() = context.getSharedPreferences("cdapp.sessions", Context.MODE_PRIVATE)
  private val first = "instrumentation-one"
  private val second = "instrumentation-two"
  private val value = "sample-登录-123"

  @Before
  @After
  fun clearTestSlots() {
    SessionVault(context).apply { clear(first); clear(second) }
  }

  @Test
  fun sessionsAreEncryptedAndIndependentAcrossRestarts() {
    val vault = SessionVault(context)
    assertNull(vault.read(first))
    vault.write(first, value)
    val original = prefs.getString(first, null)!!
    assertFalse(original.contains(value))
    vault.write(first, value)
    assertNotEquals(original, prefs.getString(first, null))
    vault.write(second, "independent")
    val restored = SessionVault(context)
    assertEquals(value, restored.read(first))
    restored.clear(first)
    assertNull(restored.read(first))
    assertEquals("independent", restored.read(second))
  }

  @Test
  fun aMissingKeystoreEntryPromptsANewLoginAndCanBeReplaced() {
    val vault = SessionVault(context)
    vault.write(first, value)
    val previous = prefs.getString(first, null)
    vault.clear(first)
    prefs.edit().putString(first, previous).commit()
    assertNull(vault.read(first))
    assertFalse(prefs.contains(first))
    vault.write(first, "new-session")
    assertEquals("new-session", SessionVault(context).read(first))
  }

  @Test
  fun mismatchedDataIsRemovedWithoutAffectingTheOtherSlot() {
    val vault = SessionVault(context)
    vault.write(first, value)
    vault.write(second, "independent")
    prefs.edit().putString(second, prefs.getString(first, null)).commit()
    assertNull(vault.read(second))
    assertFalse(prefs.contains(second))
    assertEquals(value, vault.read(first))
  }
}
