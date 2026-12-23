package cn.ayase.chisabot

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.MessageDigest
import java.util.Locale
import javax.net.ssl.SSLException

private val SAFE_UPDATE_VERSION_REGEX = Regex("^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$")
private val SAFE_ABI_REGEX = Regex("^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$")
private val HEX_SHA256_REGEX = Regex("^[0-9a-f]+$")
private const val MAX_UPDATE_FEED_BYTES = 1024 * 1024
internal const val MAX_UPDATE_APK_BYTES: Long = 256L * 1024L * 1024L
internal const val UPDATE_DEFER_WINDOW_MS = 24L * 60L * 60L * 1000L
internal const val PREF_UPDATE_DEFERRED_VERSION = "update_deferred_version"
internal const val PREF_UPDATE_DEFERRED_AT = "update_deferred_at"

internal class UpdateChecksumException : IllegalStateException("checksum mismatch")

internal fun shouldUseIndeterminateDownloadProgress(contentLength: Long): Boolean = contentLength <= 0L

internal fun isUpdateDeferred(
    prefs: SharedPreferences,
    version: String,
    nowMs: Long = System.currentTimeMillis(),
): Boolean {
    val deferredVersion = prefs.getString(PREF_UPDATE_DEFERRED_VERSION, null) ?: return false
    if (deferredVersion != version) return false
    val deferredAt = prefs.getLong(PREF_UPDATE_DEFERRED_AT, 0L)
    if (deferredAt <= 0L) return false
    val elapsed = nowMs - deferredAt
    return elapsed in 0L until UPDATE_DEFER_WINDOW_MS
}

internal fun recordDeferredUpdate(
    prefs: SharedPreferences,
    version: String,
    nowMs: Long = System.currentTimeMillis(),
) {
    prefs.edit()
        .putString(PREF_UPDATE_DEFERRED_VERSION, version)
        .putLong(PREF_UPDATE_DEFERRED_AT, nowMs)
        .apply()
}

internal fun clearDeferredUpdate(prefs: SharedPreferences) {
    prefs.edit()
        .remove(PREF_UPDATE_DEFERRED_VERSION)
        .remove(PREF_UPDATE_DEFERRED_AT)
        .apply()
}

/** 将下载与校验异常映射为不含原始类名/堆栈的清晰中文提示。 */
internal fun formatUpdateFailureMessage(error: Throwable): String {
    var cause: Throwable? = error
    while (cause != null) {
        when (cause) {
            is UpdateChecksumException ->
                return "安装包完整性校验失败（文件可能损坏或下载不完整），请重试。"
            is SocketTimeoutException ->
                return "下载超时，当前网络较慢或连接不稳定，请稍后重试。"
            is UnknownHostException, is ConnectException ->
                return "无法连接到更新服务器，请检查网络后重试。"
            is SSLException ->
                return "安全连接校验失败，请检查网络环境或系统时间后重试。"
            is SecurityException ->
                return "更新包安全校验未通过，已停止安装。"
            is IOException ->
                return "网络传输中断，未能完成下载，请检查网络后重试。"
        }
        val next = cause.cause
        if (next === cause) break
        cause = next
    }
    return "更新下载未能完成，请检查网络后重试。"
}

/** 校验更新源或 APK 下载地址必须为合法 https:// URL，禁止明文 HTTP 与内嵌凭据。 */
internal fun requireHttpsUpdateUrl(raw: String, label: String = "更新地址"): URL {
    val trimmed = raw.trim()
    val parsed = runCatching { URL(trimmed) }.getOrNull()
        ?: throw IllegalArgumentException("$label 格式无效")
    if (!parsed.protocol.equals("https", ignoreCase = true) || parsed.host.isNullOrBlank()) {
        throw IllegalArgumentException("$label 仅允许 https:// 地址")
    }
    if (parsed.userInfo != null) {
        throw IllegalArgumentException("$label 不允许包含账号密码")
    }
    return parsed
}

