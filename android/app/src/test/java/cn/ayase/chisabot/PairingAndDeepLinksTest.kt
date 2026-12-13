package cn.ayase.chisabot

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingAndDeepLinksTest {

    private val validCode = "cbp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"

    @Test
    fun pairing_parsesValidUriNormalizesAlternatesAndExtractsPubKey() {
        val raw = "chisabot://pair?server=https%3A%2F%2FBot.Example.com%3A443%2F&code=$validCode" +
            "&alt=http%3A%2F%2F192.168.1.9%3A3000,https%3A%2F%2Fbot.example.com,http%3A%2F%2F192.168.1.9%3A3000,http%3A%2F%2Fpublic-bad.example.com,https%3A%2F%2Falt.example.com%2F" +
            "&pk=pub+key_123"

        val result = Pairing.inspect(raw)
        assertTrue(result is Pairing.Result.Ok)
        val link = (result as Pairing.Result.Ok).link
        assertEquals("https://bot.example.com", link.server)
        assertEquals(validCode, link.code)
        assertEquals(listOf("http://192.168.1.9:3000", "https://alt.example.com"), link.alternates)
        assertEquals("pub+key_123", link.e2eePub)
        assertNotNull(Pairing.parse(raw))
    }

    @Test
    fun pairing_rejectsEmptyOversizedMalformedIncompleteAndUnsafeOriginsWithHints() {
        val empty = Pairing.inspect("   ") as Pairing.Result.Bad
        assertTrue(empty.reason.contains("没有扫到"))

        val tooLong = Pairing.inspect("chisabot://pair?server=https://a.com&code=$validCode&pad=" + "x".repeat(600)) as Pairing.Result.Bad
        assertTrue(tooLong.reason.contains("太长"))

        // Non-pairing HTTP URL includes scheme://host hint without leaking sensitive path/query
        val foreignUrl = Pairing.inspect("https://other.example.com/secret/path?token=xyz") as Pairing.Result.Bad
        assertTrue(foreignUrl.reason.contains("https://other.example.com"))
        assertFalse(foreignUrl.reason.contains("secret"))
        assertFalse(foreignUrl.reason.contains("token=xyz"))

        // Bad code format
        val badCode = Pairing.inspect("chisabot://pair?server=https://bot.example.com&code=cbp_short") as Pairing.Result.Bad
        assertTrue(badCode.reason.contains("不完整"))

        // Public cleartext HTTP server rejected by GatewayAuth.normalize
        val insecureServer = Pairing.inspect("chisabot://pair?server=http://public.example.com&code=$validCode") as Pairing.Result.Bad
        assertTrue(insecureServer.reason.contains("不能用"))
        assertNull(Pairing.parse("chisabot://pair?server=http://public.example.com&code=$validCode"))
    }

    @Test
    fun deepLinks_parsesAgentAndChannelLinksRejectsTraversalAndEncodesWebPath() {
        val agent = DeepLinks.parse("chisabot://agent/bot_01:main")
        assertEquals(ChisaDeepLink.Agent("bot_01:main"), agent)
        assertEquals("/channel/new?agent=bot_01%3Amain", agent?.toWebPath())

        val channel = DeepLinks.parse("chisabot://channel/ch-123?agent=bot_01")
        assertEquals(ChisaDeepLink.Channel("ch-123", "bot_01"), channel)
        assertEquals("/channel/ch-123", channel?.toWebPath())

        val channelNoAgent = DeepLinks.parse("chisabot://channel/ch.123")
        assertEquals(ChisaDeepLink.Channel("ch.123", null), channelNoAgent)

        // Rejected cases
        assertNull(DeepLinks.parse(null))
        assertNull(DeepLinks.parse(""))
        assertNull(DeepLinks.parse("chisabot://agent/bot1?extra=1"))
        assertNull(DeepLinks.parse("chisabot://agent/a/b"))
        assertNull(DeepLinks.parse("chisabot://agent/."))
        assertNull(DeepLinks.parse("chisabot://agent/.."))
        assertNull(DeepLinks.parse("chisabot://channel/ch1?agent=../bad"))
        assertNull(DeepLinks.parse("chisabot://agent/bot1#frag"))
        assertNull(DeepLinks.parse("chisabot://user@agent/bot1"))
        assertNull(DeepLinks.parse("https://agent/bot1"))
        assertNull(DeepLinks.parse("chisabot://unknown/id1"))
        assertNull(DeepLinks.parse("chisabot://agent/bot1\nbot2"))
        assertNull(DeepLinks.parse("chisabot://agent/" + "a".repeat(2049)))
    }
}
