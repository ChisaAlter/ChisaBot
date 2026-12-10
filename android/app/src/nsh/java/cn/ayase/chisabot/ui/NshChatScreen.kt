package cn.ayase.chisabot.ui

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.viewModelScope
import cn.ayase.chisabot.AppViewModel
import cn.ayase.chisabot.NshChatTarget
import cn.ayase.chisabot.NshHealthState
import cn.ayase.chisabot.OpenUrlDecision
import cn.ayase.chisabot.R
import cn.ayase.chisabot.buildNshChatParams
import cn.ayase.chisabot.buildNshGrantedCapabilitiesJson
import cn.ayase.chisabot.classifyNshOpenUrl
import cn.ayase.chisabot.isCookieOriginAllowed
import cn.ayase.chisabot.normalizeWebFallbackPath
import com.longbridge.nsh.NshView
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

/**
 * NSH 原生聊天宿主层。Kotlin 壳始终作为唯一信任边界：
 * - 加载 bundle 前先通过 `setGrantedCapabilities` 将网络权限收紧到当前登录服务器单一主机（fail-closed）；
 * - 校验全部认证/Cookie/导航/外链通道的同源与路径白名单；
 * - 上层覆写 `Screen.Web` / `Screen.Settings` 时通过 `active = false` 隐藏并阻断交互同时保活 QuickJS VM。
 */
