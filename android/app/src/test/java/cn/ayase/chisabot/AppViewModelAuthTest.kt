package cn.ayase.chisabot

import android.app.Application
import android.content.SharedPreferences
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModelAuthTest {

    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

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

    private class FakeCookieStorage : CookieStorage {
        val written = CopyOnWriteArrayList<Pair<String, List<String>>>()
        var currentCookie: String? = "chisa_sid=initial"
        var clearedCount = 0

        override fun setCookies(origin: String, lines: List<String>) {
            written += origin to lines
            if (lines.isNotEmpty()) currentCookie = lines.last()
        }

        override fun getCookie(origin: String): String? = currentCookie

        override fun removeAllCookies(onRemoved: () -> Unit) {
            clearedCount += 1
            currentCookie = null
            onRemoved()
        }

        override fun flush() = Unit
    }

    private class FakeGateway : AppGateway {
        var pairResult = GatewayAuth.Paired("cbd_new_token", "dev-2", "Pixel")
        var deviceSessionCookies = listOf("chisa_sid=renewed; Path=/")
        var deviceSessionError: Throwable? = null
        var directAccessError: Throwable? = null
        var loginCookies = listOf("chisa_sid=pw; Path=/")
        val deviceSessionCalls = AtomicInteger(0)
        val unenrolled = CopyOnWriteArrayList<Pair<String, String>>()
        val loggedOut = CopyOnWriteArrayList<Pair<String, String?>>()
        val probed = CopyOnWriteArrayList<String>()

        override fun requireDirectAccess(origin: String) {
            probed += origin
            directAccessError?.let { throw it }
        }

        override fun probe(origin: String, cookie: String?): GatewayAuth.Session {
            probed += origin
            return GatewayAuth.Session(true, true)
        }

        override fun login(origin: String, username: String, password: String, remember: Boolean): List<String> =
            loginCookies

        override fun pair(origin: String, code: String, name: String, model: String, osVersion: String): GatewayAuth.Paired =
            pairResult

        override fun deviceSession(origin: String, deviceToken: String, osVersion: String): List<String> {
            deviceSessionCalls.incrementAndGet()
            deviceSessionError?.let { throw it }
            return deviceSessionCookies
        }

        override fun unenroll(origin: String, deviceToken: String) {
            unenrolled += origin to deviceToken
        }

        override fun logout(origin: String, cookie: String?) {
            loggedOut += origin to cookie
        }
    }

    private fun newVm(
        prefs: MemoryPrefs = MemoryPrefs(),
        gateway: FakeGateway = FakeGateway(),
        cookies: FakeCookieStorage = FakeCookieStorage(),
        clock: () -> Long = { 1_000_000L },
        nshEnabled: Boolean = true,
        resolvePairing: (Pairing.Link) -> String = { resolvePairingOrigin(it) },
    ): AppViewModel {
        val app = object : Application() {
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        }
        return AppViewModel(
            app = app,
            gateway = gateway,
            cookies = cookies,
            nowMs = clock,
            ioDispatcher = testDispatcher,
            mainDispatcher = testDispatcher,
            resolvePairing = resolvePairing,
            deviceNameProvider = { "Test Phone" },
            deviceModelProvider = { "Pixel" },
            osVersionProvider = { "Android 15" },
            nshEnabled = nshEnabled,
        )
    }

    @Test
    fun boundDeviceToken_and_resolvePairingOrigin_enforceOriginBinding() {
        assertEquals(
            "cbd_123",
            boundDeviceToken("https://a.com", "https://a.com", "https://a.com", "cbd_123"),
        )
        assertNull(boundDeviceToken("https://b.com", "https://a.com", "https://a.com", "cbd_123"))
        assertNull(boundDeviceToken("https://a.com", "https://a.com", "https://old.com", "cbd_123"))
        assertNull(boundDeviceToken("https://a.com", "https://a.com", "https://a.com", "invalid_123"))

        val single = Pairing.Link("https://main.example.com", "cbp_1")
        assertEquals("https://main.example.com", resolvePairingOrigin(single) { fail("should not probe"); "" })

        var probedList: List<String>? = null
        val multi = Pairing.Link("https://main.example.com", "cbp_1", listOf("http://192.168.1.5:3000"))
        val resolved = resolvePairingOrigin(multi) { candidates ->
            probedList = candidates
            "http://192.168.1.5:3000"
        }
        assertEquals(listOf("https://main.example.com", "http://192.168.1.5:3000"), probedList)
        assertEquals("http://192.168.1.5:3000", resolved)
    }

    @Test
    fun start_rememberWebPath_and_openWebDeepLink_routeCorrectly() {
        val prefs = MemoryPrefs()
        val vmLoggedOut = newVm(prefs = prefs, nshEnabled = true)
        vmLoggedOut.start()
        assertEquals(Screen.Login, vmLoggedOut.screen)

        // Deep link while logged out queues pendingWebRoute until enterApp, anchoring Screen.Bots beneath Screen.Web
        vmLoggedOut.openWebDeepLink("/channel/c-9")
        assertEquals("/channel/c-9", vmLoggedOut.pendingWebRoute)
        prefs.edit().putString("server", "https://bot.example.com").putBoolean("loggedIn", true).apply()
        vmLoggedOut.enterApp()
        assertEquals(
            listOf(Screen.Bots, Screen.Web("/channel/c-9", "ChisaBot")),
            vmLoggedOut.stack.toList(),
        )
        assertNull(vmLoggedOut.pendingWebRoute)
        assertTrue(vmLoggedOut.back())
        assertEquals(listOf(Screen.Bots), vmLoggedOut.stack.toList())

        // rememberWebPath ignores /auth and /login
        vmLoggedOut.rememberWebPath("/settings/devices")
        vmLoggedOut.rememberWebPath("/auth/login")
        vmLoggedOut.rememberWebPath("/login")
        assertEquals("/settings/devices", prefs.getString("webPath:https://bot.example.com", null))

        // Cold relaunch on NSH-enabled build still opens Screen.Bots even if webPath remembered a prior fallback
        val vmNshCold = newVm(prefs = prefs, nshEnabled = true)
        vmNshCold.start()
        assertEquals(listOf(Screen.Bots), vmNshCold.stack.toList())

        // Deep link while logged in overlays Screen.Web above Screen.Bots without resetting nshSessionEpoch
        val beforeEpoch = vmNshCold.nshSessionEpoch
        vmNshCold.openWebDeepLink("/channel/new?agent=a1")
        assertEquals(
            listOf(Screen.Bots, Screen.Web("/channel/new?agent=a1", "ChisaBot")),
            vmNshCold.stack.toList(),
        )
        assertEquals(beforeEpoch, vmNshCold.nshSessionEpoch)

        // Opening another deep link while already on Screen.Web sets pendingWebRoute
        vmNshCold.openWebDeepLink("/channel/c-2")
        assertEquals("/channel/c-2", vmNshCold.pendingWebRoute)
        assertTrue(vmNshCold.back())
        assertEquals(listOf(Screen.Bots), vmNshCold.stack.toList())

        // System share text overlays Screen.Web above Screen.Bots and Back returns to Screen.Bots
        vmNshCold.receiveSharedContent("分享给助手的一段文字", null)
        assertEquals("分享给助手的一段文字", vmNshCold.pendingShareDraft?.text)
        assertEquals(
            listOf(Screen.Bots, Screen.Web("/", "ChisaBot")),
            vmNshCold.stack.toList(),
        )
        assertEquals(beforeEpoch, vmNshCold.nshSessionEpoch)
        assertTrue(vmNshCold.back())
        assertEquals(listOf(Screen.Bots), vmNshCold.stack.toList())

        // Non-NSH builds continue restoring remembered webStartPath directly into Screen.Web
        val prefsWebOnly = MemoryPrefs().apply {
            edit()
                .putString("server", "https://bot.example.com")
                .putBoolean("loggedIn", true)
                .putString("webPath:https://bot.example.com", "/settings/devices")
                .apply()
        }
        val vmWebOnly = newVm(prefs = prefsWebOnly, nshEnabled = false)
        vmWebOnly.start()
        assertEquals(listOf(Screen.Web("/settings/devices", "ChisaBot")), vmWebOnly.stack.toList())
    }

    @Test
    fun pair_passwordLogin_and_openWithoutGateway_updateBindingsAndUnenrollOldToken() = runTest(testDispatcher) {
        val prefs = MemoryPrefs().apply {
            edit()
                .putString("server", "https://old.example.com")
                .putString("deviceServer", "https://old.example.com")
                .putString("deviceToken", "cbd_old")
                .putBoolean("loggedIn", true)
                .apply()
        }
        val gateway = FakeGateway()
        val cookies = FakeCookieStorage()
        val vm = newVm(prefs = prefs, gateway = gateway, cookies = cookies)

        // Failed deviceSession during pair must preserve existing binding
        gateway.deviceSessionError = GatewayAuth.LoginError("server", "down")
        try {
            vm.pair(Pairing.Link("https://new.example.com", "cbp_" + "a".repeat(32)))
            fail("Expected pair failure")
        } catch (_: GatewayAuth.LoginError) {
            // expected
        }
        assertEquals("cbd_old", prefs.getString("deviceToken", null))

        // Successful pair persists new binding, writes cookies, and unenrolls old binding
        gateway.deviceSessionError = null
        vm.pair(Pairing.Link("https://new.example.com", "cbp_" + "a".repeat(32)))
        advanceUntilIdle()
        assertEquals("https://new.example.com", prefs.getString("server", null))
        assertEquals("cbd_new_token", prefs.getString("deviceToken", null))
        assertEquals(listOf("https://old.example.com" to "cbd_old"), gateway.unenrolled)
        assertEquals(listOf("https://new.example.com"), vm.recentServers())

        // passwordLogin replaces binding and unenrolls previous device token asynchronously
        gateway.unenrolled.clear()
        vm.passwordLogin("https://pw.example.com", " alice ", "secret", true)
        advanceUntilIdle()
        assertEquals("https://pw.example.com", prefs.getString("server", null))
        assertEquals("alice", prefs.getString("username", null))
        assertNull(prefs.getString("deviceToken", null))
        assertEquals(listOf("https://new.example.com" to "cbd_new_token"), gateway.unenrolled)

        // Failed openWithoutGateway preserves prior server, device binding, and cookies
        prefs.edit()
            .putString("deviceServer", "https://pw.example.com")
            .putString("deviceToken", "cbd_keep")
            .apply()
        gateway.unenrolled.clear()
        val clearedBeforeFail = cookies.clearedCount
        gateway.directAccessError = GatewayAuth.LoginError("auth", "需要登录")
        try {
            vm.openWithoutGateway("http://127.0.0.1:3000")
            fail("Expected direct access rejection")
        } catch (e: GatewayAuth.LoginError) {
            assertEquals("auth", e.kind)
        }
        advanceUntilIdle()
        assertEquals("https://pw.example.com", prefs.getString("server", null))
        assertEquals("cbd_keep", prefs.getString("deviceToken", null))
        assertEquals(clearedBeforeFail, cookies.clearedCount)
        assertEquals("chisa_sid=pw; Path=/", cookies.currentCookie)
        assertTrue(gateway.unenrolled.isEmpty())

        // Successful openWithoutGateway clears stale cookies, drops old binding, and unenrolls asynchronously
        gateway.directAccessError = null
        vm.openWithoutGateway("http://127.0.0.1:3000")
        assertEquals("http://127.0.0.1:3000", prefs.getString("server", null))
        assertTrue(prefs.getBoolean("loggedIn", false))
        assertNull(prefs.getString("deviceToken", null))
        assertEquals(clearedBeforeFail + 1, cookies.clearedCount)
        assertNull(cookies.currentCookie)
        assertTrue(gateway.probed.contains("http://127.0.0.1:3000"))
        advanceUntilIdle()
        assertEquals(listOf("https://pw.example.com" to "cbd_keep"), gateway.unenrolled)
    }

    @Test
    fun renewWebSession_throttles60sDeduplicatesConcurrentCallsAndClearsOnRevoked() = runTest(testDispatcher) {
        var now = 1_000_000L
        val prefs = MemoryPrefs().apply {
            edit()
                .putString("server", "https://bot.example.com")
                .putString("deviceServer", "https://bot.example.com")
                .putString("deviceToken", "cbd_valid")
                .putBoolean("loggedIn", true)
                .apply()
        }
        val gateway = FakeGateway()
        val cookies = FakeCookieStorage()
        val vm = newVm(prefs = prefs, gateway = gateway, cookies = cookies, clock = { now })

        // Concurrent 401 renewals only hit gateway once and both succeed
        val r1 = async { vm.renewWebSession() }
        val r2 = async { vm.renewWebSession() }
        advanceUntilIdle()
        assertTrue(r1.await())
        assertTrue(r2.await())
        assertEquals(1, gateway.deviceSessionCalls.get())

        // Within 60s cooldown: throttled, no extra gateway call
        now += 30_000L
        assertTrue(vm.renewWebSession())
        assertEquals(1, gateway.deviceSessionCalls.get())

        // After 60s cooldown: revoked error clears device binding and publishes notice
        now += 31_000L
        gateway.deviceSessionError = GatewayAuth.LoginError("revoked", "设备已撤销")
        assertFalse(vm.renewWebSession())
        assertEquals(2, gateway.deviceSessionCalls.get())
        assertNull(prefs.getString("deviceToken", null))
        assertNull(prefs.getString("deviceServer", null))
        assertEquals("设备已撤销", vm.notice)
    }

    @Test
    fun logout_and_expired_handleBindingsCookiesAndNavigation() = runTest(testDispatcher) {
        val prefs = MemoryPrefs().apply {
            edit()
                .putString("server", "https://bot.example.com")
                .putString("deviceServer", "https://bot.example.com")
                .putString("deviceToken", "cbd_active")
                .putBoolean("loggedIn", true)
                .apply()
        }
        val gateway = FakeGateway()
        val cookies = FakeCookieStorage().apply { currentCookie = "chisa_sid=live" }
        val vm = newVm(prefs = prefs, gateway = gateway, cookies = cookies)
        vm.start()

        // expired with bound device keeps loggedIn=true and device binding intact
        vm.expired()
        assertEquals(Screen.Login, vm.screen)
        assertTrue(prefs.getBoolean("loggedIn", false))
        assertEquals("cbd_active", prefs.getString("deviceToken", null))
        assertTrue(vm.notice.contains("过期"))

        // logout clears binding, reads cookie before removing cookies, and notifies server
        vm.logout()
        advanceUntilIdle()
        assertEquals(Screen.Login, vm.screen)
        assertFalse(prefs.getBoolean("loggedIn", true))
        assertNull(prefs.getString("deviceToken", null))
        assertEquals(1, cookies.clearedCount)
        assertEquals(listOf("https://bot.example.com" to "cbd_active"), gateway.unenrolled)
        assertEquals(listOf("https://bot.example.com" to "chisa_sid=live"), gateway.loggedOut)

        // expired without device binding marks loggedIn=false
        prefs.edit().putBoolean("loggedIn", true).apply()
        vm.expired()
        assertFalse(prefs.getBoolean("loggedIn", true))
    }
}
