package cn.ayase.chisabot

import android.app.Application
import android.content.SharedPreferences
import cn.ayase.chisabot.ui.MainFrameHttpErrorAction
import cn.ayase.chisabot.ui.classifyMainFrameHttpError
import cn.ayase.chisabot.ui.shouldShowWebView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatRecoveryPolicyTest {

    private class InMemorySharedPreferences : SharedPreferences {
        private val values = mutableMapOf<String, Any?>()

        override fun getAll(): MutableMap<String, *> = values.toMutableMap()
        override fun getString(key: String?, defValue: String?): String? = values[key] as? String ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = values[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = values[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = values[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = values[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = values.containsKey(key)
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = mutableMapOf<String, Any?>()
            private val removals = mutableSetOf<String>()
            private var clearAll = false

            override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }
            override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = this
            override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }
            override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }
            override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }
            override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply {
                if (key != null) pending[key] = value
            }
            override fun remove(key: String?): SharedPreferences.Editor = apply {
                if (key != null) removals += key
            }
            override fun clear(): SharedPreferences.Editor = apply { clearAll = true }
            override fun commit(): Boolean { apply(); return true }
            override fun apply() {
                if (clearAll) values.clear()
                removals.forEach { values.remove(it) }
                values.putAll(pending)
            }
        }
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    }

    private fun createViewModel(): AppViewModel {
        val prefs = InMemorySharedPreferences()
        val app = object : Application() {
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        }
        return AppViewModel(app)
    }

    @Test
    fun appViewModel_nshStartupAndRuntimeFailureTransitionsAndResets() {
        val vm = createViewModel()
        assertEquals(NshHealthState.Healthy, vm.nshHealthState)
        assertFalse(vm.nshWebFallbackActive)
        val initialEpoch = vm.nshSessionEpoch

        // Runtime failure keeps web fallback off until user chooses it
        vm.reportNshRuntimeError()
        assertEquals(NshHealthState.RuntimeFailed, vm.nshHealthState)
        assertFalse(vm.nshWebFallbackActive)

        // Retrying native chat resets health and increments nshSessionEpoch
        vm.retryNshNativeChat()
        assertEquals(NshHealthState.Healthy, vm.nshHealthState)
        assertFalse(vm.nshWebFallbackActive)
        assertEquals(initialEpoch + 1L, vm.nshSessionEpoch)

        // User-selected web fallback activates session flag and clears return target
        vm.nshReturnChat = NshChatTarget(agentId = "bot-1", agentName = "Chisa")
        vm.reportNshRuntimeError()
        vm.useNshWebFallbackForSession()
        assertTrue(vm.nshWebFallbackActive)
        assertNull(vm.nshReturnChat)

        // enterApp resets both health state and web fallback flag
        vm.enterApp()
        assertEquals(NshHealthState.Healthy, vm.nshHealthState)
        assertFalse(vm.nshWebFallbackActive)

        // Startup failure activates web fallback and is not downgraded by a late runtime error
        vm.reportNshStartupFailure()
        assertEquals(NshHealthState.StartupFailed, vm.nshHealthState)
        assertTrue(vm.nshWebFallbackActive)
        vm.reportNshRuntimeError()
        assertEquals(NshHealthState.StartupFailed, vm.nshHealthState)

        // switchServer resets recovery state
        vm.switchServer()
        assertEquals(NshHealthState.Healthy, vm.nshHealthState)
        assertFalse(vm.nshWebFallbackActive)
        assertEquals(Screen.Login, vm.screen)

        // expired resets recovery state
        vm.reportNshStartupFailure()
        vm.expired()
        assertEquals(NshHealthState.Healthy, vm.nshHealthState)
        assertFalse(vm.nshWebFallbackActive)
        assertEquals(Screen.Login, vm.screen)

        // logout resets recovery state
        vm.useNshWebFallbackForSession()
        vm.reportNshRuntimeError()
        vm.logout()
        assertEquals(NshHealthState.Healthy, vm.nshHealthState)
        assertFalse(vm.nshWebFallbackActive)
        assertEquals(Screen.Login, vm.screen)
    }

    @Test
    fun shouldUseWebFallbackForBots_coversNshEnabledHealthAndSessionFlag() {
        assertTrue(shouldUseWebFallbackForBots(nshEnabled = false))
        assertFalse(
            shouldUseWebFallbackForBots(
                nshEnabled = true,
                healthState = NshHealthState.Healthy,
                webFallbackActive = false,
            ),
        )
        assertTrue(
            shouldUseWebFallbackForBots(
                nshEnabled = true,
                healthState = NshHealthState.StartupFailed,
                webFallbackActive = false,
            ),
        )
        assertFalse(
            shouldUseWebFallbackForBots(
                nshEnabled = true,
                healthState = NshHealthState.RuntimeFailed,
                webFallbackActive = false,
            ),
        )
        assertTrue(
            shouldUseWebFallbackForBots(
                nshEnabled = true,
                healthState = NshHealthState.RuntimeFailed,
                webFallbackActive = true,
            ),
        )
        assertTrue(
            shouldUseWebFallbackForBots(
                nshEnabled = true,
                healthState = NshHealthState.Healthy,
                webFallbackActive = true,
            ),
        )
    }

    @Test
    fun shouldKeepNshLayerAlive_unmountsOnStartupFailureOrWebFallback() {
        val botsStack = listOf<Screen>(Screen.Bots)
        val loginStack = listOf<Screen>(Screen.Login)
        val settingsOverBotsStack = listOf<Screen>(Screen.Bots, Screen.Settings)

        assertTrue(shouldKeepNshLayerAlive(true, botsStack, NshHealthState.Healthy, false))
        assertTrue(shouldKeepNshLayerAlive(true, settingsOverBotsStack, NshHealthState.Healthy, false))
        assertTrue(shouldKeepNshLayerAlive(true, botsStack, NshHealthState.RuntimeFailed, false))

        assertFalse(shouldKeepNshLayerAlive(false, botsStack, NshHealthState.Healthy, false))
        assertFalse(shouldKeepNshLayerAlive(true, loginStack, NshHealthState.Healthy, false))
        assertFalse(shouldKeepNshLayerAlive(true, botsStack, NshHealthState.StartupFailed, false))
        assertFalse(shouldKeepNshLayerAlive(true, botsStack, NshHealthState.RuntimeFailed, true))
        assertFalse(shouldKeepNshLayerAlive(true, settingsOverBotsStack, NshHealthState.StartupFailed, false))
    }

    @Test
    fun classifyMainFrameHttpError_handlesMainFrame4xxAnd5xxOnly() {
        assertEquals(MainFrameHttpErrorAction.RenewSession, classifyMainFrameHttpError(true, 401))
        assertEquals(MainFrameHttpErrorAction.ShowForbidden, classifyMainFrameHttpError(true, 403))
        assertEquals(MainFrameHttpErrorAction.ShowNotFound, classifyMainFrameHttpError(true, 404))
        assertEquals(MainFrameHttpErrorAction.ShowClientError, classifyMainFrameHttpError(true, 400))
        assertEquals(MainFrameHttpErrorAction.ShowClientError, classifyMainFrameHttpError(true, 429))
        assertEquals(MainFrameHttpErrorAction.ShowServerError, classifyMainFrameHttpError(true, 500))
        assertEquals(MainFrameHttpErrorAction.ShowServerError, classifyMainFrameHttpError(true, 503))
        assertEquals(MainFrameHttpErrorAction.Ignore, classifyMainFrameHttpError(true, 200))
        assertEquals(MainFrameHttpErrorAction.Ignore, classifyMainFrameHttpError(true, 302))

        // Subresource responses must never be intercepted
        assertEquals(MainFrameHttpErrorAction.Ignore, classifyMainFrameHttpError(false, 401))
        assertEquals(MainFrameHttpErrorAction.Ignore, classifyMainFrameHttpError(false, 403))
        assertEquals(MainFrameHttpErrorAction.Ignore, classifyMainFrameHttpError(false, 404))
        assertEquals(MainFrameHttpErrorAction.Ignore, classifyMainFrameHttpError(false, 422))
        assertEquals(MainFrameHttpErrorAction.Ignore, classifyMainFrameHttpError(false, 500))
    }

    @Test
    fun shouldShowWebView_hidesDuringLoadErrorOrSessionRenewal() {
        assertTrue(shouldShowWebView(hasLoadError = false, renewing = false))
        assertFalse(shouldShowWebView(hasLoadError = true, renewing = false))
        assertFalse(shouldShowWebView(hasLoadError = false, renewing = true))
        assertFalse(shouldShowWebView(hasLoadError = true, renewing = true))
    }
}
