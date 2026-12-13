package cn.ayase.chisabot

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList

class GatewayAuthTest {

    private var server: HttpServer? = null

    @After
    fun tearDown() {
        server?.stop(0)
        server = null
    }

    private fun startServer(handler: (HttpExchange) -> Unit): String {
        val srv = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        srv.createContext("/") { exchange ->
            try {
                handler(exchange)
            } finally {
                exchange.close()
            }
        }
        srv.start()
        server = srv
        return "http://127.0.0.1:${srv.address.port}"
    }

    private fun respond(
        exchange: HttpExchange,
        status: Int,
        body: String = "",
        headers: List<Pair<String, String>> = emptyList(),
    ) {
        for ((k, v) in headers) {
            exchange.responseHeaders.add(k, v)
        }
        val bytes = body.toByteArray(Charsets.UTF_8)
        exchange.sendResponseHeaders(status, if (bytes.isEmpty()) -1L else bytes.size.toLong())
        if (bytes.isNotEmpty()) {
            exchange.responseBody.use { it.write(bytes) }
        }
    }

    private fun assertLoginError(expectedKind: String, block: () -> Unit): GatewayAuth.LoginError {
        try {
            block()
            fail("Expected LoginError(kind=$expectedKind)")
            throw AssertionError("unreachable")
        } catch (e: GatewayAuth.LoginError) {
            assertEquals(expectedKind, e.kind)
            return e
        }
    }

    @Test
    fun normalize_handlesSchemesPortsAndRejectsPublicHttpOrCredentials() {
        assertEquals("https://chisa.example.com", GatewayAuth.normalize("chisa.example.com/"))
        assertEquals("https://chisa.example.com", GatewayAuth.normalize("HTTPS://CHISA.EXAMPLE.COM:443/chat"))
        assertEquals("https://chisa.example.com:8443", GatewayAuth.normalize("chisa.example.com:8443/"))
        assertEquals("http://192.168.1.10", GatewayAuth.normalize("http://192.168.1.10:80/"))
        assertEquals("http://127.0.0.1:3000", GatewayAuth.normalize("http://127.0.0.1:3000/api"))

        assertLoginError("invalid") { GatewayAuth.normalize("   ") }
        assertLoginError("invalid") { GatewayAuth.normalize("http://public.example.com") }
        assertLoginError("invalid") { GatewayAuth.normalize("ftp://chisa.example.com") }
        assertLoginError("invalid") { GatewayAuth.normalize("https://user:secret@chisa.example.com") }
    }

    @Test
    fun isTailscaleOrLanHost_classifiesPrivateAndPublicAddresses() {
        val allowed = listOf(
            "localhost",
            "nas.local",
            "macbook.tail1234.ts.net",
            "10.0.2.2",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.0.50",
            "100.64.0.1",
            "100.127.255.254",
            "127.0.0.1",
            "169.254.1.1",
            "::1",
            "[::1]",
            "fe80::1",
            "fc00::1",
            "fd7a:115c:a1e0::1",
        )
        for (host in allowed) {
            assertTrue("Expected LAN/Tailscale host: $host", GatewayAuth.isTailscaleOrLanHost(host))
        }

        val rejected = listOf(
            null,
            "",
            ".ts.net",
            "example.com",
            "8.8.8.8",
            "172.15.0.1",
            "172.32.0.1",
            "100.63.255.255",
            "100.128.0.1",
            "2001:4860:4860::8888",
            "999.1.1.1",
        )
        for (host in rejected) {
            assertFalse("Expected public/invalid host rejected: $host", GatewayAuth.isTailscaleOrLanHost(host))
        }
    }

    @Test
    fun readResponseBodyBounded_allowsExactLimitAndRejectsOverflow() {
        val exact = ByteArrayInputStream("12345".toByteArray(Charsets.UTF_8))
        assertEquals("12345", GatewayAuth.readResponseBodyBounded(exact, maxBytes = 5))

        val overflow = ByteArrayInputStream("123456".toByteArray(Charsets.UTF_8))
        assertLoginError("invalid") {
            GatewayAuth.readResponseBodyBounded(overflow, maxBytes = 5)
        }
    }

