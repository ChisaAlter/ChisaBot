package cn.ayase.chisabot

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.net.URI
import java.util.Locale

sealed class OpenUrlDecision {
    data class OpenInWebView(val path: String) : OpenUrlDecision()
    data class OpenExternalBrowser(val uri: String) : OpenUrlDecision()
    data object Reject : OpenUrlDecision()
}

private data class ParsedHttpUri(
    val scheme: String,
    val host: String,
    val effectivePort: Int,
    val uri: URI,
)

private fun containsControlChar(text: String): Boolean =
    text.any { it.code < 0x20 || it.code == 0x7F }

private fun parseHttpUri(raw: String?, allowPathAndQuery: Boolean): ParsedHttpUri? {
    if (raw == null || raw.isBlank() || containsControlChar(raw)) return null
    val trimmed = raw.trim()
    if (trimmed.any { it.isWhitespace() }) return null
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    if (scheme != "http" && scheme != "https") return null
    val rawAuthority = uri.rawAuthority?.takeIf { it.isNotEmpty() } ?: return null
    if (uri.rawUserInfo != null || uri.userInfo != null || rawAuthority.contains('@')) return null
    val rawHost = uri.host?.takeIf { it.isNotBlank() } ?: return null
    val host = rawHost.lowercase(Locale.ROOT)
    if (
        host == "*" ||
        host.contains('*') ||
        host.contains('\\') ||
        host.contains('/') ||
        host.contains('?') ||
        host.contains('#') ||
        host.contains('@')
    ) {
        return null
    }
    val explicitPort = uri.port
    if (explicitPort != -1 && explicitPort !in 1..65535) return null
    val expectedAuthority = if (explicitPort == -1) rawHost else "$rawHost:$explicitPort"
    if (!rawAuthority.equals(expectedAuthority, ignoreCase = true)) return null
    if (!allowPathAndQuery) {
        if (uri.rawQuery != null || uri.rawFragment != null) return null
        val path = uri.rawPath.orEmpty()
        if (path.isNotEmpty() && path != "/") return null
    }
    val effectivePort = if (explicitPort != -1) explicitPort else if (scheme == "https") 443 else 80
    return ParsedHttpUri(scheme = scheme, host = host, effectivePort = effectivePort, uri = uri)
}

/**
 * 构造传给 `NshView.setGrantedCapabilities(...)` 的宿主最小能力授予 JSON：
 * - 将网络出口收紧到当前登录服务器单一主机，绝不放开 `"*"`；
 * - 按当前源站协议动态授予 `openUrl.schemes`：`https` 源站仅放 `["https","mailto"]`，`http` 私网源站放 `["https","http","mailto"]`（进入 `setOpenUrlHandler` 后仍由 `classifyNshOpenUrl` 仅放行同源 `http`）；
 * - 非法或空 origin 返回 null（fail-closed）。
 */
fun buildNshGrantedCapabilitiesJson(origin: String?): String? {
    val parsed = parseHttpUri(origin, allowPathAndQuery = false) ?: return null
    val allowedOpenUrlSchemes = if (parsed.scheme == "http") {
        listOf("https", "http", "mailto")
    } else {
        listOf("https", "mailto")
    }
    return buildJsonObject {
        putJsonObject("network") {
            putJsonArray("hosts") {
                add(JsonPrimitive(parsed.host))
            }
        }
        putJsonArray("host") {
            add(JsonPrimitive("chisabot.auth.*"))
            add(JsonPrimitive("chisabot.nav.*"))
        }
        putJsonObject("openUrl") {
            putJsonArray("schemes") {
                for (scheme in allowedOpenUrlSchemes) {
                    add(JsonPrimitive(scheme))
                }
            }
        }
    }.toString()
}

/**
 * 严格同源校验（协议 + 小写主机 + 默认端口 80/443 归一化）：
 * 供 `chisabot.auth.setCookies` / `chisabot.auth.refresh` / `chisabot.auth.expired` 校验 TSX 传入的 origin。
 */
fun isCookieOriginAllowed(requestedOrigin: String?, activeOrigin: String?): Boolean {
    val requested = parseHttpUri(requestedOrigin, allowPathAndQuery = false) ?: return false
    val active = parseHttpUri(activeOrigin, allowPathAndQuery = false) ?: return false
    return requested.scheme == active.scheme &&
        requested.host == active.host &&
        requested.effectivePort == active.effectivePort
}

/**
 * 校验 NSH 请求回落 WebView 的站内相对路径：仅允许单斜杠开头的相对路径，拒绝 `//`、反斜杠与控制字符。
 */
fun normalizeWebFallbackPath(rawPath: String?): String? {
    if (rawPath == null || containsControlChar(rawPath)) return null
    val trimmed = rawPath.trim()
    if (trimmed.isEmpty()) return null
    if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null
    if (trimmed.contains('\\')) return null
    return trimmed
}

/**
 * NSH 链接点击决策：
 * - 同源 `http`/`https` 或站内相对路径 -> 在应用内 WebView 打开；
 * - 外站 `https://` 或 `mailto:` -> 交外部浏览器 / 邮件客户端；
 * - 其余协议（`javascript:`/`file:`/`content:`/`intent:`/`data:`、明文外站 `http://`、带凭据 URL 等）一律拒绝。
 */
