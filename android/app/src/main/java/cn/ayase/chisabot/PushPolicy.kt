package cn.ayase.chisabot

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject
import java.net.URI
import java.net.URL
import java.util.Locale

/** 三档后台策略：实时保持连接 / 均衡周期同步 / 省电仅推送。 */
enum class BackgroundPolicy(
    val id: String,
    val label: String,
    val description: String,
    val keepAlive: Boolean,
    val periodicSyncMs: Long,
) {
    Realtime(
        id = "realtime",
        label = "实时",
        description = "后台保持连接（前台服务），推送即时到达；耗电较高。",
        keepAlive = true,
        periodicSyncMs = 0L,
    ),
    Balanced(
        id = "balanced",
        label = "均衡",
        description = "后台不保持长连接，每 15 分钟同步一次并接收推送。",
        keepAlive = false,
        periodicSyncMs = 15L * 60L * 1000L,
    ),
    Battery(
        id = "battery",
        label = "省电",
        description = "仅依赖 UnifiedPush 离线推送，不做后台同步。",
        keepAlive = false,
        periodicSyncMs = 0L,
    );

    companion object {
        fun fromId(raw: String?): BackgroundPolicy =
            entries.firstOrNull { it.id == raw?.trim()?.lowercase(Locale.US) } ?: Balanced
    }
}

data class PushSettings(
    val enabled: Boolean = false,
    val policy: BackgroundPolicy = BackgroundPolicy.Balanced,
    val distributor: String? = null,
    val token: String? = null,
    val endpoint: String? = null,
    val deviceId: String? = null,
    val error: String? = null,
)

object PushPrefs {
    const val NAME = "chisabot_push"
    const val KEY_ENABLED = "push_enabled"
    const val KEY_POLICY = "push_policy"
    const val KEY_DISTRIBUTOR = "push_up_distributor"
    const val KEY_TOKEN = "push_up_token"
    const val KEY_ENDPOINT = "push_up_endpoint"
    const val KEY_DEVICE_ID = "push_up_device_id"
    const val KEY_ERROR = "push_up_error"

    fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    fun read(prefs: SharedPreferences): PushSettings = PushSettings(
        enabled = prefs.getBoolean(KEY_ENABLED, false),
        policy = BackgroundPolicy.fromId(prefs.getString(KEY_POLICY, null)),
        distributor = prefs.getString(KEY_DISTRIBUTOR, null)?.takeIf { it.isNotBlank() },
        token = prefs.getString(KEY_TOKEN, null)?.takeIf { it.isNotBlank() },
        endpoint = prefs.getString(KEY_ENDPOINT, null)?.takeIf { it.isNotBlank() },
        deviceId = prefs.getString(KEY_DEVICE_ID, null)?.takeIf { it.isNotBlank() },
        error = prefs.getString(KEY_ERROR, null)?.takeIf { it.isNotBlank() },
    )
}

/** 进程内前台状态：推送到达时用于抑制当前正在查看的会话。 */
object PushRuntime {
    @Volatile
    var foreground: Boolean = false

    @Volatile
    var activeChannelId: String? = null
}

data class PushPayload(
    val notificationId: String,
    val kind: String,
    val title: String,
    val body: String,
    val channelId: String?,
    val agentId: String?,
    val deepLink: String,
    val collapseId: String,
)

object PushPolicy {
    const val MAX_PAYLOAD_BYTES = 8192
    const val MAX_ENDPOINT_LENGTH = 1024
    private val SAFE_ID = Regex("^[A-Za-z0-9._:-]{1,200}$")
    private val SAFE_COLLAPSE = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val SAFE_COLLAPSE_INPUT = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val KINDS = setOf("reply", "task-complete", "needs-input", "test")

    /** 解析服务端无内容推送载荷；任何字段不合法都返回 null（fail-closed）。 */
    fun parsePayload(raw: String): PushPayload? {
        if (raw.isBlank() || raw.toByteArray(Charsets.UTF_8).size > MAX_PAYLOAD_BYTES) return null
        val json = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        if (json.optInt("v", 0) != 1) return null
        val kind = json.optString("kind").trim().lowercase(Locale.US)
        if (kind !in KINDS) return null
        val deepLink = json.optString("deepLink").trim()
        if (!isSafeDeepLink(deepLink)) return null
        val notificationId = json.optString("notificationId").trim()
        if (notificationId.isEmpty() || notificationId.length > 200) return null
        val channelId = json.optString("channelId").trim().takeIf { it.isNotEmpty() && SAFE_ID.matches(it) }
        val agentId = json.optString("agentId").trim().takeIf { it.isNotEmpty() && SAFE_ID.matches(it) }
        val collapseRaw = json.optString("collapseId").trim()
        val collapseId = if (SAFE_COLLAPSE.matches(collapseRaw)) {
            collapseRaw
        } else {
            stableCollapseId("${channelId.orEmpty()}:${agentId.orEmpty()}:$kind")
        }
        val title = json.optString("title").trim().take(120).ifEmpty { "ChisaBot" }
        val body = json.optString("body").trim().take(240)
        return PushPayload(
            notificationId = notificationId,
            kind = kind,
            title = title,
            body = body,
            channelId = channelId,
            agentId = agentId,
            deepLink = deepLink,
            collapseId = collapseId,
        )
    }