@Composable
fun NshChatScreen(vm: AppViewModel, active: Boolean = true) {
    val activeOriginSnapshot = vm.origin()
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val released = remember(activeOriginSnapshot) { AtomicBoolean(false) }
    var bundleLoaded by remember(activeOriginSnapshot) { mutableStateOf(false) }
    val showNativeView = active && vm.nshHealthState == NshHealthState.Healthy
    var wasActive by remember(activeOriginSnapshot) { mutableStateOf(showNativeView) }

    fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    Box(Modifier.fillMaxSize()) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { context ->
                NshView(context).apply {
                    setErrorListener { message ->
                        Log.e("nsh", message)
                        if (!released.get()) {
                            runOnMain {
                                if (!released.get()) {
                                    vm.reportNshRuntimeError()
                                }
                            }
                        }
                    }
                    val grantedJson = buildNshGrantedCapabilitiesJson(vm.origin())
                    if (grantedJson == null || !setGrantedCapabilities(grantedJson)) {
                        Log.e("nsh", "refused to load NSH bundle: invalid origin or capability grant failed")
                        bundleLoaded = false
                        visibility = View.INVISIBLE
                        mainHandler.post {
                            if (!released.get()) {
                                vm.reportNshStartupFailure()
                            }
                        }
                        return@apply
                    }

                setOpenUrlHandler { rawUrl ->
                    when (val decision = classifyNshOpenUrl(rawUrl, vm.origin())) {
                        is OpenUrlDecision.OpenInWebView -> {
                            runOnMain { vm.openNshWebFallback(decision.path, "ChisaBot") }
                            true
                        }
                        is OpenUrlDecision.OpenExternalBrowser -> {
                            runCatching {
                                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(decision.uri)).apply {
                                    if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                }
                                context.startActivity(intent)
                            }.onFailure { err ->
                                Log.w("nsh", "failed to open external url", err)
                            }
                            true
                        }
                        OpenUrlDecision.Reject -> {
                            Log.w("nsh", "blocked disallowed url from NSH view")
                            true
                        }
                    }
                }

                val params = mutableMapOf<String, Any>("surface" to "android-chat-pilot")
                vm.consumeNshReturnChat()?.let { target ->
                    params["chat"] = buildNshChatParams(target)
                }
                setParams(params)

                handle("chisabot.auth.session") { _, reply ->
                    val origin = vm.origin()
                    if (origin == null) {
                        if (!reply.isPost) reply.reject("no server selected")
                        return@handle
                    }
                    val cookie = runCatching { CookieManager.getInstance().getCookie("$origin/") }.getOrNull()
                    if (!cookie.isNullOrBlank()) {
                        if (!reply.isPost) reply.resolve(mapOf("origin" to origin, "cookie" to cookie))
                        return@handle
                    }
                    vm.viewModelScope.launch {
                        val renewed = runCatching { vm.renewWebSession() }.getOrDefault(false)
                        val latestOrigin = vm.origin()
                        if (latestOrigin == null || !isCookieOriginAllowed(origin, latestOrigin)) {
                            if (!reply.isPost) reply.reject("origin mismatch")
                            return@launch
                        }
                        val fresh = runCatching { CookieManager.getInstance().getCookie("$latestOrigin/") }.getOrNull()
                        if (!reply.isPost) {
                            if (renewed && !fresh.isNullOrBlank()) {
                                reply.resolve(mapOf("origin" to latestOrigin, "cookie" to fresh))
                            } else {
                                // 无登录网关的自建服务器本身没有会话 Cookie。
                                reply.resolve(mapOf("origin" to latestOrigin, "cookie" to ""))
                            }
                        }
                    }
                }

                handle("chisabot.auth.refresh") { data, reply ->
                    val origin = vm.origin()
                    if (origin == null) {
                        if (!reply.isPost) reply.resolve(mapOf("ok" to false))
                        return@handle
                    }
                    val record = data as? Map<*, *>
                    val rawRequestedOrigin = record?.get("origin")
                    if (rawRequestedOrigin != null) {
                        val requestedOrigin = rawRequestedOrigin as? String
                        if (!isCookieOriginAllowed(requestedOrigin, origin)) {
                            if (!reply.isPost) reply.reject("origin mismatch")
                            return@handle
                        }
                    }
                    vm.viewModelScope.launch {
                        val renewed = runCatching { vm.renewWebSession() }.getOrDefault(false)
                        val latestOrigin = vm.origin()
                        if (!renewed || latestOrigin == null || !isCookieOriginAllowed(origin, latestOrigin)) {
                            if (!reply.isPost) reply.resolve(mapOf("ok" to false))
                            return@launch
                        }
                        val fresh = runCatching { CookieManager.getInstance().getCookie("$latestOrigin/") }.getOrNull().orEmpty()
                        if (!reply.isPost) {
                            if (fresh.isBlank()) {
                                reply.resolve(mapOf("ok" to false))
                            } else {
                                reply.resolve(
                                    mapOf(
                                        "ok" to true,
                                        "origin" to latestOrigin,
                                        "cookie" to fresh,
                                    ),
                                )
                            }
                        }
                    }
                }

                handle("chisabot.auth.expired") { data, reply ->
                    val origin = vm.origin()
                    val record = data as? Map<*, *>
                    val requestedOrigin = record?.get("origin") as? String
                    if (origin == null || !isCookieOriginAllowed(requestedOrigin, origin)) {
                        if (!reply.isPost) reply.reject("origin mismatch")
                        return@handle
                    }
                    runOnMain {
                        if (isCookieOriginAllowed(requestedOrigin, vm.origin())) {
                            vm.expired()
                        }
                    }
                    if (!reply.isPost) reply.resolve(mapOf("ok" to true))
                }

                handle("chisabot.auth.setCookies") { data, reply ->
                    val origin = vm.origin()
                    val record = data as? Map<*, *>
                    val requestedOrigin = record?.get("origin") as? String
                    if (origin == null || !isCookieOriginAllowed(requestedOrigin, origin)) {
                        if (!reply.isPost) reply.reject("origin mismatch")
                        return@handle
                    }
                    val cookies = record?.get("cookies") as? List<*>
                    if (cookies != null) {
                        val manager = CookieManager.getInstance()
                        for (line in cookies) {
                            if (line is String && line.isNotBlank()) {
                                manager.setCookie("$origin/", line)
                            }
                        }
                        manager.flush()
                    }
                    if (!reply.isPost) reply.resolve(emptyMap<String, String>())
                }

                handle("chisabot.nav.settings") { _, reply ->
                    runOnMain { vm.openNshSettings() }
                    if (!reply.isPost) reply.resolve(emptyMap<String, String>())
                }

                handle("chisabot.nav.webchat") { data, reply ->
                    val record = data as? Map<*, *>
                    val path = normalizeWebFallbackPath(record?.get("path") as? String)
                    if (path == null) {
                        if (!reply.isPost) reply.reject("invalid path")
                        return@handle
                    }
                    val title = (record?.get("title") as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: "ChisaBot"
                    val agentId = (record?.get("agentId") as? String)?.trim()?.takeIf { it.isNotEmpty() }
                    val agentName = (record?.get("agentName") as? String)?.trim()?.takeIf { it.isNotEmpty() }
                    val channelId = (record?.get("channelId") as? String)?.trim()?.takeIf { it.isNotEmpty() }
                    val threadId = (record?.get("threadId") as? String)?.trim()?.takeIf { it.isNotEmpty() }
                    val returnTarget = if (agentId != null && agentName != null) {
                        NshChatTarget(
                            agentId = agentId,
                            agentName = agentName,
                            channelId = channelId,
                            threadId = threadId,
                        )
                    } else {
                        null
                    }
                    runOnMain { vm.openNshWebFallback(path = path, title = title, returnChat = returnTarget) }
                    if (!reply.isPost) reply.resolve(emptyMap<String, String>())
                }

                bundleLoaded = loadAssetBundle("nsh")
                if (!bundleLoaded) {
                    Log.e("nsh", "missing assets/nsh/bundle.nshc")
                    visibility = View.INVISIBLE
                    mainHandler.post {
                        if (!released.get()) {
                            vm.reportNshStartupFailure()
                        }
                    }
                }
            }
        },
        update = { view ->
            if (showNativeView) {
                if (view.visibility != View.VISIBLE) {
                    view.visibility = View.VISIBLE
                }
                if (view.importantForAccessibility != View.IMPORTANT_FOR_ACCESSIBILITY_AUTO) {
                    view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                }
                if (view.descendantFocusability != ViewGroup.FOCUS_AFTER_DESCENDANTS) {
                    view.descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
                }
                if (!wasActive && bundleLoaded) {
                    val returnTarget = vm.consumeNshReturnChat()
                    val payload = mutableMapOf<String, Any>("active" to true)
                    if (returnTarget != null) {
                        payload["chat"] = buildNshChatParams(returnTarget)
                    }
                    runCatching { view.send("chisabot.nav.resume", payload) }
                }
            } else {
                if (view.hasFocus()) {
                    view.clearFocus()
                }
                if (view.visibility != View.INVISIBLE) {
                    view.visibility = View.INVISIBLE
                }
                if (view.importantForAccessibility != View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS) {
                    view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                }
                if (view.descendantFocusability != ViewGroup.FOCUS_BLOCK_DESCENDANTS) {
                    view.descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
                }
            }
            wasActive = showNativeView
        },
        onRelease = { view ->
            released.set(true)
            view.destroy()
        },
        )
        if (active && vm.nshHealthState == NshHealthState.RuntimeFailed) {
            ChatRecoveryOverlay(
                title = stringResource(R.string.recovery_nsh_runtime_title),
                message = stringResource(R.string.recovery_nsh_runtime_message),
                primaryActionLabel = stringResource(R.string.recovery_action_retry_native),
                onPrimaryAction = { vm.retryNshNativeChat() },
                secondaryActionLabel = stringResource(R.string.recovery_action_open_web),
                onSecondaryAction = { vm.useNshWebFallbackForSession() },
                onSwitchServer = { vm.switchServer() },
            )
        }
    }
}