fun classifyNshOpenUrl(rawUrl: String?, activeOrigin: String?): OpenUrlDecision {
    if (rawUrl == null || rawUrl.isBlank() || containsControlChar(rawUrl)) return OpenUrlDecision.Reject
    val trimmed = rawUrl.trim()
    if (trimmed.startsWith("/")) {
        parseHttpUri(activeOrigin, allowPathAndQuery = false) ?: return OpenUrlDecision.Reject
        val safePath = normalizeWebFallbackPath(trimmed) ?: return OpenUrlDecision.Reject
        return OpenUrlDecision.OpenInWebView(safePath)
    }
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return OpenUrlDecision.Reject
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return OpenUrlDecision.Reject
    if (scheme == "mailto") {
        val ssp = uri.schemeSpecificPart?.trim().orEmpty()
        return if (uri.isOpaque && ssp.isNotEmpty()) {
            OpenUrlDecision.OpenExternalBrowser(trimmed)
        } else {
            OpenUrlDecision.Reject
        }
    }
    if (scheme != "http" && scheme != "https") return OpenUrlDecision.Reject
    val target = parseHttpUri(trimmed, allowPathAndQuery = true) ?: return OpenUrlDecision.Reject
    val active = parseHttpUri(activeOrigin, allowPathAndQuery = false)
    if (
        active != null &&
        target.scheme == active.scheme &&
        target.host == active.host &&
        target.effectivePort == active.effectivePort
    ) {
        val pathPart = target.uri.rawPath.orEmpty().ifEmpty { "/" }
        val queryPart = target.uri.rawQuery?.let { "?$it" }.orEmpty()
        val fragmentPart = target.uri.rawFragment?.let { "#$it" }.orEmpty()
        val safePath = normalizeWebFallbackPath(pathPart + queryPart + fragmentPart)
            ?: return OpenUrlDecision.Reject
        return OpenUrlDecision.OpenInWebView(safePath)
    }
    return if (target.scheme == "https") {
        OpenUrlDecision.OpenExternalBrowser(trimmed)
    } else {
        OpenUrlDecision.Reject
    }
}

/**
 * 统一 `start()` 与 `enterApp()` 的初始页面路由规则：
 * - NSH 关闭时始终进入 `Screen.Web(safePath, "ChisaBot")`；
 * - NSH 开启时始终以 `Screen.Bots` 为冷启动根页，防止上次网页回退路径锁死后续启动。
 */
fun resolveInitialScreen(nshEnabled: Boolean, startPath: String): Screen {
    val safePath = normalizeWebFallbackPath(startPath) ?: "/"
    if (!nshEnabled) return Screen.Web(safePath, "ChisaBot")
    return Screen.Bots
}

/**
 * 构造应用启动 / 登录完成后的初始导航栈：
 * - NSH 开启时始终将 `Screen.Bots` 锚定在栈底；若携带未消费的深链路径（非 `"/"`），将 `Screen.Web` 叠在其上方，按返回键即可回到原生对话；
 * - NSH 关闭时直接恢复单页 `Screen.Web`。
 */
fun resolveInitialStack(
    nshEnabled: Boolean,
    startPath: String,
    pendingWebRoute: String? = null,
): List<Screen> {
    val safeStart = normalizeWebFallbackPath(startPath) ?: "/"
    val safePending = normalizeWebFallbackPath(pendingWebRoute)
    if (!nshEnabled) {
        return listOf(Screen.Web(safePending ?: safeStart, "ChisaBot"))
    }
    return if (safePending != null && safePending != "/") {
        listOf(Screen.Bots, Screen.Web(safePending, "ChisaBot"))
    } else {
        listOf(Screen.Bots)
    }
}

/**
 * 为外部深链 / 系统分享构造 `Screen.Web` 导航栈：
 * - NSH 开启时保留 `Screen.Bots` 常驻栈底，将 `Screen.Web` 作为可弹出覆盖层压在上方（若栈顶已是 `Screen.Web` 则替换顶部避免无限叠加）；
 * - NSH 关闭时保持原有单页 `Screen.Web` 行为。
 */
fun buildWebOverlayStack(
    nshEnabled: Boolean,
    currentStack: List<Screen>,
    path: String,
    title: String = "ChisaBot",
): List<Screen> {
    val safePath = normalizeWebFallbackPath(path) ?: "/"
    val cleanTitle = title.trim().ifEmpty { "ChisaBot" }
    val overlay = Screen.Web(safePath, cleanTitle)
    if (!nshEnabled) return listOf(overlay)
    val botsIndex = currentStack.indexOfLast { it is Screen.Bots }
    if (botsIndex >= 0) {
        val base = currentStack.subList(0, botsIndex + 1)
        return base + overlay
    }
    return listOf(Screen.Bots, overlay)
}

/** 判断 `Screen.Bots` 当前是否应直接回退渲染 `WebScreen`（NSH 未启用、启动失败或本会话启用了网页版回退）。 */
fun shouldUseWebFallbackForBots(
    nshEnabled: Boolean,
    healthState: NshHealthState = NshHealthState.Healthy,
    webFallbackActive: Boolean = false,
): Boolean = !nshEnabled || healthState == NshHealthState.StartupFailed || webFallbackActive

/** 仅当 NSH 已开启、未进入网页回退且导航栈中仍包含 `Screen.Bots` 时保活底层 `NshView`。 */
fun shouldKeepNshLayerAlive(
    nshEnabled: Boolean,
    stack: List<Screen>,
    healthState: NshHealthState = NshHealthState.Healthy,
    webFallbackActive: Boolean = false,
): Boolean = !shouldUseWebFallbackForBots(nshEnabled, healthState, webFallbackActive) && stack.any { it is Screen.Bots }

/** 构造传给 NSH `params.chat` / `chisabot.nav.resume` 的安全参数映射（过滤空字段）。 */
fun buildNshChatParams(target: NshChatTarget): Map<String, Any> = buildMap {
    put("agentId", target.agentId)
    put("agentName", target.agentName)
    target.channelId?.takeIf { it.isNotBlank() }?.let { put("channelId", it) }
    target.threadId?.takeIf { it.isNotBlank() }?.let { put("threadId", it) }
}