    @Test
    fun candidateOrigins_and_probeWithFallback_preserveFirstThenHttpsPriority() {
        val ordered = GatewayAuth.candidateOrigins(
            listOf(
                "http://192.168.1.5:3000/",
                "http://10.0.0.2:3000",
                "https://relay.example.com/",
                "http://public.invalid.example.com",
                "https://relay.example.com:443",
                "https://backup.example.com",
            ),
        )
        assertEquals(
            listOf(
                "http://192.168.1.5:3000",
                "https://relay.example.com",
                "https://backup.example.com",
                "http://10.0.0.2:3000",
            ),
            ordered,
        )

        val tried = mutableListOf<String>()
        val (hitOrigin, session) = GatewayAuth.probeWithFallback(ordered) { origin ->
            tried += origin
            if (origin == "https://relay.example.com") GatewayAuth.Session(true, true)
            else throw GatewayAuth.LoginError("unreachable", "down")
        }
        assertEquals("https://relay.example.com", hitOrigin)
        assertTrue(session.gateway)
        assertEquals(listOf("http://192.168.1.5:3000", "https://relay.example.com"), tried)

        assertLoginError("unreachable") {
            GatewayAuth.probeWithFallback(listOf("http://public-not-allowed.example.com")) {
                GatewayAuth.Session(true, true)
            }
        }
    }

    @Test
    fun probe_coversGatewaySessionHealthVersion5xxAndNotChisabot() {
        var mode = "gateway_auth"
        val origin = startServer { ex ->
            when (mode) {
                "gateway_auth" -> {
                    if (ex.requestURI.path == "/auth/session") {
                        respond(ex, 200, """{"authenticated":true}""")
                    } else respond(ex, 404)
                }
                "health_only" -> {
                    if (ex.requestURI.path == "/health") respond(ex, 200, "ok") else respond(ex, 404)
                }
                "version_only" -> {
                    if (ex.requestURI.path == "/api/version") respond(ex, 200, """{"version":"0.1"}""") else respond(ex, 404)
                }
                "server_error" -> respond(ex, 503, "down")
                else -> respond(ex, 404, "missing")
            }
        }

        val s1 = GatewayAuth.probe(origin, null)
        assertTrue(s1.gateway)
        assertEquals(true, s1.authenticated)

        mode = "health_only"
        val s2 = GatewayAuth.probe(origin, null)
        assertFalse(s2.gateway)
        assertNull(s2.authenticated)

        mode = "version_only"
        val s3 = GatewayAuth.probe(origin, null)
        assertFalse(s3.gateway)

        mode = "server_error"
        assertLoginError("server") { GatewayAuth.probe(origin, null) }

        mode = "not_found"
        assertLoginError("invalid") { GatewayAuth.probe(origin, null) }
    }

    @Test
    fun login_coversGatewayBetterAuthFallbackStatusesCookiesAndRedirectBlocking() {
        var mode = "gateway_ok"
        val paths = CopyOnWriteArrayList<String>()
        val origin = startServer { ex ->
            paths += ex.requestURI.path
            when (mode) {
                "gateway_ok" -> respond(
                    ex,
                    200,
                    """{"ok":true}""",
                    listOf("Set-Cookie" to "chisa_sid=abc; Path=/; HttpOnly"),
                )
                "better_auth" -> {
                    if (ex.requestURI.path == "/auth/login") respond(ex, 404)
                    else respond(ex, 200, """{"ok":true}""", listOf("Set-Cookie" to "ba_sid=xyz; Path=/"))
                }
                "nogw" -> respond(ex, 404)
                "auth_fail" -> respond(ex, 401)
                "rate" -> respond(ex, 429)
                "forbidden" -> respond(ex, 403, """{"error":"自定义来源拒绝"}""")
                "server" -> respond(ex, 502)
                "no_cookie" -> respond(ex, 200, """{"ok":true}""")
                "redirect" -> respond(ex, 302, "", listOf("Location" to "/other"))
                else -> respond(ex, 500)
            }
        }

        assertLoginError("auth") { GatewayAuth.login(origin, "", "pw", true) }

        assertEquals(listOf("chisa_sid=abc; Path=/; HttpOnly"), GatewayAuth.login(origin, "alice", "pw", true))

        mode = "better_auth"
        paths.clear()
        assertEquals(listOf("ba_sid=xyz; Path=/"), GatewayAuth.login(origin, "alice@example.com", "pw", false))
        assertEquals(listOf("/auth/login", "/api/auth/sign-in/email"), paths)

        mode = "nogw"
        assertLoginError("nogw") { GatewayAuth.login(origin, "alice", "pw", true) }

        mode = "auth_fail"
        assertLoginError("auth") { GatewayAuth.login(origin, "alice", "pw", true) }

        mode = "rate"
        assertLoginError("rate") { GatewayAuth.login(origin, "alice", "pw", true) }

        mode = "forbidden"
        val err403 = assertLoginError("invalid") { GatewayAuth.login(origin, "alice", "pw", true) }
        assertEquals("自定义来源拒绝", err403.message)

        mode = "server"
        assertLoginError("server") { GatewayAuth.login(origin, "alice", "pw", true) }

        mode = "no_cookie"
        assertLoginError("invalid") { GatewayAuth.login(origin, "alice", "pw", true) }

        mode = "redirect"
        assertLoginError("invalid") { GatewayAuth.login(origin, "alice", "pw", true) }
    }