/** 校验连接完成（含自动跟随重定向）后的最终响应状态码与最终 URL，阻断降级重定向或非 HTTPS 目标。 */
internal fun validateConnectedUpdateResponse(statusCode: Int, finalUrl: String, label: String): URL {
    val validated = try {
        requireHttpsUpdateUrl(finalUrl, label)
    } catch (e: IllegalArgumentException) {
        throw SecurityException(e.message ?: "$label 不安全", e)
    }
    if (statusCode in 300..399) {
        throw SecurityException("$label 重定向不受信任（HTTP $statusCode）")
    }
    if (statusCode !in 200..299) {
        throw IOException("$label 请求失败（HTTP $statusCode）")
    }
    return validated
}

/** 有界复制更新包并流式计算 SHA-256，防止恶意/异常超大流耗尽缓存存储。 */
internal fun copyApkBoundedWithSha256(
    input: InputStream,
    output: OutputStream,
    maxBytes: Long = MAX_UPDATE_APK_BYTES,
    checkActive: () -> Unit = {},
    onProgress: (Long) -> Unit = {},
): String {
    val md = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(64 * 1024)
    var done = 0L
    while (true) {
        checkActive()
        val n = input.read(buf)
        if (n < 0) break
        done += n
        if (done > maxBytes) {
            throw SecurityException("更新包体积超过安全上限")
        }
        output.write(buf, 0, n)
        md.update(buf, 0, n)
        onProgress(done)
    }
    return md.digest().joinToString("") { "%02x".format(it) }
}

/** 校验更新包签名与当前安装应用签名一致；双方任一缺失均 fail-closed 拒绝安装。 */
internal fun verifyUpdateSigner(installedSigner: ByteArray?, updateSigner: ByteArray?): String? {
    if (updateSigner == null || updateSigner.isEmpty()) {
        return "更新包没有签名或已损坏，无法安装"
    }
    if (installedSigner == null || installedSigner.isEmpty()) {
        return "无法校验当前应用签名，已停止安装"
    }
    if (!installedSigner.contentEquals(updateSigner)) {
        return "更新包签名和当前安装的不一致，无法覆盖安装——请先卸载，再安装同一个渠道出的包"
    }
    return null
}

/** 校验更新版本号满足安全白名单且不含路径穿越片段 `..`。 */
internal fun validateUpdateVersion(version: String): String {
    val v = version.trim()
    if (!SAFE_UPDATE_VERSION_REGEX.matches(v) || v.contains("..")) {
        throw IllegalArgumentException("非法的更新版本号")
    }
    return v
}

/** 解析更新 APK 落盘路径并校验 canonicalPath 严格位于 [updatesDir] 目录内，防止路径穿越。 */
internal fun resolveSafeUpdateApkFile(updatesDir: File, version: String): File {
    val safeVersion = validateUpdateVersion(version)
    val baseCanonical = updatesDir.canonicalFile
    val targetCanonical = File(baseCanonical, "ChisaBot-Android-$safeVersion.apk").canonicalFile
    val basePrefix = if (baseCanonical.path.endsWith(File.separator)) baseCanonical.path else baseCanonical.path + File.separator
    if (targetCanonical.parentFile != baseCanonical || !targetCanonical.path.startsWith(basePrefix)) {
        throw SecurityException("更新包目标路径越界")
    }
    return targetCanonical
}

private fun readUtf8Bounded(input: InputStream, maxBytes: Int, label: String): String {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(16 * 1024)
    var total = 0
    while (true) {
        val n = input.read(buf)
        if (n < 0) break
        total += n
        if (total > maxBytes) throw IllegalStateException("$label 响应体积超过限制")
        out.write(buf, 0, n)
    }
    return out.toByteArray().toString(Charsets.UTF_8)
}

internal sealed class ReleaseCompatibility {
    data object UpToDate : ReleaseCompatibility()
    data object Compatible : ReleaseCompatibility()
    data class UnsupportedSdk(val requiredMinSdk: Int, val deviceSdkInt: Int) : ReleaseCompatibility()
    data class UnsupportedAbi(val supportedAbis: List<String>, val availableAbis: Set<String>) : ReleaseCompatibility()
}

private fun requiredManifestString(obj: JsonObject, key: String): String {
    val primitive = obj[key] as? JsonPrimitive
    if (primitive == null || !primitive.isString || primitive.content.isBlank()) {
        throw IllegalArgumentException("更新清单缺少有效的 $key")
    }
    return primitive.content
}

