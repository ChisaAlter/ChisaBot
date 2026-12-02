package cn.ayase.chisabot

import android.media.AudioDeviceInfo
import android.os.Build
import cn.ayase.chisabot.ui.cleanupStaleCameraCache
import cn.ayase.chisabot.ui.shouldUsePublicDownloadsDir
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.net.URL
import java.nio.file.Files

class HardeningLogicTest {

    // ---- P1-11: Updater HTTPS 校验与版本号防路径穿越 ----

    @Test
    fun updaterAllowsOnlyHttpsWithoutUserInfo() {
        val ok = requireHttpsUpdateUrl("https://github.com/org/repo/releases/latest/download/chisabot-android.json")
        assertEquals("https", ok.protocol)
        assertEquals("github.com", ok.host)

        for (bad in listOf(
            "",
            "   ",
            "http://github.com/org/repo/releases/latest/download/chisabot-android.json",
            "http://192.168.1.5:8080/update.json",
            "file:///etc/passwd",
            "ftp://example.com/app.apk",
            "https://user:pass@example.com/app.apk",
            "not-a-url",
        )) {
            try {
                requireHttpsUpdateUrl(bad)
                fail("Expected rejection for URL: $bad")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
    }

    @Test
    fun updaterVersionWhitelistRejectsPathTraversal() {
        for (good in listOf("0.1.191", "1.0.0-rc.1", "v2.3.4_beta", "2026.11.27")) {
            assertEquals(good, validateUpdateVersion(good))
        }

        for (bad in listOf(
            "",
            "   ",
            "..",
            ".",
            "../evil",
            "0.1.0/../../evil",
            "0.1.0\\evil",
            "0.1..2",
            ".hidden",
            "-leading-dash",
            "0.1.0 evil",
            "a".repeat(65),
        )) {
            try {
                validateUpdateVersion(bad)
                fail("Expected rejection for version: $bad")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
    }

    @Test
    fun updaterResolveSafeApkStaysInsideUpdatesDir() {
        val dir = Files.createTempDirectory("chisa-updates-test").toFile()
        try {
            val file = resolveSafeUpdateApkFile(dir, "0.1.192")
            assertEquals(dir.canonicalFile, file.parentFile)
            assertEquals("ChisaBot-Android-0.1.192.apk", file.name)

            try {
                resolveSafeUpdateApkFile(dir, "../../pwn")
                fail("Expected path traversal rejection")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    // ---- P1-12: 拍照缓存过期清理 & 同源语音桥零阻塞校验 ----

    @Test
    fun cleanupStaleCameraCacheDeletesOnlyExpiredCameraFiles() {
        val dir = Files.createTempDirectory("chisa-camera-test").toFile()
        try {
            val now = 1_700_000_000_000L
            val staleCapture = File(dir, "capture-1.jpg").apply { writeText("old"); setLastModified(now - 60_000L) }
            val stalePhoto = File(dir, "photo-2.jpg").apply { writeText("old2"); setLastModified(now - 60_000L) }
            val activeCapture = File(dir, "capture-3.jpg").apply { writeText("active"); setLastModified(now - 60_000L) }
            val freshCapture = File(dir, "capture-4.jpg").apply { writeText("fresh"); setLastModified(now - 1_000L) }
            val unrelated = File(dir, "keep.txt").apply { writeText("other"); setLastModified(now - 60_000L) }

            val removed = cleanupStaleCameraCache(dir, nowMs = now, maxAgeMs = 30_000L, keepFile = activeCapture)
            assertEquals(2, removed)
            assertFalse(staleCapture.exists())
            assertFalse(stalePhoto.exists())
            assertTrue(activeCapture.exists())
            assertTrue(freshCapture.exists())
            assertTrue(unrelated.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun voiceOriginKeyNormalizationMatchesSameOriginOnly() {
        assertEquals("https://chat.example.com:443", normalizeVoiceOriginKey("https://Chat.Example.COM/channel/1"))
        assertEquals("https://chat.example.com:443", normalizeVoiceOriginKey("https://chat.example.com:443/"))
        assertEquals("http://192.168.1.10:80", normalizeVoiceOriginKey("http://192.168.1.10/settings"))
        assertNull(normalizeVoiceOriginKey("javascript:alert(1)"))
        assertNull(normalizeVoiceOriginKey("file:///android_asset/index.html"))
        assertNull(normalizeVoiceOriginKey(null))
    }

    // ---- P1-13: API <= 28 下载目录策略 ----

    @Test
    fun publicDownloadsDirStrategyHandlesApi28WithoutPermission() {
        assertTrue(shouldUsePublicDownloadsDir(sdkInt = Build.VERSION_CODES.Q, hasWriteExternalStoragePermission = false))
        assertTrue(shouldUsePublicDownloadsDir(sdkInt = Build.VERSION_CODES.TIRAMISU, hasWriteExternalStoragePermission = false))
        assertTrue(shouldUsePublicDownloadsDir(sdkInt = Build.VERSION_CODES.P, hasWriteExternalStoragePermission = true))
        assertFalse(shouldUsePublicDownloadsDir(sdkInt = Build.VERSION_CODES.P, hasWriteExternalStoragePermission = false))
        assertFalse(shouldUsePublicDownloadsDir(sdkInt = Build.VERSION_CODES.O, hasWriteExternalStoragePermission = false))
    }

    // ---- P2: GatewayAuth 响应体上限防 OOM ----

    @Test
    fun gatewayAuthBoundedReadEnforcesMaxBytes() {
        val small = "hello-chisa".toByteArray(Charsets.UTF_8)
        assertEquals("hello-chisa", GatewayAuth.readResponseBodyBounded(ByteArrayInputStream(small), maxBytes = 16))

        val exact = ByteArray(16) { 'a'.code.toByte() }
        assertEquals("a".repeat(16), GatewayAuth.readResponseBodyBounded(ByteArrayInputStream(exact), maxBytes = 16))

        val tooLarge = ByteArray(17) { 'b'.code.toByte() }
        try {
            GatewayAuth.readResponseBodyBounded(ByteArrayInputStream(tooLarge), maxBytes = 16)
            fail("Expected LoginError for oversized response")
        } catch (e: GatewayAuth.LoginError) {
            assertEquals("invalid", e.kind)
        }
    }

    // ---- P2: VoiceCallAudioManager API 31+ 通信设备选路 ----

    @Test
    fun preferredCommunicationDevicePrioritizesExternalHeadsets() {
        val withBtAndSpeaker = listOf(
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        )
        assertEquals(
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            selectPreferredCommunicationDeviceType(withBtAndSpeaker, speakerphoneOn = true),
        )

        val withUsbAndSpeaker = listOf(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            AudioDeviceInfo.TYPE_USB_HEADSET,
        )
        assertEquals(
            AudioDeviceInfo.TYPE_USB_HEADSET,
            selectPreferredCommunicationDeviceType(withUsbAndSpeaker, speakerphoneOn = true),
        )

        val builtInOnly = listOf(
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
        )
        assertEquals(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            selectPreferredCommunicationDeviceType(builtInOnly, speakerphoneOn = true),
        )
        assertEquals(
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
            selectPreferredCommunicationDeviceType(builtInOnly, speakerphoneOn = false),
        )

        assertNull(selectPreferredCommunicationDeviceType(emptyList(), speakerphoneOn = true))
    }

    // ---- PR 2B: Updater minSdk 兼容性守卫 ----

    @Test
    fun updaterParseManifestReadsOptionalMinSdkAndResolvesRelativeUrl() {
        val feed = URL("https://github.com/org/repo/releases/latest/download/chisabot-android.json")
        val withMinSdk = parseReleaseManifest(
            """{"version":"0.1.209","versionCode":389,"minSdk":26,"url":"ChisaBot-Android-0.1.209.apk","sha256":"ABCDEF","notes":"NSH update"}""",
            feed,
        )
        assertEquals("0.1.209", withMinSdk.version)
        assertEquals(389, withMinSdk.code)
        assertEquals(26, withMinSdk.minSdk)
        assertEquals("https://github.com/org/repo/releases/latest/download/ChisaBot-Android-0.1.209.apk", withMinSdk.url)
        assertEquals("abcdef", withMinSdk.sha256)
        assertEquals("NSH update", withMinSdk.notes)

        val legacyWithoutMinSdk = parseReleaseManifest(
            """{"version":"0.1.208","versionCode":388,"url":"https://github.com/org/repo/releases/download/v0.1.208/ChisaBot-Android-0.1.208.apk","sha256":"1234"}""",
            feed,
        )
        assertNull(legacyWithoutMinSdk.minSdk)
        assertEquals("", legacyWithoutMinSdk.notes)

        val explicitNullMinSdk = parseReleaseManifest(
            """{"version":"0.1.208","versionCode":388,"minSdk":null,"url":"ChisaBot-Android-0.1.208.apk","sha256":"1234"}""",
            feed,
        )
        assertNull(explicitNullMinSdk.minSdk)
    }

    @Test
    fun updaterParseManifestRejectsInvalidMinSdkAndUnsafeFields() {
        val feed = URL("https://github.com/org/repo/releases/latest/download/chisabot-android.json")
        for (badJson in listOf(
            """{"version":"0.1.209","versionCode":389,"minSdk":0,"url":"a.apk","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":389,"minSdk":-1,"url":"a.apk","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":389,"minSdk":"26","url":"a.apk","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":389,"minSdk":true,"url":"a.apk","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":389,"minSdk":26.5,"url":"a.apk","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":389,"minSdk":26,"url":"http://evil.example.com/a.apk","sha256":"aa"}""",
            """{"version":"../evil","versionCode":389,"minSdk":26,"url":"a.apk","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":0,"minSdk":26,"url":"a.apk","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":389,"minSdk":26,"url":"   ","sha256":"aa"}""",
            """{"version":"0.1.209","versionCode":389,"minSdk":26,"url":"a.apk","sha256":"   "}""",
            """not-json""",
        )) {
            try {
                parseReleaseManifest(badJson, feed)
                fail("Expected manifest rejection for: $badJson")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
    }

    @Test
    fun updaterCompatibilityEnforcesMinSdkGuard() {
        val releaseApi26 = Updater.Release(
            version = "0.1.209",
            code = 389,
            url = "https://github.com/org/repo/releases/download/v0.1.209/ChisaBot-Android-0.1.209.apk",
            sha256 = "abcd",
            notes = "",
            minSdk = 26,
        )
        assertEquals(
            ReleaseCompatibility.UpToDate,
            evaluateReleaseCompatibility(releaseApi26, currentVersionCode = 389, deviceSdkInt = 24),
        )
        assertEquals(
            ReleaseCompatibility.UnsupportedSdk(requiredMinSdk = 26, deviceSdkInt = 24),
            evaluateReleaseCompatibility(releaseApi26, currentVersionCode = 388, deviceSdkInt = 24),
        )
        assertEquals(
            ReleaseCompatibility.UnsupportedSdk(requiredMinSdk = 26, deviceSdkInt = 25),
            evaluateReleaseCompatibility(releaseApi26, currentVersionCode = 388, deviceSdkInt = 25),
        )
        assertEquals(
            ReleaseCompatibility.Compatible,
            evaluateReleaseCompatibility(releaseApi26, currentVersionCode = 388, deviceSdkInt = 26),
        )
        assertEquals(
            ReleaseCompatibility.Compatible,
            evaluateReleaseCompatibility(releaseApi26, currentVersionCode = 388, deviceSdkInt = 34),
        )

        val legacyRelease = releaseApi26.copy(minSdk = null)
        assertEquals(
            ReleaseCompatibility.Compatible,
            evaluateReleaseCompatibility(legacyRelease, currentVersionCode = 388, deviceSdkInt = 24),
        )

        val message = unsupportedSdkMessage("0.1.209", 26)
        assertTrue(message.contains("0.1.209") && message.contains("API 26") && message.contains("过低"))
    }

    @Test
    fun updaterParseManifestReadsOptionalAbisAndResolvesRelativeUrls() {
        val feed = URL("https://github.com/org/repo/releases/latest/download/chisabot-android.json")
        val release = parseReleaseManifest(
            """
            {
              "version": "0.1.210",
              "versionCode": 390,
              "minSdk": 26,
              "url": "ChisaBot-Android-0.1.210-arm64-v8a.apk",
              "sha256": "AAAA1111",
              "abis": {
                "arm64-v8a": { "url": "ChisaBot-Android-0.1.210-arm64-v8a.apk", "sha256": "AAAA1111" },
                "armeabi-v7a": { "url": "https://cdn.example.com/ChisaBot-Android-0.1.210-armeabi-v7a.apk", "sha256": "BBBB2222" },
                "x86_64": { "url": "ChisaBot-Android-0.1.210-x86_64.apk", "sha256": "CCCC3333" }
              }
            }
            """.trimIndent(),
            feed,
        )
        assertEquals(3, release.abis.size)
        assertEquals(
            Updater.ApkAsset(
                url = "https://github.com/org/repo/releases/latest/download/ChisaBot-Android-0.1.210-arm64-v8a.apk",
                sha256 = "aaaa1111",
            ),
            release.abis["arm64-v8a"],
        )
        assertEquals(
            Updater.ApkAsset(
                url = "https://cdn.example.com/ChisaBot-Android-0.1.210-armeabi-v7a.apk",
                sha256 = "bbbb2222",
            ),
            release.abis["armeabi-v7a"],
        )
        assertEquals(
            Updater.ApkAsset(
                url = "https://github.com/org/repo/releases/latest/download/ChisaBot-Android-0.1.210-x86_64.apk",
                sha256 = "cccc3333",
            ),
            release.abis["x86_64"],
        )

        val nullAbis = parseReleaseManifest(
            """{"version":"0.1.209","versionCode":389,"minSdk":24,"url":"a.apk","sha256":"aa","abis":null}""",
            feed,
        )
        assertTrue(nullAbis.abis.isEmpty())
    }

    @Test
    fun updaterParseManifestRejectsInvalidAbis() {
        val feed = URL("https://github.com/org/repo/releases/latest/download/chisabot-android.json")
        for (badJson in listOf(
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":{}}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":[]}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":"arm64-v8a"}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":{"arm64-v8a":"a.apk"}}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":{"../bad":{"url":"a.apk","sha256":"aa"}}}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":{"arm64-v8a":{"url":"http://evil.example.com/a.apk","sha256":"aa"}}}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":{"arm64-v8a":{"url":"a.apk","sha256":"not-hex!"}}}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"aa","abis":{"arm64-v8a":{"url":"a.apk"}}}""",
            """{"version":"0.1.210","versionCode":390,"url":"a.apk","sha256":"zz"}""",
        )) {
            try {
                parseReleaseManifest(badJson, feed)
                fail("Expected abis rejection for: $badJson")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
    }

    @Test
    fun updaterCompatibilityAndAssetSelectionRespectsAbiPriority() {
        val feed = URL("https://github.com/org/repo/releases/latest/download/chisabot-android.json")
        val splitRelease = parseReleaseManifest(
            """
            {
              "version": "0.1.210",
              "versionCode": 390,
              "minSdk": 26,
              "url": "ChisaBot-Android-0.1.210-arm64-v8a.apk",
              "sha256": "aaaa1111",
              "abis": {
                "arm64-v8a": { "url": "ChisaBot-Android-0.1.210-arm64-v8a.apk", "sha256": "aaaa1111" },
                "armeabi-v7a": { "url": "ChisaBot-Android-0.1.210-armeabi-v7a.apk", "sha256": "bbbb2222" },
                "x86_64": { "url": "ChisaBot-Android-0.1.210-x86_64.apk", "sha256": "cccc3333" }
              }
            }
            """.trimIndent(),
            feed,
        )

        assertEquals(
            ReleaseCompatibility.Compatible,
            evaluateReleaseCompatibility(splitRelease, 389, 26, listOf("arm64-v8a", "armeabi-v7a")),
        )
        assertEquals(
            "aaaa1111",
            resolveReleaseApkForAbis(splitRelease, listOf("arm64-v8a", "armeabi-v7a"))?.sha256,
        )
        assertEquals(
            "bbbb2222",
            resolveReleaseApkForAbis(splitRelease, listOf("armeabi-v7a", "armeabi"))?.sha256,
        )
        assertEquals(
            "cccc3333",
            resolveReleaseApkForAbis(splitRelease, listOf("x86_64", "x86"))?.sha256,
        )

        // 不兼容架构设备被精准拦截，绝不下载错架构包
        assertNull(resolveReleaseApkForAbis(splitRelease, listOf("x86")))
        assertEquals(
            ReleaseCompatibility.UnsupportedAbi(
                supportedAbis = listOf("x86"),
                availableAbis = setOf("arm64-v8a", "armeabi-v7a", "x86_64"),
            ),
            evaluateReleaseCompatibility(splitRelease, 389, 28, listOf("x86")),
        )
        // minSdk 不足优先于 ABI 拦截；UpToDate 优先于两者
        assertEquals(
            ReleaseCompatibility.UnsupportedSdk(requiredMinSdk = 26, deviceSdkInt = 24),
            evaluateReleaseCompatibility(splitRelease, 389, 24, listOf("x86")),
        )
        assertEquals(
            ReleaseCompatibility.UpToDate,
            evaluateReleaseCompatibility(splitRelease, 390, 24, listOf("x86")),
        )

        // 旧清单无 abis 时回退顶层 url/sha256
        val legacy = splitRelease.copy(abis = emptyMap())
        assertEquals("aaaa1111", resolveReleaseApkForAbis(legacy, emptyList())?.sha256)
        assertEquals(
            ReleaseCompatibility.Compatible,
            evaluateReleaseCompatibility(legacy, 389, 26, emptyList()),
        )

        val msg = unsupportedAbiMessage("0.1.210", listOf("x86"))
        assertTrue(msg.contains("0.1.210") && msg.contains("x86") && msg.contains("无法安装"))
        assertTrue(unsupportedAbiMessage("0.1.210", emptyList()).contains("未知"))
    }

    // ---- PR 2B: NSH Kotlin 信任边界（能力收紧 / Cookie 同源 / 路径 / OpenUrl） ----

    @Test
    fun nshGrantedCapabilitiesPinsSingleHostAndFailsClosed() {
        val jsonText = buildNshGrantedCapabilitiesJson("https://Chat.Example.COM:8443")
        assertNotNull(jsonText)
        val parsed = Json.parseToJsonElement(jsonText!!) as JsonObject
        val hosts = ((parsed["network"] as JsonObject)["hosts"] as JsonArray).map { (it as JsonPrimitive).content }
        val hostChannels = (parsed["host"] as JsonArray).map { (it as JsonPrimitive).content }
        val httpsOpenUrlSchemes = ((parsed["openUrl"] as JsonObject)["schemes"] as JsonArray).map { (it as JsonPrimitive).content }
        assertEquals(listOf("chat.example.com"), hosts)
        assertFalse(hosts.contains("*"))
        assertEquals(listOf("chisabot.auth.*", "chisabot.nav.*"), hostChannels)
        assertEquals(listOf("https", "mailto"), httpsOpenUrlSchemes)

        val lanJson = buildNshGrantedCapabilitiesJson("http://192.168.1.5:3000/")
        assertNotNull(lanJson)
        val lanParsed = Json.parseToJsonElement(lanJson!!) as JsonObject
        val lanHosts = ((lanParsed["network"] as JsonObject)["hosts"] as JsonArray)
            .map { (it as JsonPrimitive).content }
        val lanOpenUrlSchemes = ((lanParsed["openUrl"] as JsonObject)["schemes"] as JsonArray)
            .map { (it as JsonPrimitive).content }
        assertEquals(listOf("192.168.1.5"), lanHosts)
        assertEquals(listOf("https", "http", "mailto"), lanOpenUrlSchemes)

        val ipv6Json = buildNshGrantedCapabilitiesJson("http://[::1]:3000")
        assertNotNull(ipv6Json)
        val ipv6Parsed = Json.parseToJsonElement(ipv6Json!!) as JsonObject
        val ipv6Hosts = ((ipv6Parsed["network"] as JsonObject)["hosts"] as JsonArray)
            .map { (it as JsonPrimitive).content }
        val ipv6OpenUrlSchemes = ((ipv6Parsed["openUrl"] as JsonObject)["schemes"] as JsonArray)
            .map { (it as JsonPrimitive).content }
        assertEquals(listOf("[::1]"), ipv6Hosts)
        assertEquals(listOf("https", "http", "mailto"), ipv6OpenUrlSchemes)

        for (bad in listOf(
            null,
            "",
            "   ",
            "*",
            "https://*",
            "https://*.example.com",
            "ftp://chat.example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:pass@chat.example.com",
            "https://@chat.example.com",
            "https://chat.example.com:",
            "https://chat.example.com:70000",
            "https://chat.example.com/extra",
            "https://chat.example.com?q=1",
            "https://chat.example.com#frag",
            "https://chat.example.com\r\n",
        )) {
            assertNull("Expected fail-closed null for origin=$bad", buildNshGrantedCapabilitiesJson(bad))
        }
    }

    @Test
    fun nshCookieOriginValidationEnforcesStrictSameOrigin() {
        assertTrue(isCookieOriginAllowed("https://chat.example.com", "https://chat.example.com"))
        assertTrue(isCookieOriginAllowed("HTTPS://Chat.Example.COM:443/", "https://chat.example.com"))
        assertTrue(isCookieOriginAllowed("http://192.168.1.5:80", "http://192.168.1.5/"))
        assertTrue(isCookieOriginAllowed("https://chat.example.com:8443", "https://chat.example.com:8443/"))
        assertTrue(isCookieOriginAllowed("http://[::1]:3000", "http://[::1]:3000"))

        assertFalse(isCookieOriginAllowed("http://chat.example.com", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("https://chat.example.com:8443", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("https://evil.example.com", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("https://chat.example.com.evil.net", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("https://user:pass@chat.example.com", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("https://chat.example.com/other", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("https://chat.example.com?x=1", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("javascript:alert(1)", "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed(null, "https://chat.example.com"))
        assertFalse(isCookieOriginAllowed("https://chat.example.com", null))
    }

    @Test
    fun nshWebFallbackPathAllowsOnlySingleSlashRelativePaths() {
        assertEquals("/", normalizeWebFallbackPath("/"))
        assertEquals("/channel/ch_1", normalizeWebFallbackPath(" /channel/ch_1 "))
        assertEquals("/channel/new?agent=bot_1", normalizeWebFallbackPath("/channel/new?agent=bot_1"))
        assertEquals("/settings#appearance", normalizeWebFallbackPath("/settings#appearance"))

        for (bad in listOf(
            null,
            "",
            "   ",
            "channel/1",
            "//evil.com/phish",
            "/\\evil.com/phish",
            "/channel\\evil",
            "https://chat.example.com/channel/1",
            "javascript:alert(1)",
            "/channel/1\r\nSet-Cookie: a=b",
            "/channel/1\nfoo",
            "/channel/1\u0000",
        )) {
            assertNull("Expected null for path=$bad", normalizeWebFallbackPath(bad))
        }
    }

    @Test
    fun nshOpenUrlClassifiesSameOriginExternalHttpsMailtoAndRejectsDangerous() {
        val active = "https://chat.example.com"
        assertEquals(
            OpenUrlDecision.OpenInWebView("/channel/c1?tab=2#end"),
            classifyNshOpenUrl("https://chat.example.com/channel/c1?tab=2#end", active),
        )
        assertEquals(
            OpenUrlDecision.OpenInWebView("/"),
            classifyNshOpenUrl("https://Chat.Example.COM:443", active),
        )
        assertEquals(
            OpenUrlDecision.OpenInWebView("/settings/devices"),
            classifyNshOpenUrl("/settings/devices", active),
        )
        assertEquals(
            OpenUrlDecision.OpenInWebView("/channel/local"),
            classifyNshOpenUrl("http://192.168.1.5:3000/channel/local", "http://192.168.1.5:3000"),
        )
        assertEquals(
            OpenUrlDecision.OpenExternalBrowser("https://docs.example.org/guide?a=1"),
            classifyNshOpenUrl("https://docs.example.org/guide?a=1", active),
        )
        assertEquals(
            OpenUrlDecision.OpenExternalBrowser("https://chat.example.com:8443/other"),
            classifyNshOpenUrl("https://chat.example.com:8443/other", active),
        )
        assertEquals(
            OpenUrlDecision.OpenExternalBrowser("mailto:support@example.com?subject=Hi"),
            classifyNshOpenUrl("mailto:support@example.com?subject=Hi", active),
        )

        for (blocked in listOf(
            null,
            "",
            "   ",
            "http://external.example.com/page",
            "http://chat.example.com/downgrade",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "file:///etc/passwd",
            "content://com.android.contacts/data",
            "intent://scan/#Intent;end",
            "data:text/html,<script>alert(1)</script>",
            "https://user:pass@docs.example.org/",
            "mailto:",
            "mailto:   ",
            "//evil.com/open-redirect",
            "/\\evil.com/open-redirect",
            "https://chat.example.com//evil.com",
            "https://docs.example.org/ok\r\nHeader: bad",
        )) {
            assertEquals("Expected Reject for url=$blocked", OpenUrlDecision.Reject, classifyNshOpenUrl(blocked, active))
        }

        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("/settings", null))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("http://192.168.1.99:3000/a", "http://192.168.1.5:3000"))
    }
}
