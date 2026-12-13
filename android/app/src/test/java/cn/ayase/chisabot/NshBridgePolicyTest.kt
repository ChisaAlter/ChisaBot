package cn.ayase.chisabot

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NshBridgePolicyTest {

    @Test
    fun buildNshGrantedCapabilitiesJson_scopesSingleHostAndSchemesFailClosed() {
        val httpsRaw = buildNshGrantedCapabilitiesJson("https://Bot.Example.com:8443")
        assertNotNull(httpsRaw)
        val httpsObj = Json.parseToJsonElement(httpsRaw!!).jsonObject
        val hosts = httpsObj["network"]!!.jsonObject["hosts"]!!.jsonArray.map { it.jsonPrimitive.content }
        val hostCaps = httpsObj["host"]!!.jsonArray.map { it.jsonPrimitive.content }
        val httpsSchemes = httpsObj["openUrl"]!!.jsonObject["schemes"]!!.jsonArray.map { it.jsonPrimitive.content }

        assertEquals(listOf("bot.example.com"), hosts)
        assertEquals(listOf("chisabot.auth.*", "chisabot.nav.*"), hostCaps)
        assertEquals(listOf("https", "mailto"), httpsSchemes)

        val httpRaw = buildNshGrantedCapabilitiesJson("http://192.168.1.20:3000/")
        assertNotNull(httpRaw)
        val httpObj = Json.parseToJsonElement(httpRaw!!).jsonObject
        val httpSchemes = httpObj["openUrl"]!!.jsonObject["schemes"]!!.jsonArray.map { it.jsonPrimitive.content }
        assertEquals(listOf("https", "http", "mailto"), httpSchemes)

        // Fail-closed cases
        assertNull(buildNshGrantedCapabilitiesJson(null))
        assertNull(buildNshGrantedCapabilitiesJson(""))
        assertNull(buildNshGrantedCapabilitiesJson("https://example.com/with-path"))
        assertNull(buildNshGrantedCapabilitiesJson("https://example.com?q=1"))
        assertNull(buildNshGrantedCapabilitiesJson("https://user:pass@example.com"))
        assertNull(buildNshGrantedCapabilitiesJson("https://*"))
        assertNull(buildNshGrantedCapabilitiesJson("javascript:alert(1)"))
        assertNull(buildNshGrantedCapabilitiesJson("https://example.com\n"))
    }

    @Test
    fun isCookieOriginAllowed_normalizesCaseAndDefaultPorts() {
        assertTrue(isCookieOriginAllowed("https://CHISA.example.com:443", "https://chisa.example.com"))
        assertTrue(isCookieOriginAllowed("http://127.0.0.1", "http://127.0.0.1:80"))
        assertTrue(isCookieOriginAllowed("https://chisa.example.com:8443/", "https://chisa.example.com:8443"))

        assertFalse(isCookieOriginAllowed("http://chisa.example.com", "https://chisa.example.com"))
        assertFalse(isCookieOriginAllowed("https://chisa.example.com:8444", "https://chisa.example.com:8443"))
        assertFalse(isCookieOriginAllowed("https://evil.example.com", "https://chisa.example.com"))
        assertFalse(isCookieOriginAllowed("https://chisa.example.com/path", "https://chisa.example.com"))
        assertFalse(isCookieOriginAllowed(null, "https://chisa.example.com"))
    }

    @Test
    fun normalizeWebFallbackPath_allowsSingleSlashRelativePathsAndRejectsUnsafeInput() {
        assertEquals("/", normalizeWebFallbackPath(" / "))
        assertEquals("/channel/abc?tab=1#top", normalizeWebFallbackPath("/channel/abc?tab=1#top"))

        assertNull(normalizeWebFallbackPath(null))
        assertNull(normalizeWebFallbackPath(""))
        assertNull(normalizeWebFallbackPath("   "))
        assertNull(normalizeWebFallbackPath("channel/abc"))
        assertNull(normalizeWebFallbackPath("//evil.example.com/phish"))
        assertNull(normalizeWebFallbackPath("/\\evil.example.com"))
        assertNull(normalizeWebFallbackPath("/path\r\nheader"))
        assertNull(normalizeWebFallbackPath("/path\u007F"))
    }

    @Test
    fun classifyNshOpenUrl_routesSameOriginToWebViewExternalHttpsToBrowserAndRejectsUnsafe() {
        val active = "https://app.chisabot.dev"

        assertEquals(
            OpenUrlDecision.OpenInWebView("/settings/devices?pair=1"),
            classifyNshOpenUrl("/settings/devices?pair=1", active),
        )
        assertEquals(
            OpenUrlDecision.OpenInWebView("/channel/42?msg=1#end"),
            classifyNshOpenUrl("https://APP.CHISABOT.DEV:443/channel/42?msg=1#end", active),
        )
        assertEquals(
            OpenUrlDecision.OpenExternalBrowser("https://docs.example.org/guide"),
            classifyNshOpenUrl("https://docs.example.org/guide", active),
        )
        assertEquals(
            OpenUrlDecision.OpenExternalBrowser("mailto:support@chisabot.dev"),
            classifyNshOpenUrl("mailto:support@chisabot.dev", active),
        )

        // Unsafe / disallowed
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("http://docs.example.org/plain", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("javascript:alert(1)", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("file:///etc/hosts", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("content://com.android.providers/1", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("intent://scan/#Intent;end", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("data:text/html,<h1>hi</h1>", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("https://user:pass@docs.example.org", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("mailto:", active))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("/relative", "invalid-origin"))
        assertEquals(OpenUrlDecision.Reject, classifyNshOpenUrl("//evil.example.com", active))

        // Same-origin HTTP LAN link opens in WebView, while cross-origin HTTP is rejected
        assertEquals(
            OpenUrlDecision.OpenInWebView("/chat"),
            classifyNshOpenUrl("http://192.168.1.5:3000/chat", "http://192.168.1.5:3000"),
        )
        assertEquals(
            OpenUrlDecision.Reject,
            classifyNshOpenUrl("http://192.168.1.9:3000/chat", "http://192.168.1.5:3000"),
        )
    }

    @Test
    fun resolveInitialScreen_and_buildNshChatParams_behaveDeterministically() {
        // NSH-enabled cold launches always anchor at Screen.Bots regardless of remembered web path
        assertEquals(Screen.Bots, resolveInitialScreen(nshEnabled = true, startPath = "/"))
        assertEquals(Screen.Bots, resolveInitialScreen(nshEnabled = true, startPath = "/channel/c1"))
        assertEquals(Screen.Bots, resolveInitialScreen(nshEnabled = true, startPath = "//bad-path"))

        // Non-NSH builds restore startPath directly into Screen.Web
        assertEquals(
            Screen.Web("/", "ChisaBot"),
            resolveInitialScreen(nshEnabled = false, startPath = "/"),
        )
        assertEquals(
            Screen.Web("/channel/c1", "ChisaBot"),
            resolveInitialScreen(nshEnabled = false, startPath = "/channel/c1"),
        )

        // Stack resolution keeps Screen.Bots at bottom on NSH builds and overlays pending deep links
        assertEquals(
            listOf(Screen.Bots),
            resolveInitialStack(nshEnabled = true, startPath = "/channel/old"),
        )
        assertEquals(
            listOf(Screen.Bots, Screen.Web("/channel/c9", "ChisaBot")),
            resolveInitialStack(
                nshEnabled = true,
                startPath = "/channel/old",
                pendingWebRoute = "/channel/c9",
            ),
        )
        assertEquals(
            listOf(Screen.Web("/channel/old", "ChisaBot")),
            resolveInitialStack(nshEnabled = false, startPath = "/channel/old"),
        )
        assertEquals(
            listOf(Screen.Web("/channel/c9", "ChisaBot")),
            resolveInitialStack(
                nshEnabled = false,
                startPath = "/channel/old",
                pendingWebRoute = "/channel/c9",
            ),
        )

        // Web overlay stack keeps Screen.Bots anchored and replaces top web overlay without duplicating
        assertEquals(
            listOf(Screen.Bots, Screen.Web("/channel/c1", "ChisaBot")),
            buildWebOverlayStack(
                nshEnabled = true,
                currentStack = listOf(Screen.Bots),
                path = "/channel/c1",
            ),
        )
        assertEquals(
            listOf(Screen.Bots, Screen.Web("/channel/c2", "ChisaBot")),
            buildWebOverlayStack(
                nshEnabled = true,
                currentStack = listOf(Screen.Bots, Screen.Web("/channel/c1", "ChisaBot")),
                path = "/channel/c2",
            ),
        )
        assertEquals(
            listOf(Screen.Web("/channel/c1", "ChisaBot")),
            buildWebOverlayStack(
                nshEnabled = false,
                currentStack = listOf(Screen.Web("/", "ChisaBot")),
                path = "/channel/c1",
            ),
        )

        val fullParams = buildNshChatParams(
            NshChatTarget(agentId = "a1", agentName = "Chisa", channelId = "ch1", threadId = "th1"),
        )
        assertEquals(
            mapOf("agentId" to "a1", "agentName" to "Chisa", "channelId" to "ch1", "threadId" to "th1"),
            fullParams,
        )

        val minimalParams = buildNshChatParams(
            NshChatTarget(agentId = "a1", agentName = "Chisa", channelId = "  ", threadId = null),
        )
        assertEquals(mapOf("agentId" to "a1", "agentName" to "Chisa"), minimalParams)
    }
}