private fun requiredManifestSha256(obj: JsonObject, key: String = "sha256"): String {
    val value = requiredManifestString(obj, key).trim().lowercase(Locale.ROOT)
    if (!HEX_SHA256_REGEX.matches(value)) {
        throw IllegalArgumentException("更新清单缺少有效的 $key")
    }
    return value
}

private fun parseManifestApkAsset(obj: JsonObject, feedUrl: URL): Updater.ApkAsset {
    val rawUrl = requiredManifestString(obj, "url").trim()
    val resolvedApkUrl = requireHttpsUpdateUrl(URL(feedUrl, rawUrl).toString(), "更新包地址").toString()
    val sha256 = requiredManifestSha256(obj, "sha256")
    return Updater.ApkAsset(url = resolvedApkUrl, sha256 = sha256)
}

private fun requiredManifestPositiveInt(obj: JsonObject, key: String): Int {
    val primitive = obj[key] as? JsonPrimitive
    val value = if (primitive != null && primitive !is JsonNull && !primitive.isString) {
        primitive.content.toIntOrNull()
    } else null
    if (value == null || value <= 0) {
        throw IllegalArgumentException("更新清单缺少有效的 $key")
    }
    return value
}

private fun optionalManifestMinSdk(obj: JsonObject): Int? {
    val raw = obj["minSdk"] ?: return null
    if (raw is JsonNull) return null
    val primitive = raw as? JsonPrimitive
        ?: throw IllegalArgumentException("更新清单 minSdk 格式无效")
    if (primitive.isString) {
        throw IllegalArgumentException("更新清单 minSdk 必须为整数")
    }
    val value = primitive.content.toIntOrNull()
    if (value == null || value <= 0) {
        throw IllegalArgumentException("更新清单 minSdk 必须为正整数")
    }
    return value
}

private fun optionalManifestAbis(obj: JsonObject, feedUrl: URL): Map<String, Updater.ApkAsset> {
    val raw = obj["abis"] ?: return emptyMap()
    if (raw is JsonNull) return emptyMap()
    val abisObj = raw as? JsonObject
        ?: throw IllegalArgumentException("更新清单 abis 必须为对象")
    if (abisObj.isEmpty()) {
        throw IllegalArgumentException("更新清单 abis 不能为空对象")
    }
    val parsed = LinkedHashMap<String, Updater.ApkAsset>(abisObj.size)
    for ((rawKey, entryEl) in abisObj) {
        val abi = rawKey.trim()
        if (!SAFE_ABI_REGEX.matches(abi)) {
            throw IllegalArgumentException("更新清单 abis 包含非法架构名")
        }
        if (parsed.containsKey(abi)) {
            throw IllegalArgumentException("更新清单 abis 存在重复架构名: $abi")
        }
        val entryObj = entryEl as? JsonObject
            ?: throw IllegalArgumentException("更新清单 abis[$abi] 必须为对象")
        parsed[abi] = parseManifestApkAsset(entryObj, feedUrl)
    }
    return parsed
}

internal fun deviceSupportedAbis(): List<String> =
    runCatching { Build.SUPPORTED_ABIS?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty() }
        .getOrDefault(emptyList())

/** 按设备 ABI 优先级匹配更新包资产；未声明 abis 的旧清单兼容回退顶层 url/sha256。 */
internal fun resolveReleaseApkForAbis(release: Updater.Release, supportedAbis: List<String>): Updater.ApkAsset? {
    if (release.abis.isEmpty()) {
        return Updater.ApkAsset(url = release.url, sha256 = release.sha256)
    }
    for (rawAbi in supportedAbis) {
        val abi = rawAbi.trim()
        if (abi.isEmpty()) continue
        val matched = release.abis[abi]
        if (matched != null) return matched
    }
    return null
}

/** 解析并校验更新源 JSON 清单（兼容不含 `minSdk`/`abis` 的历史清单，但对非法字段 fail-closed）。 */
internal fun parseReleaseManifest(text: String, feedUrl: URL): Updater.Release {
    val obj = runCatching { Json.parseToJsonElement(text) as? JsonObject }.getOrNull()
        ?: throw IllegalArgumentException("更新清单 JSON 无效")
    val version = validateUpdateVersion(requiredManifestString(obj, "version"))
    val code = requiredManifestPositiveInt(obj, "versionCode")
    val defaultAsset = parseManifestApkAsset(obj, feedUrl)
    val notesEl = obj["notes"]
    val notes = when {
        notesEl == null || notesEl is JsonNull -> ""
        notesEl is JsonPrimitive && notesEl.isString -> notesEl.content
        else -> ""
    }
    val minSdk = optionalManifestMinSdk(obj)
    val abis = optionalManifestAbis(obj, feedUrl)
    return Updater.Release(
        version = version,
        code = code,
        url = defaultAsset.url,
        sha256 = defaultAsset.sha256,
        notes = notes,
        minSdk = minSdk,
        abis = abis,
    )
}