    @Test
    fun pair_deviceSession_unenroll_and_logout_coverAllBranches() {
        var mode = "ok"
        val received = CopyOnWriteArrayList<Triple<String, String?, String?>>()
        val origin = startServer { ex ->
            received += Triple(
                ex.requestURI.path,
                ex.requestHeaders.getFirst("X-Device-Token"),
                ex.requestHeaders.getFirst("Cookie"),
            )
            when (ex.requestURI.path) {
                "/api/devices/agent/pair" -> when (mode) {
                    "ok" -> respond(ex, 200, """{"token":"cbd_tok_123","device":{"id":"dev-1","name":"Pixel 9"}}""")
                    "bad_token" -> respond(ex, 200, """{"token":"wrong_prefix","device":{"id":"dev-1"}}""")
                    "pair_404" -> respond(ex, 404)
                    "pair_410" -> respond(ex, 410)
                    "pair_429" -> respond(ex, 429)
                    else -> respond(ex, 500)
                }
                "/auth/device-session" -> when (mode) {
                    "ok" -> respond(ex, 200, """{"ok":true}""", listOf("Set-Cookie" to "chisa_sid=dev1; Path=/"))
                    "revoked" -> respond(ex, 401, """{"revoked":true}""")
                    "no_cookie" -> respond(ex, 200, """{"ok":true}""")
                    "rate" -> respond(ex, 429)
                    else -> respond(ex, 404)
                }
                "/api/devices/agent/unenroll" -> respond(ex, 200, """{"ok":true}""")
                "/auth/logout" -> respond(ex, 200, """{"ok":true}""")
                else -> respond(ex, 404)
            }
        }

        val paired = GatewayAuth.pair(origin, "cbp_" + "a".repeat(32), "Phone", "Pixel", "Android 15")
        assertEquals("cbd_tok_123", paired.token)
        assertEquals("dev-1", paired.deviceId)
        assertEquals("Pixel 9", paired.deviceName)

        mode = "bad_token"
        assertLoginError("invalid") { GatewayAuth.pair(origin, "cbp_x", "Phone", "Pixel", "Android 15") }
        mode = "pair_404"
        assertLoginError("invalid") { GatewayAuth.pair(origin, "cbp_x", "Phone", "Pixel", "Android 15") }
        mode = "pair_410"
        assertLoginError("scan") { GatewayAuth.pair(origin, "cbp_x", "Phone", "Pixel", "Android 15") }
        mode = "pair_429"
        assertLoginError("rate") { GatewayAuth.pair(origin, "cbp_x", "Phone", "Pixel", "Android 15") }

        mode = "ok"
        val cookies = GatewayAuth.deviceSession(origin, "cbd_tok_123", "Android 15")
        assertEquals(listOf("chisa_sid=dev1; Path=/"), cookies)

        mode = "revoked"
        val revokedErr = assertLoginError("revoked") { GatewayAuth.deviceSession(origin, "cbd_tok_123", "Android 15") }
        assertTrue(revokedErr.message!!.contains("撤销"))

        mode = "no_cookie"
        assertLoginError("invalid") { GatewayAuth.deviceSession(origin, "cbd_tok_123", "Android 15") }

        mode = "rate"
        assertLoginError("rate") { GatewayAuth.deviceSession(origin, "cbd_tok_123", "Android 15") }

        received.clear()
        GatewayAuth.unenroll(origin, "cbd_tok_123")
        GatewayAuth.logout(origin, "chisa_sid=dev1")
        assertEquals(Triple("/api/devices/agent/unenroll", "cbd_tok_123", null), received[0])
        assertEquals(Triple("/auth/logout", null, "chisa_sid=dev1"), received[1])
    }
}