    /** 只接受 chisabot://channel/<id> 或 chisabot://agent/<id>，拒绝任意 scheme/host/路径穿越。 */
    fun isSafeDeepLink(raw: String): Boolean {
        if (raw.isEmpty() || raw.length > 512) return false
        val uri = runCatching { URI(raw) }.getOrNull() ?: return false
        if (!uri.scheme.equals("chisabot", ignoreCase = true)) return false
        val host = uri.host?.lowercase(Locale.US) ?: return false
        if (host != "channel" && host != "agent") return false
        val path = uri.path?.trim('/') ?: ""
        if (path.isEmpty() || path.length > 200 || path.contains("..")) return false
        return SAFE_ID.matches(path)
    }

    /** UnifiedPush endpoint 必须是 HTTPS、无内嵌凭据、长度受限。 */
    fun isSafeEndpoint(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_ENDPOINT_LENGTH) return false
        val url = runCatching { URL(trimmed) }.getOrNull() ?: return false
        return url.protocol.equals("https", ignoreCase = true) &&
            url.userInfo == null &&
            !url.host.isNullOrBlank()
    }

    fun notificationChannelId(kind: String): String =
        if (kind == "needs-input") PushNotifications.CHANNEL_NEEDS_YOU else PushNotifications.CHANNEL_REPLIES

    /** 从网页路径 `/channel/<id>` 提取当前正在查看的会话 ID（排除 `/channel/new`）。 */
    fun activeChannelFromPath(path: String?): String? {
        val clean = path?.trim().orEmpty()
        if (!clean.startsWith("/channel/")) return null
        val rest = clean.removePrefix("/channel/").substringBefore("/").substringBefore("?")
        if (rest.isEmpty() || rest == "new" || !SAFE_ID.matches(rest)) return null
        return rest
    }

    /** 推送开关默认关闭；前台正在查看同一会话时抑制普通回复，needs-input 始终提醒。 */
    fun shouldNotify(
        settings: PushSettings,
        appForeground: Boolean,
        activeChannelId: String?,
        payload: PushPayload,
    ): Boolean {
        if (!settings.enabled) return false
        if (
            appForeground &&
            payload.kind != "needs-input" &&
            activeChannelId != null &&
            activeChannelId == payload.channelId
        ) {
            return false
        }
        return true
    }

    fun notificationId(payload: PushPayload): Int {
        val hash = stableCollapseId(payload.collapseId).hashCode() and 0x7fffffff
        return if (hash == 0) 1 else hash
    }

    /** 与服务端 shared/notifications.ts 的 stablePushCollapseId 保持一致的 FNV-1a 双通道哈希。 */
    fun stableCollapseId(raw: String, maxLength: Int = 32): String {
        val clean = raw.trim()
        val limit = maxLength.coerceIn(8, 64)
        if (SAFE_COLLAPSE_INPUT.matches(clean) && clean.length <= limit) return clean
        var h1 = 0x811c9dc5.toInt()
        var h2 = 0x9e3779b9.toInt()
        for (i in clean.indices) {
            val code = clean[i].code
            h1 = h1 xor code
            h1 *= 0x01000193
            h2 = h2 xor ((code + i) and 0xffff)
            h2 *= 0x85ebca6b.toInt()
        }
        val digest = String.format(
            Locale.US,
            "%08x%08x",
            h1.toUInt().toLong(),
            h2.toUInt().toLong(),
        )
        return ("c_$digest").take(limit)
    }

    fun buildRegisterPayload(endpoint: String, label: String): String = JSONObject()
        .put("provider", "unifiedpush")
        .put("endpoint", endpoint)
        .put("label", label.take(80))
        .put("platform", "android")
        .toString()

    fun parseDeviceId(body: String): String? = runCatching {
        JSONObject(body).optJSONObject("device")?.optString("id")?.trim()?.takeIf { it.isNotEmpty() }
    }.getOrNull()

    fun parseServerError(body: String, fallback: String): String = runCatching {
        JSONObject(body).optString("error").trim().takeIf { it.isNotEmpty() }
    }.getOrNull() ?: fallback
}
