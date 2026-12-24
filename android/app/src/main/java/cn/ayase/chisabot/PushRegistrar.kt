package cn.ayase.chisabot

import android.content.Context
import android.os.Build
import android.webkit.CookieManager
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** 把 UnifiedPush endpoint 登记到当前 ChisaBot 服务器（复用 WebView Cookie / 扫码设备令牌续期）。 */
object PushRegistrar {
    private data class Result(val ok: Boolean, val status: Int, val body: String, val error: String)

    fun registerEndpoint(context: Context, endpoint: String) {
        val prefs = PushPrefs.prefs(context)
        val origin = currentOrigin(context) ?: return
        val label = runCatching { Build.MODEL }.getOrDefault("Android").ifBlank { "Android" }
        val result = request(
            context,
            origin,
            "POST",
            "/api/push/devices",
            PushPolicy.buildRegisterPayload(endpoint, label),
        )
        if (result.ok) {
            val deviceId = PushPolicy.parseDeviceId(result.body)
            if (deviceId != null) {
                prefs.edit()
                    .putString(PushPrefs.KEY_DEVICE_ID, deviceId)
                    .remove(PushPrefs.KEY_ERROR)
                    .apply()
            } else {
                prefs.edit().putString(PushPrefs.KEY_ERROR, "服务器未返回推送设备 ID").apply()
            }
        } else {
            prefs.edit().putString(PushPrefs.KEY_ERROR, result.error.take(200)).apply()
        }
    }

    fun unregisterDevice(context: Context, deviceId: String) {
        val origin = currentOrigin(context) ?: return
        val encoded = runCatching { URLEncoder.encode(deviceId, "UTF-8") }.getOrDefault(deviceId)
        request(context, origin, "DELETE", "/api/push/devices/$encoded", null)
        PushPrefs.prefs(context).edit().remove(PushPrefs.KEY_DEVICE_ID).apply()
    }

    fun sendTest(context: Context, deviceId: String): String? {
        val origin = currentOrigin(context) ?: return "尚未配置服务器"
        val encoded = runCatching { URLEncoder.encode(deviceId, "UTF-8") }.getOrDefault(deviceId)
        val result = request(context, origin, "POST", "/api/push/devices/$encoded/test", "{}")
        return if (result.ok) null else result.error
    }

    /** 均衡策略的周期同步：刷新会话并在需要时用扫码设备令牌续期。 */
    fun syncSession(context: Context) {
        val origin = currentOrigin(context) ?: return
        request(context, origin, "GET", "/api/me", null)
    }

    private fun currentOrigin(context: Context): String? {
        val server = context.getSharedPreferences("chisabot", Context.MODE_PRIVATE)
            .getString("server", null)
            ?.takeIf { it.isNotBlank() }
            ?: BuildConfig.DEFAULT_SERVER.takeIf { it.isNotBlank() }
            ?: return null
        return runCatching { GatewayAuth.normalize(server) }.getOrNull()
    }

    private fun request(
        context: Context,
        origin: String,
        method: String,
        path: String,
        json: String?,
    ): Result {
        var cookie = runCatching { CookieManager.getInstance().getCookie("$origin/") }.getOrNull().orEmpty()
        var result = execute(origin, method, path, json, cookie)
        if (result.status == 401 || result.status == 403) {
            val renewed = renewSession(context, origin)
            if (!renewed.isNullOrBlank()) {
                cookie = renewed
                result = execute(origin, method, path, json, cookie)
            }
        }
        return result
    }

    private fun renewSession(context: Context, origin: String): String? {
        val prefs = context.getSharedPreferences("chisabot", Context.MODE_PRIVATE)
        val token = prefs.getString("deviceToken", null)?.takeIf { it.isNotBlank() } ?: return null
        val deviceServer = prefs.getString("deviceServer", null)
        if (!deviceServer.isNullOrBlank() && deviceServer != origin) return null
        return runCatching {
            val cookies = GatewayAuth.deviceSession(origin, token, Build.VERSION.RELEASE ?: "")
            val manager = CookieManager.getInstance()
            for (line in cookies) manager.setCookie("$origin/", line)
            manager.flush()
            manager.getCookie("$origin/")
        }.getOrNull()
    }

    private fun execute(
        origin: String,
        method: String,
        path: String,
        json: String?,
        cookie: String,
    ): Result {
        val conn = try {
            URL(origin + path).openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return Result(false, 0, "", "服务器地址无效")
        }
        try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 10_000
            conn.readTimeout = 10_000
            conn.useCaches = false
            conn.requestMethod = method
            conn.setRequestProperty("Accept", "application/json")
            conn.setRequestProperty("User-Agent", "ChisaBotAndroid/${BuildConfig.VERSION_NAME}")
            conn.setRequestProperty("Origin", origin)
            if (cookie.isNotBlank()) conn.setRequestProperty("Cookie", cookie)
            if (json != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
            }
            val status = conn.responseCode
            val stream = if (status >= 400) conn.errorStream else conn.inputStream
            val body = stream?.use { GatewayAuth.readResponseBodyBounded(it) }.orEmpty()
            val error = if (status in 200..299) "" else PushPolicy.parseServerError(body, "服务器返回 $status")
            return Result(status in 200..299, status, body, error)
        } catch (error: Exception) {
            return Result(false, 0, "", error.message?.take(120) ?: "网络请求失败")
        } finally {
            conn.disconnect()
        }
    }
}
