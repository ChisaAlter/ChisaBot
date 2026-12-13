package cn.ayase.chisabot

import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException

class UpdaterUxRecoveryTest {

    private class MemoryPrefs : SharedPreferences {
        private val data = mutableMapOf<String, Any?>()

        override fun getAll(): MutableMap<String, *> = data.toMutableMap()
        override fun getString(key: String?, defValue: String?): String? = data[key] as? String ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = data[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = data[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = data[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = data[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = mutableMapOf<String, Any?>()
            private val removed = mutableSetOf<String>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = this
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) removed += key }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean {
                apply()
                return true
            }
            override fun apply() {
                if (clearAll) data.clear()
                removed.forEach { data.remove(it) }
                data.putAll(pending)
            }
        }
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    }

    @Test
    fun deferCooldown_suppressesSameVersionFor24HoursAndResetsOnNewVersionOrClear() {
        val prefs = MemoryPrefs()
        val t0 = 1_700_000_000_000L

        assertFalse(isUpdateDeferred(prefs, "0.2.0", t0))

        recordDeferredUpdate(prefs, "0.2.0", t0)
        assertTrue(isUpdateDeferred(prefs, "0.2.0", t0))
        assertTrue(isUpdateDeferred(prefs, "0.2.0", t0 + UPDATE_DEFER_WINDOW_MS - 1L))
        assertFalse(isUpdateDeferred(prefs, "0.2.0", t0 + UPDATE_DEFER_WINDOW_MS))
        assertFalse(isUpdateDeferred(prefs, "0.2.1", t0 + 1_000L))
        // Clock rollback does not permanently suppress
        assertFalse(isUpdateDeferred(prefs, "0.2.0", t0 - 1L))

        clearDeferredUpdate(prefs)
        assertFalse(isUpdateDeferred(prefs, "0.2.0", t0 + 1_000L))
    }

    @Test
    fun indeterminateProgress_activatesWhenContentLengthMissingOrNonPositive() {
        assertTrue(shouldUseIndeterminateDownloadProgress(-1L))
        assertTrue(shouldUseIndeterminateDownloadProgress(0L))
        assertFalse(shouldUseIndeterminateDownloadProgress(1L))
        assertFalse(shouldUseIndeterminateDownloadProgress(25_000_000L))
    }

    @Test
    fun formatUpdateFailureMessage_returnsPlainChineseWithoutLeakingExceptionNames() {
        val samples = listOf(
            UpdateChecksumException(),
            SocketTimeoutException("Read timed out"),
            UnknownHostException("updates.example.com"),
            ConnectException("Connection refused"),
            SSLHandshakeException("Chain validation failed"),
            SecurityException("path escape"),
            IOException("unexpected end of stream"),
            RuntimeException("java.lang.IllegalStateException: raw internal stack"),
        )
        for (err in samples) {
            val msg = formatUpdateFailureMessage(err)
            assertTrue("Message should not be blank for $err", msg.isNotBlank())
            assertFalse("Message leaked Exception name: $msg", msg.contains("Exception"))
            assertFalse("Message leaked java package: $msg", msg.contains("java."))
            assertFalse("Message leaked raw message: $msg", msg.contains("raw internal stack"))
        }

        assertTrue(formatUpdateFailureMessage(UpdateChecksumException()).contains("校验"))
        assertTrue(formatUpdateFailureMessage(SocketTimeoutException("timeout")).contains("超时"))
        assertTrue(formatUpdateFailureMessage(UnknownHostException("host")).contains("连接"))
    }

    @Test
    fun actionCheckUpdate_matchesShortcutsXmlAction() {
        assertEquals("cn.ayase.chisabot.CHECK_UPDATE", MainActivity.ACTION_CHECK_UPDATE)
    }
}