/** 评估更新包相对本机版本号、Android API 等级与 CPU ABI 的兼容性。 */
internal fun evaluateReleaseCompatibility(
    release: Updater.Release,
    currentVersionCode: Int,
    deviceSdkInt: Int,
    supportedAbis: List<String> = deviceSupportedAbis(),
): ReleaseCompatibility {
    if (release.code <= currentVersionCode) return ReleaseCompatibility.UpToDate
    val requiredMinSdk = release.minSdk
    if (requiredMinSdk != null && deviceSdkInt < requiredMinSdk) {
        return ReleaseCompatibility.UnsupportedSdk(requiredMinSdk = requiredMinSdk, deviceSdkInt = deviceSdkInt)
    }
    if (resolveReleaseApkForAbis(release, supportedAbis) == null) {
        return ReleaseCompatibility.UnsupportedAbi(
            supportedAbis = supportedAbis,
            availableAbis = release.abis.keys,
        )
    }
    return ReleaseCompatibility.Compatible
}

internal fun unsupportedSdkMessage(version: String, requiredMinSdk: Int): String {
    val androidLabel = when (requiredMinSdk) {
        26 -> "Android 8.0（API 26）"
        27 -> "Android 8.1（API 27）"
        28 -> "Android 9（API 28）"
        29 -> "Android 10（API 29）"
        30 -> "Android 11（API 30）"
        else -> "Android API $requiredMinSdk"
    }
    return "新版本 $version 需要 $androidLabel 及以上系统，当前系统版本过低，无法安装。"
}

internal fun unsupportedAbiMessage(version: String, supportedAbis: List<String>): String {
    val abiLabel = supportedAbis.firstOrNull()?.takeIf { it.isNotBlank() } ?: "未知"
    return "新版本 $version 暂无适配当前设备架构（$abiLabel）的安装包，无法安装。"
}

/**
 * APK 在线更新。更新源是一个 JSON（BuildConfig.UPDATE_FEED：构建期 CHISABOT_ANDROID_UPDATE_FEED，
 * 否则 GitHub Releases 的 latest/download/chisabot-android.json；都没有就不检查）：
 * {"version":"0.1.0","versionCode":206,"minSdk":26,"url":"ChisaBot-Android-0.1.0-arm64-v8a.apk","sha256":"…","abis":{"arm64-v8a":{"url":"…","sha256":"…"}},"notes":"…"}
 * url 可以是相对地址（相对 latest.json）。versionCode 比本机大且满足 minSdk 与设备 ABI 才提示；
 * 若声明了 abis 则按 Build.SUPPORTED_ABIS 优先级选择对应包，否则回退顶层 url/sha256；下载后校验 sha256 再交给系统安装器
 * （同一把签名密钥才能覆盖安装）。
 */
class Updater(private val activity: Activity) {

    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val prefs: SharedPreferences by lazy {
        activity.getSharedPreferences("chisabot", Context.MODE_PRIVATE)
    }
    private var waitingForPermission: File? = null
    private var activeDialog: AlertDialog? = null
    private var downloadJob: Job? = null
    @Volatile private var activeDownloadConn: HttpURLConnection? = null
    @Volatile private var downloading = false
    @Volatile private var closed = false

    private fun alive(): Boolean = !closed && !activity.isFinishing && !activity.isDestroyed

    private fun dismissActiveDialog() {
        val dlg = activeDialog
        activeDialog = null
        if (dlg != null && dlg.isShowing) {
            runCatching { dlg.dismiss() }
        }
    }

    private fun showDialog(dialog: AlertDialog): AlertDialog {
        dismissActiveDialog()
        activeDialog = dialog
        dialog.setOnDismissListener {
            if (activeDialog === dialog) activeDialog = null
        }
        dialog.show()
        return dialog
    }

