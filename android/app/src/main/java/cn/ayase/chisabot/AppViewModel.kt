package cn.ayase.chisabot

import android.app.Application
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.CookieManager
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

/**
 * 解析扫码配对的目标源站：存在备选地址时通过 `probeFallback` 按「主地址优先、其余 HTTPS 优先」探测可达源站，
 * 没有备选地址时直接使用主地址。
 */
internal fun resolvePairingOrigin(
    link: Pairing.Link,
    probeFallback: (List<String>) -> String = { GatewayAuth.probeWithFallback(it, null).first },
): String =
    if (link.alternates.isNotEmpty()) probeFallback(listOf(link.server) + link.alternates)
    else link.server

sealed class Screen {
    data object Login : Screen()
    data object Bots : Screen()
    data class Web(val path: String, val title: String) : Screen()
    data object Settings : Screen()
    data object PushSettings : Screen()
}

data class NshChatTarget(
    val agentId: String,
    val agentName: String,
    val channelId: String? = null,
    val threadId: String? = null,
)

enum class NshHealthState {
    Healthy,
    StartupFailed,
    RuntimeFailed,
}

/** 测试可替换的网关调用缝，生产默认直接委托给 [GatewayAuth]。 */
internal interface AppGateway {
    fun requireDirectAccess(origin: String) = GatewayAuth.requireDirectAccess(origin)
    fun normalize(input: String): String = GatewayAuth.normalize(input)
    fun probe(origin: String, cookie: String?): GatewayAuth.Session = GatewayAuth.probe(origin, cookie)
    fun login(origin: String, username: String, password: String, remember: Boolean): List<String> =
        GatewayAuth.login(origin, username, password, remember)
    fun pair(origin: String, code: String, name: String, model: String, osVersion: String): GatewayAuth.Paired =
        GatewayAuth.pair(origin, code, name, model, osVersion)
    fun deviceSession(origin: String, deviceToken: String, osVersion: String): List<String> =
        GatewayAuth.deviceSession(origin, deviceToken, osVersion)
    fun unenroll(origin: String, deviceToken: String) = GatewayAuth.unenroll(origin, deviceToken)
    fun logout(origin: String, cookie: String?) = GatewayAuth.logout(origin, cookie)
}

internal object DefaultAppGateway : AppGateway

/** 测试可替换的 Cookie 存储缝，生产默认委托给系统 [CookieManager]。 */
internal interface CookieStorage {
    fun setCookies(origin: String, lines: List<String>)
    fun getCookie(origin: String): String?
    fun removeAllCookies(onRemoved: () -> Unit)
    fun flush()
}

internal object DefaultCookieStorage : CookieStorage {
    override fun setCookies(origin: String, lines: List<String>) {
        val cm = CookieManager.getInstance()
        for (line in lines) cm.setCookie("$origin/", line)
        cm.flush()
    }

    override fun getCookie(origin: String): String? =
        runCatching { CookieManager.getInstance()?.getCookie("$origin/") }.getOrNull()

    override fun removeAllCookies(onRemoved: () -> Unit) {
        val cm = runCatching { CookieManager.getInstance() }.getOrNull()
        if (cm == null) {
            onRemoved()
            return
        }
        val started = runCatching {
            cm.removeAllCookies { onRemoved() }
            cm.flush()
        }.isSuccess
        if (!started) onRemoved()
    }

    override fun flush() {
        runCatching { CookieManager.getInstance()?.flush() }
    }
}

/**
 * 整个应用的状态。登录信息沿用 SharedPreferences「chisabot」和 CookieManager，
 * 由 NSH 原生聊天宿主与 WebScreen 兜底页共享同一份会话与主题状态。
 */
