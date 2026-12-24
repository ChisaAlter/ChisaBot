package cn.ayase.chisabot

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushPolicyTest {

    private fun payloadJson(
        kind: String = "reply",
        deepLink: String = "chisabot://channel/channel_abc?agent=agent_xyz",
        collapseId: String = "c_abc123",
        channelId: String = "channel_abc",
    ): String = """
        {
          "v": 1,
          "notificationId": "reply:agent_xyz:msg_1",
          "kind": "$kind",
          "title": "ChisaBot",
          "body": "收到一条新回复",
          "channelId": "$channelId",
          "agentId": "agent_xyz",
          "deepLink": "$deepLink",
          "collapseId": "$collapseId",
          "contentFree": true
        }
    """.trimIndent()

    @Test
    fun parsePayload_acceptsContentFreeSchemaAndRejectsInvalidInput() {
        val parsed = PushPolicy.parsePayload(payloadJson())
        assertNotNull(parsed)
        assertEquals("reply", parsed!!.kind)
        assertEquals("channel_abc", parsed.channelId)
        assertEquals("agent_xyz", parsed.agentId)
        assertEquals("c_abc123", parsed.collapseId)
        assertEquals("chisabot://channel/channel_abc?agent=agent_xyz", parsed.deepLink)

        assertNull(PushPolicy.parsePayload(""))
        assertNull(PushPolicy.parsePayload("not-json"))
        assertNull(PushPolicy.parsePayload(payloadJson(kind = "unknown")))
        assertNull(PushPolicy.parsePayload(payloadJson(deepLink = "https://evil.example/channel/x")))
        assertNull(PushPolicy.parsePayload(payloadJson(deepLink = "chisabot://channel/../secret")))
        assertNull(PushPolicy.parsePayload(payloadJson(deepLink = "chisabot://other/x")))
        assertNull(PushPolicy.parsePayload("""{"v":2,"kind":"reply","deepLink":"chisabot://channel/x","notificationId":"n"}"""))
        // Missing collapseId falls back to deterministic derived id
        val derived = PushPolicy.parsePayload(payloadJson(collapseId = ""))
        assertNotNull(derived)
        assertTrue(derived!!.collapseId.startsWith("c_"))
        assertEquals(derived.collapseId, PushPolicy.stableCollapseId("channel_abc:agent_xyz:reply"))
    }

    @Test
    fun isSafeEndpoint_requiresHttpsWithoutCredentials() {
        assertTrue(PushPolicy.isSafeEndpoint("https://ntfy.example.com/up/abc123"))
        assertFalse(PushPolicy.isSafeEndpoint("http://ntfy.example.com/up/abc123"))
        assertFalse(PushPolicy.isSafeEndpoint("https://user:pass@ntfy.example.com/up/abc"))
        assertFalse(PushPolicy.isSafeEndpoint("ftp://ntfy.example.com/up/abc"))
        assertFalse(PushPolicy.isSafeEndpoint(""))
        assertFalse(PushPolicy.isSafeEndpoint("https://" + "a".repeat(1100)))
    }

    @Test
    fun backgroundPolicy_parsesThreeTiersWithExpectedBehavior() {
        assertEquals(BackgroundPolicy.Realtime, BackgroundPolicy.fromId("realtime"))
        assertEquals(BackgroundPolicy.Balanced, BackgroundPolicy.fromId("balanced"))
        assertEquals(BackgroundPolicy.Battery, BackgroundPolicy.fromId("battery"))
        assertEquals(BackgroundPolicy.Balanced, BackgroundPolicy.fromId(null))
        assertEquals(BackgroundPolicy.Balanced, BackgroundPolicy.fromId("bogus"))
        assertTrue(BackgroundPolicy.Realtime.keepAlive)
        assertFalse(BackgroundPolicy.Balanced.keepAlive)
        assertFalse(BackgroundPolicy.Battery.keepAlive)
        assertEquals(15L * 60L * 1000L, BackgroundPolicy.Balanced.periodicSyncMs)
        assertEquals(0L, BackgroundPolicy.Battery.periodicSyncMs)
        assertEquals(3, BackgroundPolicy.entries.size)
    }

    @Test
    fun shouldNotify_respectsDefaultOffForegroundSuppressionAndNeedsInput() {
        val payload = PushPolicy.parsePayload(payloadJson())!!
        val off = PushSettings(enabled = false)
        assertFalse(PushPolicy.shouldNotify(off, appForeground = false, activeChannelId = null, payload = payload))

        val on = PushSettings(enabled = true)
        assertTrue(PushPolicy.shouldNotify(on, appForeground = false, activeChannelId = null, payload = payload))
        assertFalse(PushPolicy.shouldNotify(on, appForeground = true, activeChannelId = "channel_abc", payload = payload))
        assertTrue(PushPolicy.shouldNotify(on, appForeground = true, activeChannelId = "channel_other", payload = payload))

        val needsInput = PushPolicy.parsePayload(payloadJson(kind = "needs-input"))!!
        assertTrue(PushPolicy.shouldNotify(on, appForeground = true, activeChannelId = "channel_abc", payload = needsInput))
    }

    @Test
    fun notificationChannelAndActiveChannelMapping() {
        assertEquals(PushNotifications.CHANNEL_NEEDS_YOU, PushPolicy.notificationChannelId("needs-input"))
        assertEquals(PushNotifications.CHANNEL_REPLIES, PushPolicy.notificationChannelId("reply"))
        assertEquals(PushNotifications.CHANNEL_REPLIES, PushPolicy.notificationChannelId("task-complete"))
        assertEquals(PushNotifications.CHANNEL_REPLIES, PushPolicy.notificationChannelId("test"))

        assertEquals("channel_abc", PushPolicy.activeChannelFromPath("/channel/channel_abc"))
        assertEquals("channel_abc", PushPolicy.activeChannelFromPath("/channel/channel_abc?agent=bot"))
        assertNull(PushPolicy.activeChannelFromPath("/channel/new"))
        assertNull(PushPolicy.activeChannelFromPath("/settings"))
        assertNull(PushPolicy.activeChannelFromPath(null))
    }

    @Test
    fun stableCollapseId_matchesServerAlgorithmShape() {
        val id = PushPolicy.stableCollapseId("channel_abc:agent_xyz:reply")
        assertTrue(id.startsWith("c_"))
        assertEquals(18, id.length)
        assertEquals(id, PushPolicy.stableCollapseId("channel_abc:agent_xyz:reply"))
        assertEquals("safe_id", PushPolicy.stableCollapseId("safe_id"))
        assertTrue(PushPolicy.stableCollapseId("x".repeat(100), 32).length <= 32)
    }

    @Test
    fun registrationPayloadAndResponseParsing() {
        val body = PushPolicy.buildRegisterPayload("https://ntfy.example.com/up/abc", "Pixel 9")
        val json = org.json.JSONObject(body)
        assertEquals("unifiedpush", json.getString("provider"))
        assertEquals("https://ntfy.example.com/up/abc", json.getString("endpoint"))
        assertEquals("android", json.getString("platform"))
        assertEquals("Pixel 9", json.getString("label"))

        assertEquals("push_123", PushPolicy.parseDeviceId("""{"device":{"id":"push_123"}}"""))
        assertNull(PushPolicy.parseDeviceId("""{"device":{}}"""))
        assertNull(PushPolicy.parseDeviceId("not-json"))
        assertEquals("UnifiedPush 推送未启用", PushPolicy.parseServerError("""{"error":"UnifiedPush 推送未启用"}""", "fallback"))
        assertEquals("fallback", PushPolicy.parseServerError("not-json", "fallback"))
    }
}