    private fun cancelActiveDownload() {
        downloading = false
        val job = downloadJob
        downloadJob = null
        val conn = activeDownloadConn
        activeDownloadConn = null
        if (conn != null) {
            runCatching { conn.disconnect() }
        }
        job?.cancel()
        dismissActiveDialog()
    }

    /** Activity 销毁时取消所有后台协程并释放 Dialog / Activity 引用，防止内存泄漏。 */
    fun close() {
        closed = true
        waitingForPermission = null
        cancelActiveDownload()
        ioScope.cancel()
    }

    fun cancel() = close()

    data class ApkAsset(
        val url: String,
        val sha256: String,
    )

    data class Release(
        val version: String,
        val code: Int,
        val url: String,
        val sha256: String,
        val notes: String,
        val minSdk: Int? = null,
        val abis: Map<String, ApkAsset> = emptyMap(),
    )

    fun check(silent: Boolean) {
        if (closed || downloading) return
        if (BuildConfig.PLAY_DISTRIBUTION) {
            if (!silent) toast("请通过 Google Play 更新 ChisaBot")
            return
        }
        if (BuildConfig.UPDATE_FEED.isBlank()) {
            if (!silent) toast("这个版本没有配置更新源")
            return
        }
        ioScope.launch {
            val release = try {
                fetch()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                null
            }
            withContext(Dispatchers.Main) {
                if (!alive()) return@withContext
                if (release == null) {
                    if (!silent) toast("检查更新失败")
                    return@withContext
                }
                when (val compat = evaluateReleaseCompatibility(release, BuildConfig.VERSION_CODE, Build.VERSION.SDK_INT)) {
                    ReleaseCompatibility.UpToDate -> if (!silent) toast("已是最新版本 ${BuildConfig.VERSION_NAME}")
                    is ReleaseCompatibility.UnsupportedSdk -> if (!silent) {
                        toast(unsupportedSdkMessage(release.version, compat.requiredMinSdk))
                    }
                    is ReleaseCompatibility.UnsupportedAbi -> if (!silent) {
                        toast(unsupportedAbiMessage(release.version, compat.supportedAbis))
                    }
                    ReleaseCompatibility.Compatible -> {
                        if (silent && isUpdateDeferred(prefs, release.version)) {
                            return@withContext
                        }
                        prompt(release)
                    }
                }
            }
        }
    }

    fun onResume() {
        if (!alive()) return
        val apk = waitingForPermission ?: return
        waitingForPermission = null
        if (canInstall()) {
            installWithIoVerify(apk)
        } else {
            showPermissionRecoveryDialog(apk)
        }
    }

    private fun fetch(): Release {
        val feed = requireHttpsUpdateUrl(BuildConfig.UPDATE_FEED, "更新源")
        val conn = (feed.openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000
            readTimeout = 10_000
            useCaches = false
            setRequestProperty("Cache-Control", "no-cache")
        }
        val text = try {
            val status = conn.responseCode
            validateConnectedUpdateResponse(status, conn.url.toString(), "更新源")
            conn.inputStream.use { readUtf8Bounded(it, MAX_UPDATE_FEED_BYTES, "更新源") }
        } finally {
            conn.disconnect()
        }
        return parseReleaseManifest(text, feed)
    }

    private fun prompt(r: Release) {
        if (!alive() || downloading) return
        val dialog = AlertDialog.Builder(activity)
            .setTitle("ChisaBot ${r.version} 可用")
            .setMessage(buildString {
                append("当前版本 ${BuildConfig.VERSION_NAME}")
                if (r.notes.isNotBlank()) append("\n\n").append(r.notes)
            })
            .setPositiveButton("下载并安装") { _, _ ->
                clearDeferredUpdate(prefs)
                download(r)
            }
            .setNegativeButton("稍后") { _, _ ->
                recordDeferredUpdate(prefs, r.version)
            }
            .create()
        showDialog(dialog)
    }

    private fun showFailureDialog(release: Release, message: String) {
        if (!alive()) return
        val dialog = AlertDialog.Builder(activity)
            .setTitle("更新失败")
            .setMessage(message)
            .setCancelable(true)
            .setPositiveButton("重试") { _, _ -> download(release) }
            .setNegativeButton("关闭", null)
            .create()
        showDialog(dialog)
    }