class AppViewModel internal constructor(
    app: Application,
    private val gateway: AppGateway = DefaultAppGateway,
    private val cookies: CookieStorage = DefaultCookieStorage,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
    private val resolvePairing: (Pairing.Link) -> String = { resolvePairingOrigin(it) },
    private val deviceNameProvider: () -> String = { Pairing.deviceName(app.contentResolver) },
    private val deviceModelProvider: () -> String = Pairing::model,
    private val osVersionProvider: () -> String = Pairing::osVersion,
    private val nshEnabled: Boolean = BuildConfig.NSH_ENABLED,
) : AndroidViewModel(app) {
    constructor(app: Application) : this(app = app, gateway = DefaultAppGateway)

    val prefs = app.getSharedPreferences("chisabot", Context.MODE_PRIVATE)
    private val ctx get() = getApplication<Application>()

    val stack = mutableStateListOf<Screen>()
    val screen: Screen get() = stack.lastOrNull() ?: Screen.Login
    var notice by mutableStateOf("")

    /** NSH 临时切去 WebView 兜底页时记录的返回会话目标；切换账号/登出/重进时必须清零。 */
    @Volatile
    var nshReturnChat: NshChatTarget? = null

    /** 登录会话代数：同源换号/重新扫码绑定/重试原生聊天时递增，确保保活层销毁旧 NshView 并重建干净实例。 */
    var nshSessionEpoch by mutableLongStateOf(0L)
        private set

    /** NSH 原生聊天层的运行时健康状态：启动失败将自动回退 WebScreen，运行期异常则展示恢复覆盖层。 */
    var nshHealthState by mutableStateOf(NshHealthState.Healthy)
        private set

    /** 当前会话内启用 WebView 聊天回退的标记；重进应用、切服、登出或会话过期时重置。 */
    var nshWebFallbackActive by mutableStateOf(false)
        private set

    fun reportNshStartupFailure() {
        nshHealthState = NshHealthState.StartupFailed
        nshWebFallbackActive = true
        clearNshState()
    }

    fun reportNshRuntimeError() {
        if (nshHealthState != NshHealthState.StartupFailed) {
            nshHealthState = NshHealthState.RuntimeFailed
        }
    }

    fun retryNshNativeChat() {
        nshHealthState = NshHealthState.Healthy
        nshWebFallbackActive = false
        nshSessionEpoch++
    }

    fun useNshWebFallbackForSession() {
        nshWebFallbackActive = true
        clearNshState()
    }

    private fun resetNshRecoveryState() {
        nshHealthState = NshHealthState.Healthy
        nshWebFallbackActive = false
    }

    fun consumeNshReturnChat(): NshChatTarget? {
        val next = nshReturnChat
        nshReturnChat = null
        return next
    }

    fun clearNshState() {
        nshReturnChat = null
    }

    fun openNshSettings() {
        push(Screen.Settings)
    }

    fun openPushSettings() {
        push(Screen.PushSettings)
    }

    fun openNshWebFallback(
        path: String,
        title: String = "ChisaBot",
        returnChat: NshChatTarget? = null,
    ): Boolean {
        val safePath = normalizeWebFallbackPath(path) ?: return false
        if (returnChat != null) {
            nshReturnChat = returnChat
        }
        push(Screen.Web(safePath, title.trim().ifEmpty { "ChisaBot" }))
        return true
    }

    val server: String get() = prefs.getString("server", null)?.takeIf { it.isNotBlank() } ?: BuildConfig.DEFAULT_SERVER
    fun origin(): String? = runCatching { gateway.normalize(server) }.getOrNull()

    // ---------- 登录 ----------

    private val authStateLock = Any()
    private val deviceToken: String?
        get() = origin()?.let(::deviceTokenFor)

    private fun deviceTokenFor(requestOrigin: String): String? = boundDeviceToken(
        requestOrigin, origin(), prefs.getString("deviceServer", null), prefs.getString("deviceToken", null),
    )

    private fun clearDeviceBinding() {
        prefs.edit().remove("deviceToken").remove("deviceServer").remove("deviceId").remove("deviceName").apply()
        lastRenewAt = 0L
    }

    private var lastRenewAt = 0L
    private val renewLock = Mutex()
    /** 会话没了：用扫码绑定的设备令牌静默换一个（60 秒内最多一次）。 */
    private suspend fun renewWithDevice(o: String): Boolean = withContext(ioDispatcher) {
        // 在飞的旧服务器请求不能取用后来登录的服务器令牌；并发 401 共用刚完成的续期结果。
        val token = synchronized(authStateLock) { deviceTokenFor(o) } ?: return@withContext false
        renewLock.withLock {
            if (synchronized(authStateLock) { deviceTokenFor(o) } != token) return@withLock false
            if (nowMs() - lastRenewAt < 60_000) return@withLock lastRenewSucceededAt >= lastRenewAt
            lastRenewAt = nowMs()
            try {
                val nextCookies = gateway.deviceSession(o, token, osVersionProvider())
                synchronized(authStateLock) {
                    if (deviceTokenFor(o) != token) return@synchronized false
                    setCookies(o, nextCookies)
                    lastRenewSucceededAt = nowMs()
                    true
                }
            } catch (e: GatewayAuth.LoginError) {
                val revoked = synchronized(authStateLock) {
                    if (e.kind == "revoked" && deviceTokenFor(o) == token) {
                        clearDeviceBinding()
                        true
                    } else false
                }
                if (revoked) withContext(mainDispatcher) { notice = e.message ?: "" }
                false
            } catch (_: Exception) { false }
        }
    }

    private var lastRenewSucceededAt = 0L

    /** 账号密码登录或切换单用户模式会更换身份，不能继续使用扫码时属于上一个账号的续期令牌；返回需解绑的旧 `(server, token)`。 */
    private fun replaceLogin(o: String, cookies: List<String>): Pair<String?, String?> =
        synchronized(authStateLock) {
            val prev = prefs.getString("deviceServer", null) to prefs.getString("deviceToken", null)
            clearDeviceBinding()
            clearNshState()
            lastRenewSucceededAt = 0L
            if (cookies.isNotEmpty()) setCookies(o, cookies)
            prefs.edit().putString("server", o).putBoolean("loggedIn", true).apply()
            prev
        }

    private suspend fun clearAllCookiesForDirectAccess(expectedOrigin: String) {
        val stillDirect = synchronized(authStateLock) {
            origin() == expectedOrigin && deviceToken == null
        }
        if (!stillDirect) return
        val done = CompletableDeferred<Unit>()
        cookies.removeAllCookies {
            cookies.flush()
            done.complete(Unit)
        }
        withTimeoutOrNull(2_000L) { done.await() }
    }

    private fun setCookies(o: String, lines: List<String>) {
        cookies.setCookies(o, lines)
    }

    fun start() {
        if (stack.isNotEmpty()) return
        // loggedIn 只有退出 / 会话失效才写成 false；老版本没这个键（升级过来）按已登录处理，Cookie 不行自然回落登录页。
        if (prefs.getString("server", null).isNullOrBlank() || !prefs.getBoolean("loggedIn", true)) { stack += Screen.Login; return }
        stack += resolveInitialStack(nshEnabled, webStartPath(), consumePendingWebRoute())
    }

    private fun webPathKey() = "webPath:${origin().orEmpty()}"
    private fun webStartPath(): String = normalizeWebFallbackPath(prefs.getString(webPathKey(), "/")) ?: "/"
    fun rememberWebPath(path: String) {
        val safe = normalizeWebFallbackPath(path) ?: return
        if (!safe.startsWith("/auth") && !safe.startsWith("/login")) {
            prefs.edit().putString(webPathKey(), safe).apply()
        }
    }
    suspend fun renewWebSession(): Boolean = origin()?.let { renewWithDevice(it) } ?: false

    fun recentServers(): List<String> = runCatching {
        org.json.JSONArray(prefs.getString("recent", "[]")).let { arr -> (0 until arr.length()).map { arr.getString(it) } }
    }.getOrDefault(emptyList())

    private fun saveRecent(o: String) {
        val list = listOf(o) + recentServers().filter { it != o }
        prefs.edit().putString("recent", org.json.JSONArray(list.take(6)).toString()).apply()
    }

    /** 扫码 / 系统相机链接：存在备选地址时先按 HTTPS 优先探测可达地址，再完成绑定码 → 设备令牌 → 网关会话。 */
    suspend fun pair(link: Pairing.Link) = withContext(ioDispatcher) {
        val os = osVersionProvider()
        val targetOrigin = resolvePairing(link)
        val paired = gateway.pair(targetOrigin, link.code, deviceNameProvider(), deviceModelProvider(), os)
        // 先换出会话再动本机状态：换不成（旧服务器没这个接口、网络断）时旧绑定和旧登录原样保留，可以重扫。
        val nextCookies = gateway.deviceSession(targetOrigin, paired.token, os)
        val (oldServer, oldToken) = synchronized(authStateLock) {
            val prev = prefs.getString("deviceServer", null) to prefs.getString("deviceToken", null)
            clearNshState()
            prefs.edit().putString("deviceToken", paired.token).putString("deviceServer", targetOrigin)
                .putString("deviceId", paired.deviceId).putString("deviceName", paired.deviceName).apply()
            lastRenewAt = 0L; lastRenewSucceededAt = 0L
            setCookies(targetOrigin, nextCookies)
            prefs.edit().putString("server", targetOrigin).putBoolean("remember", true).putBoolean("loggedIn", true).apply()
            prev
        }
        if (oldToken != null && oldServer != null) {
            viewModelScope.launch(ioDispatcher) { gateway.unenroll(oldServer, oldToken) }
        }
        saveRecent(targetOrigin)
    }

    suspend fun passwordLogin(serverInput: String, username: String, password: String, remember: Boolean) = withContext(ioDispatcher) {
        val o = gateway.normalize(serverInput)
        gateway.probe(o, null)
        val nextCookies = gateway.login(o, username.trim(), password, remember)
        val (oldServer, oldToken) = replaceLogin(o, nextCookies)
        prefs.edit().putString("username", username.trim()).putBoolean("remember", remember).apply()
        if (oldServer != null && oldToken != null) {
            viewModelScope.launch(ioDispatcher) { gateway.unenroll(oldServer, oldToken) }
        }
        saveRecent(o)
    }

    /** 没有登录网关的服务器（自己部署、本机预览）：校验免登录可用后清掉旧会话 Cookie 再进入。 */
    suspend fun openWithoutGateway(serverInput: String) = withContext(ioDispatcher) {
        val o = gateway.normalize(serverInput)
        gateway.requireDirectAccess(o)
        val (oldServer, oldToken) = replaceLogin(o, emptyList())
        clearAllCookiesForDirectAccess(o)
        if (oldServer != null && oldToken != null) {
            viewModelScope.launch(ioDispatcher) { gateway.unenroll(oldServer, oldToken) }
        }
        saveRecent(o)
    }

    fun enterApp() {
        clearNshState()
        resetNshRecoveryState()
        nshSessionEpoch++
        notice = ""
        val pending = consumePendingWebRoute()
        stack.clear()
        stack += resolveInitialStack(nshEnabled, webStartPath(), pending)
    }

    /** 在已登录态以深链或系统分享打开网页层：NSH 开启时保持 `Screen.Bots` 常驻栈底与 QuickJS 保活，不清空原生根页。 */
    private fun openWebOverlayForExternalEntry(path: String, title: String = "ChisaBot") {
        val safePath = normalizeWebFallbackPath(path) ?: "/"
        if (nshEnabled) {
            val nextStack = buildWebOverlayStack(
                nshEnabled = true,
                currentStack = stack.toList(),
                path = safePath,
                title = title,
            )
            stack.clear()
            stack += nextStack
        } else {
            clearNshState()
            nshSessionEpoch++
            stack.clear()
            stack += Screen.Web(safePath, title.trim().ifEmpty { "ChisaBot" })
        }
    }

    /** 推送深链或系统分享触发的待导航路径；登录后或 WebView 就绪时自动消费。 */
    var pendingWebRoute by mutableStateOf<String?>(null)
        private set

    /** 外部应用 `ACTION_SEND` 分享进来的待预填草稿（文本或图片）。 */
    var pendingShareDraft by mutableStateOf<ShareDraft?>(null)
        private set

    fun openWebDeepLink(path: String) {
        val safePath = normalizeWebFallbackPath(path) ?: return
        if (!nshEnabled) {
            clearNshState()
            rememberWebPath(safePath)
        }
        if (screen is Screen.Web) {
            if (nshEnabled && stack.none { it is Screen.Bots }) {
                stack.add(0, Screen.Bots)
            }
            pendingWebRoute = safePath
        } else if (prefs.getBoolean("loggedIn", true) && !prefs.getString("server", null).isNullOrBlank()) {
            pendingWebRoute = null
            openWebOverlayForExternalEntry(safePath, "ChisaBot")
        } else {
            pendingWebRoute = safePath
        }
    }

    fun consumePendingWebRoute(): String? {
        val next = pendingWebRoute
        pendingWebRoute = null
        return next
    }

    fun consumePendingShareDraft(): ShareDraft? {
        val next = pendingShareDraft
        pendingShareDraft = null
        return next
    }

    private val imageMimes = setOf("image/png", "image/jpeg", "image/gif", "image/webp")
    private val textMimes = setOf("text/plain", "text/markdown", "text/csv", "application/json")

    private fun guessMime(name: String, given: String?): String {
        val g = given?.lowercase()?.substringBefore(';')?.trim()
        if (!g.isNullOrBlank() && (g in imageMimes || g in textMimes)) return g
        val byExt = when (name.substringAfterLast('.', "").lowercase()) {
            "png" -> "image/png"; "jpg", "jpeg" -> "image/jpeg"; "gif" -> "image/gif"; "webp" -> "image/webp"
            "md", "markdown" -> "text/markdown"; "csv" -> "text/csv"; "json" -> "application/json"
            "txt", "log", "kt", "ts", "js", "py", "java", "xml", "yml", "yaml", "html", "css", "sh" -> "text/plain"
            else -> null
        }
        return byExt ?: when {
            g == null || g.isBlank() -> "application/octet-stream"
            g.startsWith("text/") -> "text/plain"
            g.endsWith("+json") || g.endsWith("/x-json") -> "application/json"
            else -> g
        }
    }

    private fun readBounded(input: java.io.InputStream, maxBytes: Int, tooLargeMessage: String): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            total += n
            if (total > maxBytes) throw IllegalStateException(tooLargeMessage)
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    /** 接收系统分享的文本或图片（限制图片 <= 4MB，在 IO 线程有界读取避免 OOM），带入 WebView 草稿。 */
    fun receiveSharedContent(text: String?, imageUri: Uri?) {
        val cleanText = text?.trim()?.take(16_000)?.takeIf { it.isNotEmpty() }
        if (cleanText == null && imageUri == null) return
        if (imageUri == null) {
            pendingShareDraft = ShareDraft(id = UUID.randomUUID().toString(), text = cleanText)
            if (screen !is Screen.Web && prefs.getBoolean("loggedIn", true) && !prefs.getString("server", null).isNullOrBlank()) {
                openWebOverlayForExternalEntry(if (nshEnabled) "/" else webStartPath(), "ChisaBot")
            }
            return
        }
        viewModelScope.launch {
            val loaded = withContext(Dispatchers.IO) {
                runCatching {
                    var name = "shared-image.png"
                    ctx.contentResolver.query(imageUri, null, null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            c.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let { idx ->
                                c.getString(idx)?.takeIf { it.isNotBlank() }?.let { name = it }
                            }
                        }
                    }
                    val mime = guessMime(name, ctx.contentResolver.getType(imageUri))
                    if (mime !in imageMimes) {
                        throw IllegalStateException("仅支持分享 PNG、JPEG、GIF 或 WebP 图片。")
                    }
                    val maxShareImageBytes = 4 * 1024 * 1024
                    val bytes = ctx.contentResolver.openInputStream(imageUri)?.use {
                        readBounded(it, maxShareImageBytes, "分享的图片超过 4 MB，请在对话中手动选择上传。")
                    } ?: throw IllegalStateException("无法读取分享的图片。")
                    val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
                    Triple(name, mime, b64)
                }
            }
            loaded.onSuccess { (name, mime, b64) ->
                pendingShareDraft = ShareDraft(
                    id = UUID.randomUUID().toString(),
                    text = cleanText,
                    imageName = name,
                    imageMime = mime,
                    imageBase64 = b64,
                )
                if (screen !is Screen.Web && prefs.getBoolean("loggedIn", true) && !prefs.getString("server", null).isNullOrBlank()) {
                    openWebOverlayForExternalEntry(if (nshEnabled) "/" else webStartPath(), "ChisaBot")
                }
            }.onFailure { err ->
                notice = err.message ?: "无法导入分享的图片。"
                if (cleanText != null) {
                    pendingShareDraft = ShareDraft(id = UUID.randomUUID().toString(), text = cleanText)
                }
            }
        }
    }

    fun logout() {
        val o = origin()
        val token = deviceToken
        synchronized(authStateLock) {
            prefs.edit().putBoolean("loggedIn", false).apply()
            clearDeviceBinding()
            lastRenewSucceededAt = 0L
        }
        clearNshState()
        resetNshRecoveryState()
        nshSessionEpoch++
        stack.clear(); stack += Screen.Login
        viewModelScope.launch(ioDispatcher) {
            // 先取出会话再清本机 Cookie，否则异步退出请求往往拿到 null，服务器会话没有被撤销。
            val cookie = o?.let { cookies.getCookie(it) }
            val shouldClearCookies = synchronized(authStateLock) { !prefs.getBoolean("loggedIn", false) }
            if (shouldClearCookies) {
                cookies.removeAllCookies {
                    viewModelScope.launch(ioDispatcher) { cookies.flush() }
                }
            }
            if (o != null) {
                if (token != null) gateway.unenroll(o, token)
                gateway.logout(o, cookie)
            }
        }
    }

    /** 会话失效（服务器把我们带回登录）：不解除绑定，只回登录页；有设备令牌时下次请求会先静默续期。 */
    fun expired() {
        synchronized(authStateLock) {
            if (deviceToken == null) prefs.edit().putBoolean("loggedIn", false).apply()
        }
        clearNshState()
        resetNshRecoveryState()
        nshSessionEpoch++
        notice = if (notice.isNotBlank()) notice else "登录已过期，请重新登录或扫码绑定。"
        stack.clear(); stack += Screen.Login
    }

    // ---------- 导航 ----------
    fun push(s: Screen) { stack += s }
    fun back(): Boolean {
        if (stack.size <= 1) return false
        stack.removeAt(stack.lastIndex)
        if (stack.lastOrNull() is Screen.Bots) {
            rememberWebPath("/")
        }
        return true
    }

    // ---------- 外观与切服 ----------

    /** 外观：system（跟随系统）| light | dark。存在 SharedPreferences「chisabot」的 theme 键（网页兜底页跟着同步）。 */
    var themeMode by mutableStateOf(prefs.getString("theme", "system") ?: "system")
        private set
    fun setTheme(mode: String) { themeMode = mode; prefs.edit().putString("theme", mode).apply() }

    /** 切换服务器：回登录页（不退出当前账号，登录页里可以换地址）。 */
    fun switchServer() { clearNshState(); resetNshRecoveryState(); nshSessionEpoch++; stack.clear(); stack += Screen.Login }
}
