package cn.ayase.chisabot

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.URL
import java.nio.file.Files

class UpdaterTest {

    private val feedUrl = URL("https://updates.example.com/releases/chisabot-android.json")
    private val validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

    private fun assertThrowsIllegalArgument(block: () -> Unit) {
        try {
            block()
            fail("Expected IllegalArgumentException")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun requireHttpsUpdateUrl_acceptsValidHttpsAndRejectsUnsafeUrls() {
        val parsed = requireHttpsUpdateUrl("  https://updates.example.com/app.apk  ")
        assertEquals("https", parsed.protocol)
        assertEquals("updates.example.com", parsed.host)

        assertThrowsIllegalArgument { requireHttpsUpdateUrl("http://updates.example.com/app.apk") }
        assertThrowsIllegalArgument { requireHttpsUpdateUrl("ftp://updates.example.com/app.apk") }
        assertThrowsIllegalArgument { requireHttpsUpdateUrl("https:///missing-host.apk") }
        assertThrowsIllegalArgument { requireHttpsUpdateUrl("https://user:pass@updates.example.com/app.apk") }
        assertThrowsIllegalArgument { requireHttpsUpdateUrl("not a url") }
    }

    @Test
    fun validateUpdateVersion_enforcesSafeWhitelistAndBlocksTraversal() {
        assertEquals("0.1.222", validateUpdateVersion(" 0.1.222 "))
        assertEquals("1.2.3-rc.1_arm64", validateUpdateVersion("1.2.3-rc.1_arm64"))

        assertThrowsIllegalArgument { validateUpdateVersion("") }
        assertThrowsIllegalArgument { validateUpdateVersion("   ") }
        assertThrowsIllegalArgument { validateUpdateVersion("../evil") }
        assertThrowsIllegalArgument { validateUpdateVersion("1.0..2") }
        assertThrowsIllegalArgument { validateUpdateVersion("1.0/2.0") }
        assertThrowsIllegalArgument { validateUpdateVersion("1.0\\2.0") }
        assertThrowsIllegalArgument { validateUpdateVersion("-leading-dash") }
        assertThrowsIllegalArgument { validateUpdateVersion("1." + "a".repeat(64)) }
    }

    @Test
    fun resolveSafeUpdateApkFile_keepsCanonicalPathInsideUpdatesDir() {
        val tempDir = Files.createTempDirectory("chisabot-updater-test-").toFile()
        try {
            val target = resolveSafeUpdateApkFile(tempDir, "0.1.225")
            assertEquals(tempDir.canonicalFile, target.parentFile)
            assertEquals("ChisaBot-Android-0.1.225.apk", target.name)

            assertThrowsIllegalArgument { resolveSafeUpdateApkFile(tempDir, "../escape") }
            assertThrowsIllegalArgument { resolveSafeUpdateApkFile(tempDir, "0.1/../../escape") }
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun parseReleaseManifest_parsesModernAndLegacyManifestsAndResolvesRelativeUrls() {
        val modernJson = """
            {
              "version": "0.2.0",
              "versionCode": 250,
              "minSdk": 26,
              "url": "ChisaBot-Android-0.2.0-universal.apk",
              "sha256": "${validSha.uppercase()}",
              "notes": "Fix updater UX",
              "abis": {
                "arm64-v8a": {
                  "url": "ChisaBot-Android-0.2.0-arm64-v8a.apk",
                  "sha256": "$validSha"
                },
                "x86_64": {
                  "url": "https://cdn.example.com/ChisaBot-x86_64.apk",
                  "sha256": "$validSha"
                }
              }
            }
        """.trimIndent()

        val release = parseReleaseManifest(modernJson, feedUrl)
        assertEquals("0.2.0", release.version)
        assertEquals(250, release.code)
        assertEquals(26, release.minSdk)
        assertEquals("https://updates.example.com/releases/ChisaBot-Android-0.2.0-universal.apk", release.url)
        assertEquals(validSha, release.sha256)
        assertEquals("Fix updater UX", release.notes)
        assertEquals(2, release.abis.size)
        assertEquals(
            "https://updates.example.com/releases/ChisaBot-Android-0.2.0-arm64-v8a.apk",
            release.abis["arm64-v8a"]?.url,
        )
        assertEquals("https://cdn.example.com/ChisaBot-x86_64.apk", release.abis["x86_64"]?.url)

        val legacyJson = """
            {
              "version": "0.1.100",
              "versionCode": 100,
              "url": "https://updates.example.com/legacy.apk",
              "sha256": "$validSha",
              "notes": null
            }
        """.trimIndent()
        val legacy = parseReleaseManifest(legacyJson, feedUrl)
        assertNull(legacy.minSdk)
        assertTrue(legacy.abis.isEmpty())
        assertEquals("", legacy.notes)
    }

    @Test
    fun parseReleaseManifest_rejectsMalformedAndUnsafeManifestsFailClosed() {
        assertThrowsIllegalArgument { parseReleaseManifest("not-json", feedUrl) }
        assertThrowsIllegalArgument {
            parseReleaseManifest("""{"version":"0.1.0","versionCode":0,"url":"a.apk","sha256":"$validSha"}""", feedUrl)
        }
        assertThrowsIllegalArgument {
            parseReleaseManifest("""{"version":"0.1.0","versionCode":10,"url":"http://insecure.example.com/a.apk","sha256":"$validSha"}""", feedUrl)
        }
        assertThrowsIllegalArgument {
            parseReleaseManifest("""{"version":"0.1.0","versionCode":10,"url":"a.apk","sha256":"not-hex-zzz"}""", feedUrl)
        }
        assertThrowsIllegalArgument {
            parseReleaseManifest("""{"version":"0.1.0","versionCode":10,"minSdk":"26","url":"a.apk","sha256":"$validSha"}""", feedUrl)
        }
        assertThrowsIllegalArgument {
            parseReleaseManifest("""{"version":"0.1.0","versionCode":10,"url":"a.apk","sha256":"$validSha","abis":{}}""", feedUrl)
        }
        assertThrowsIllegalArgument {
            parseReleaseManifest(
                """{"version":"0.1.0","versionCode":10,"url":"a.apk","sha256":"$validSha","abis":{"../bad":{"url":"a.apk","sha256":"$validSha"}}}""",
                feedUrl,
            )
        }
    }

    @Test
    fun resolveReleaseApkForAbis_and_evaluateReleaseCompatibility_coverAllOutcomes() {
        val arm64 = Updater.ApkAsset("https://updates.example.com/arm64.apk", validSha)
        val x64 = Updater.ApkAsset("https://updates.example.com/x64.apk", validSha)
        val release = Updater.Release(
            version = "0.2.0",
            code = 250,
            url = "https://updates.example.com/default.apk",
            sha256 = validSha,
            notes = "",
            minSdk = 26,
            abis = mapOf("arm64-v8a" to arm64, "x86_64" to x64),
        )

        // Priority matching by device ABI order
        assertEquals(x64, resolveReleaseApkForAbis(release, listOf("x86_64", "arm64-v8a")))
        assertEquals(arm64, resolveReleaseApkForAbis(release, listOf("armeabi-v7a", "arm64-v8a")))
        assertNull(resolveReleaseApkForAbis(release, listOf("armeabi-v7a")))

        // Legacy manifest without abis falls back to top-level asset
        val legacyRelease = release.copy(abis = emptyMap())
        val fallback = resolveReleaseApkForAbis(legacyRelease, listOf("armeabi-v7a"))
        assertNotNull(fallback)
        assertEquals(legacyRelease.url, fallback?.url)

        // Compatibility matrix
        assertEquals(
            ReleaseCompatibility.UpToDate,
            evaluateReleaseCompatibility(release, currentVersionCode = 250, deviceSdkInt = 34, supportedAbis = listOf("arm64-v8a")),
        )
        assertEquals(
            ReleaseCompatibility.UnsupportedSdk(requiredMinSdk = 26, deviceSdkInt = 24),
            evaluateReleaseCompatibility(release, currentVersionCode = 200, deviceSdkInt = 24, supportedAbis = listOf("arm64-v8a")),
        )
        assertEquals(
            ReleaseCompatibility.UnsupportedAbi(supportedAbis = listOf("armeabi-v7a"), availableAbis = setOf("arm64-v8a", "x86_64")),
            evaluateReleaseCompatibility(release, currentVersionCode = 200, deviceSdkInt = 34, supportedAbis = listOf("armeabi-v7a")),
        )
        assertEquals(
            ReleaseCompatibility.Compatible,
            evaluateReleaseCompatibility(release, currentVersionCode = 200, deviceSdkInt = 34, supportedAbis = listOf("arm64-v8a")),
        )

        assertTrue(unsupportedSdkMessage("0.2.0", 26).contains("Android 8.0"))
        assertTrue(unsupportedAbiMessage("0.2.0", listOf("armeabi-v7a")).contains("armeabi-v7a"))
    }

    @Test
    fun validateConnectedUpdateResponse_enforcesPostRedirectHttpsAndStatus() {
        val ok = validateConnectedUpdateResponse(200, "https://cdn.example.com/app.apk", "更新包地址")
        assertEquals("https", ok.protocol)
        assertEquals("cdn.example.com", ok.host)

        for (badUrl in listOf(
            "http://downgraded.example.com/app.apk",
            "https://user:pass@cdn.example.com/app.apk",
        )) {
            try {
                validateConnectedUpdateResponse(200, badUrl, "更新包地址")
                fail("Expected SecurityException for $badUrl")
            } catch (_: SecurityException) {
                // expected
            }
        }

        for (redirectCode in listOf(301, 302, 307, 308)) {
            try {
                validateConnectedUpdateResponse(redirectCode, "https://cdn.example.com/app.apk", "更新包地址")
                fail("Expected SecurityException for HTTP $redirectCode")
            } catch (_: SecurityException) {
                // expected
            }
        }

        for (errCode in listOf(404, 500, 503)) {
            try {
                validateConnectedUpdateResponse(errCode, "https://cdn.example.com/app.apk", "更新包地址")
                fail("Expected IOException for HTTP $errCode")
            } catch (_: IOException) {
                // expected
            }
        }
    }

    @Test
    fun copyApkBoundedWithSha256_computesDigestAndEnforcesMaxBytes() {
        val payload = "hello-chisabot-apk".toByteArray(Charsets.UTF_8)
        val out = ByteArrayOutputStream()
        val digest = copyApkBoundedWithSha256(
            input = ByteArrayInputStream(payload),
            output = out,
            maxBytes = payload.size.toLong(),
        )
        assertEquals(payload.toList(), out.toByteArray().toList())
        assertEquals("858942d29e1e39f3a3a7818903ec51174747a426e0bb5223195221bd8aea4fab", digest)

        try {
            copyApkBoundedWithSha256(
                input = ByteArrayInputStream(ByteArray(128) { 1 }),
                output = ByteArrayOutputStream(),
                maxBytes = 64L,
            )
            fail("Expected SecurityException when exceeding maxBytes")
        } catch (_: SecurityException) {
            // expected
        }
    }

    @Test
    fun verifyUpdateSigner_failsClosedWhenEitherSignerMissingOrMismatched() {
        val certA = byteArrayOf(1, 2, 3, 4)
        val certB = byteArrayOf(5, 6, 7, 8)
        assertNull(verifyUpdateSigner(certA, byteArrayOf(1, 2, 3, 4)))
        assertNotNull(verifyUpdateSigner(certA, null))
        assertNotNull(verifyUpdateSigner(certA, ByteArray(0)))
        assertNotNull(verifyUpdateSigner(null, certA))
        assertNotNull(verifyUpdateSigner(ByteArray(0), certA))
        assertNotNull(verifyUpdateSigner(certA, certB))
    }
}