    private fun showPermissionRecoveryDialog(apk: File) {
        if (!alive()) return
        val dialog = AlertDialog.Builder(activity)
            .setTitle("未授予安装权限")
            .setMessage("尚未允许 ChisaBot 安装应用。请前往系统设置开启“允许来自此来源的应用”，返回后会自动继续安装。")
            .setCancelable(true)
            .setPositiveButton("去设置") { _, _ ->
                openUnknownSourcesSettings(apk)
            }
            .setNegativeButton("取消") { _, _ ->
                waitingForPermission = null
            }
            .create()
        showDialog(dialog)
    }

    private fun openUnknownSourcesSettings(apk: File) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        waitingForPermission = apk
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
        runCatching { activity.startActivity(intent) }.onFailure {
            waitingForPermission = null
            toast(activity.getString(R.string.update_permission_settings_unavailable))
        }
    }

    private fun download(r: Release) {
        if (!alive() || downloading) return
        if (r.minSdk != null && Build.VERSION.SDK_INT < r.minSdk) {
            toast(unsupportedSdkMessage(r.version, r.minSdk))
            return
        }
        val deviceAbis = deviceSupportedAbis()
        val selectedAsset = resolveReleaseApkForAbis(r, deviceAbis)
        if (selectedAsset == null) {
            toast(unsupportedAbiMessage(r.version, deviceAbis))
            return
        }
        downloading = true
        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            isIndeterminate = true
        }
        val label = TextView(activity).apply { setText(R.string.update_downloading) }
        val pad = (20 * activity.resources.displayMetrics.density).toInt()
        val box = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, 0)
            addView(label)
            addView(bar)
        }
        val dialog = AlertDialog.Builder(activity)
            .setTitle("下载 ChisaBot ${r.version}")
            .setView(box)
            .setCancelable(true)
            .setNegativeButton("取消下载") { _, _ -> cancelActiveDownload() }
            .create()
        dialog.setOnCancelListener { cancelActiveDownload() }
        showDialog(dialog)

        downloadJob = ioScope.launch {
            val dir = File(activity.cacheDir, "updates").apply { mkdirs() }
            dir.listFiles()?.forEach { it.delete() }
            var out: File? = null
            val finalResult: Result<String?> = try {
                val apkUrl = requireHttpsUpdateUrl(selectedAsset.url, "更新包地址")
                val target = resolveSafeUpdateApkFile(dir, r.version)
                out = target
                val conn = (apkUrl.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 15_000
                    readTimeout = 30_000
                }
                activeDownloadConn = conn
                val hex = try {
                    val status = conn.responseCode
                    validateConnectedUpdateResponse(status, conn.url.toString(), "更新包地址")
                    val total = conn.contentLengthLong
                    if (total > MAX_UPDATE_APK_BYTES) {
                        throw SecurityException("更新包体积超过安全上限")
                    }
                    val indeterminate = shouldUseIndeterminateDownloadProgress(total)
                    withContext(Dispatchers.Main) {
                        if (alive() && dialog.isShowing) {
                            bar.isIndeterminate = indeterminate
                            if (indeterminate) {
                                label.setText(R.string.update_downloading)
                            }
                        }
                    }
                    val coroutineContext = currentCoroutineContext()
                    conn.inputStream.use { input ->
                        target.outputStream().use { output ->
                            var last = -1
                            var lastUiAt = 0L
                            copyApkBoundedWithSha256(
                                input = input,
                                output = output,
                                maxBytes = MAX_UPDATE_APK_BYTES,
                                checkActive = { coroutineContext.ensureActive() },
                                onProgress = { done ->
                                    if (!indeterminate) {
                                        val pct = (done * 100 / total).toInt().coerceIn(0, 100)
                                        val nowMs = SystemClock.uptimeMillis()
                                        if (pct != last && (nowMs - lastUiAt >= 100L || pct >= 100)) {
                                            last = pct
                                            lastUiAt = nowMs
                                            activity.runOnUiThread {
                                                if (alive() && dialog.isShowing) {
                                                    bar.isIndeterminate = false
                                                    bar.progress = pct
                                                    label.text = activity.getString(R.string.update_download_progress, pct)
                                                }
                                            }
                                        }
                                    }
                                },
                            )
                        }
                    }
                } finally {
                    if (activeDownloadConn === conn) activeDownloadConn = null
                    conn.disconnect()
                }
                currentCoroutineContext().ensureActive()
                if (hex != selectedAsset.sha256) throw UpdateChecksumException()
                // 将 getPackageArchiveInfo APK 证书解析放在 Dispatchers.IO，避免阻塞 UI 线程 100–500ms。
                Result.success(signatureProblem(target))
            } catch (e: CancellationException) {
                out?.delete()
                downloading = false
                downloadJob = null
                throw e
            } catch (t: Throwable) {
                if (!downloading || closed) {
                    out?.delete()
                    return@launch
                }
                Result.failure(t)
            }
            withContext(Dispatchers.Main) {
                downloading = false
                downloadJob = null
                if (activeDialog === dialog) dismissActiveDialog() else if (alive() && dialog.isShowing) runCatching { dialog.dismiss() }
                if (!alive()) {
                    out?.delete()
                    return@withContext
                }
                finalResult.onSuccess { sigError ->
                    val target = out
                    if (sigError != null || target == null) {
                        target?.delete()
                        showFailureDialog(r, sigError ?: "更新包校验未通过，请稍后重试。")
                    } else {
                        launchInstaller(target)
                    }
                }.onFailure { err ->
                    out?.delete()
                    showFailureDialog(r, formatUpdateFailureMessage(err))
                }
            }
        }
    }

    private fun canInstall(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || activity.packageManager.canRequestPackageInstalls()

    /** 在 Dispatchers.IO 复验 APK 签名后再切主线程拉起系统安装器（如从未知来源权限页返回时）。 */
    private fun installWithIoVerify(apk: File) {
        ioScope.launch {
            val sigError = signatureProblem(apk)
            withContext(Dispatchers.Main) {
                if (!alive()) return@withContext
                if (sigError != null) {
                    apk.delete()
                    toast(sigError)
                } else {
                    launchInstaller(apk)
                }
            }
        }
    }

    private fun launchInstaller(apk: File) {
        if (!alive()) return
        if (!canInstall()) {
            waitingForPermission = apk
            val dialog = AlertDialog.Builder(activity)
                .setTitle("需要安装权限")
                .setMessage("请允许 ChisaBot 安装应用，返回后会自动继续安装更新。")
                .setPositiveButton("去设置") { _, _ ->
                    openUnknownSourcesSettings(apk)
                }
                .setNegativeButton("取消") { _, _ -> waitingForPermission = null }
                .create()
            showDialog(dialog)
            return
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.files", apk)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { activity.startActivity(intent) }.onFailure { toast("无法打开系统安装器，请稍后重试。") }
    }

    /**
     * sha256 只保证下载没坏；装不上的两种签名问题在这里先说清楚：
     * 更新包没签名（CI 没配 keystore）；签名和当前安装的不一致（换了签名渠道，覆盖安装必失败）。
     */
    private fun signatureProblem(apk: File): String? {
        val update = readPackageInfo(apk.absolutePath)?.let(::firstSigner)
        val mine = readPackageInfo(null)?.let(::firstSigner)
        return verifyUpdateSigner(mine, update)
    }

    /** path=null 读本机自己，否则读磁盘上的安装包。 */
    @Suppress("DEPRECATION")
    private fun readPackageInfo(path: String?): PackageInfo? {
        val pm = activity.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }
        return runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val f = PackageManager.PackageInfoFlags.of(flags.toLong())
                if (path == null) pm.getPackageInfo(activity.packageName, f) else pm.getPackageArchiveInfo(path, f)
            } else if (path == null) pm.getPackageInfo(activity.packageName, flags) else pm.getPackageArchiveInfo(path, flags)
        }.getOrNull()
    }

    /** 包的第一位签名者证书（API 28+ signingInfo，以下用老 signatures；都没 → 未签名）。 */
    private fun firstSigner(info: PackageInfo): ByteArray? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.let { si -> (if (si.hasMultipleSigners()) si.apkContentsSigners else si.signingCertificateHistory)?.firstOrNull()?.toByteArray() }
        } else {
            @Suppress("DEPRECATION") info.signatures?.firstOrNull()?.toByteArray()
        }

    private fun toast(msg: String) = Toast.makeText(activity, msg, Toast.LENGTH_LONG).show()
}
