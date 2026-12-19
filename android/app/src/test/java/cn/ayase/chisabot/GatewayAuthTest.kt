package cn.ayase.chisabot

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList

class GatewayAuthTest {

    private data class LoopbackRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: String,
    )

    private data class LoopbackResponse(
        val status: Int,
        val body: String = "",
        val headers: List<Pair<String, String>> = emptyList(),
    )

    private var serverSocket: ServerSocket? = null

    @After
    fun tearDown() {
        runCatching { serverSocket?.close() }
        serverSocket = null
    }

    private fun readHttpLine(input: InputStream): String? {
        val out = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) {
                return if (out.size() == 0) null else out.toByteArray().toString(Charsets.UTF_8)
            }
            if (b == '\n'.code) break
            if (b != '\r'.code) out.write(b)
        }
        return out.toByteArray().toString(Charsets.UTF_8)
    }

    private fun readExactBytes(input: InputStream, count: Int): ByteArray {
        if (count <= 0) return ByteArray(0)
        val buf = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val n = input.read(buf, offset, count - offset)
            if (n < 0) break
            offset += n
        }
        return if (offset == count) buf else buf.copyOf(offset)
    }

    private fun startServer(handler: (LoopbackRequest) -> LoopbackResponse): String {
        val srv = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        serverSocket = srv
        val thread = Thread {
            while (!srv.isClosed) {
                val socket = try {
                    srv.accept()
                } catch (_: SocketException) {
                    break
                } catch (_: Throwable) {
                    break
                }
                socket.use { conn ->
                    runCatching {
                        conn.soTimeout = 5_000
                        val input = conn.getInputStream()
                        val requestLine = readHttpLine(input) ?: return@use
                        val parts = requestLine.split(' ')
                        val method = parts.getOrNull(0).orEmpty()
                        val rawTarget = parts.getOrNull(1).orEmpty()
                        val path = rawTarget.substringBefore('?')
                        val headers = LinkedHashMap<String, String>()
                        while (true) {
                            val line = readHttpLine(input) ?: break
                            if (line.isEmpty()) break
                            val colon = line.indexOf(':')
                            if (colon > 0) {
                                val name = line.substring(0, colon).trim().lowercase(Locale.ROOT)
                                val value = line.substring(colon + 1).trim()
                                headers[name] = value
                            }
                        }
                        val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                        val reqBody = readExactBytes(input, contentLength).toString(Charsets.UTF_8)
                        val response = handler(LoopbackRequest(method, path, headers, reqBody))
                        val bodyBytes = response.body.toByteArray(Charsets.UTF_8)
                        val statusText = when (response.status) {
                            200 -> "OK"
                            302 -> "Found"
                            400 -> "Bad Request"
                            401 -> "Unauthorized"
                            403 -> "Forbidden"
                            404 -> "Not Found"
                            410 -> "Gone"
                            429 -> "Too Many Requests"
                            502 -> "Bad Gateway"
                            503 -> "Service Unavailable"
                            else -> "Status"
                        }
                        val headerText = buildString {
                            append("HTTP/1.1 ").append(response.status).append(' ').append(statusText).append("\r\n")
                            for ((k, v) in response.headers) {
                                append(k).append(": ").append(v).append("\r\n")
                            }
                            append("Content-Length: ").append(bodyBytes.size).append("\r\n")
                            append("Connection: close\r\n")
                            append("\r\n")
                        }
                        val output = conn.getOutputStream()
                        output.write(headerText.toByteArray(Charsets.US_ASCII))
                        if (bodyBytes.isNotEmpty()) {
                            output.write(bodyBytes)
                        }
                        output.flush()
                    }
                }
            }
        }
        thread.isDaemon = true
        thread.start()
        return "http://127.0.0.1:${srv.localPort}"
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
    fun directAccess_requiresCurrentUserWithoutCookies() {
        var response = LoopbackResponse(200, """{"user":{"id":"local-user"}}""")
        val seenCookieHeaders = CopyOnWriteArrayList<String?>()
        val origin = startServer { req ->
            if (req.path == "/api/me") {
                seenCookieHeaders += req.headers["cookie"]
                response
            } else {
                LoopbackResponse(404)
            }
        }
        GatewayAuth.requireDirectAccess(origin)
        assertEquals(listOf<String?>(null), seenCookieHeaders.toList())
        response = LoopbackResponse(200, "<html>Login</html>")
        assertLoginError("invalid") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(200, """{"user":null}""")
        assertLoginError("invalid") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(200, """{"user":{"id":""}}""")
        assertLoginError("invalid") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(200, """{"user":{"id":null}}""")
        assertLoginError("invalid") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(200, """{"user":{"id":123}}""")
        assertLoginError("invalid") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(401)
        assertLoginError("auth") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(403)
        assertLoginError("auth") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(302, headers = listOf("Location" to "/auth/login"))
        assertLoginError("auth") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(429)
        assertLoginError("rate") { GatewayAuth.requireDirectAccess(origin) }
        response = LoopbackResponse(503)
        assertLoginError("server") { GatewayAuth.requireDirectAccess(origin) }
    }

    @Test
    fun probe_coversGatewaySessionHealthVersion5xxAndNotChisabot() {
        var mode = "gateway_auth"
        val origin = startServer { req ->
            when (mode) {
                "gateway_auth" -> {
                    if (req.path == "/auth/session") {
                        LoopbackResponse(200, """{"authenticated":true}""")
                    } else LoopbackResponse(404)
                }
                "health_only" -> {
                    if (req.path == "/health") LoopbackResponse(200, "ok") else LoopbackResponse(404)
                }
                "version_only" -> {
                    if (req.path == "/api/version") LoopbackResponse(200, """{"version":"0.1"}""") else LoopbackResponse(404)
                }
                "server_error" -> LoopbackResponse(503, "down")
                else -> LoopbackResponse(404, "missing")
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
        val origin = startServer { req ->
            paths += req.path
            when (mode) {
                "gateway_ok" -> LoopbackResponse(
                    200,
                    """{"ok":true}""",
                    listOf("Set-Cookie" to "chisa_sid=abc; Path=/; HttpOnly"),
                )
                "better_auth" -> {
                    if (req.path == "/auth/login") LoopbackResponse(404)
                    else LoopbackResponse(200, """{"ok":true}""", listOf("Set-Cookie" to "ba_sid=xyz; Path=/"))
                }
                "nogw" -> LoopbackResponse(404)
                "auth_fail" -> LoopbackResponse(401)
                "rate" -> LoopbackResponse(429)
                "forbidden" -> LoopbackResponse(403, """{"error":"自定义来源拒绝"}""")
                "server" -> LoopbackResponse(502)
                "no_cookie" -> LoopbackResponse(200, """{"ok":true}""")
                "redirect" -> LoopbackResponse(302, "", listOf("Location" to "/other"))
                else -> LoopbackResponse(500)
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
        val origin = startServer { req ->
            received += Triple(
                req.path,
                req.headers["x-device-token"],
                req.headers["cookie"],
            )
            when (req.path) {
                "/api/devices/agent/pair" -> when (mode) {
                    "ok" -> LoopbackResponse(200, """{"token":"cbd_tok_123","device":{"id":"dev-1","name":"Pixel 9"}}""")
                    "bad_token" -> LoopbackResponse(200, """{"token":"wrong_prefix","device":{"id":"dev-1"}}""")
                    "pair_404" -> LoopbackResponse(404)
                    "pair_410" -> LoopbackResponse(410)
                    "pair_429" -> LoopbackResponse(429)
                    else -> LoopbackResponse(500)
                }
                "/auth/device-session" -> when (mode) {
                    "ok" -> LoopbackResponse(200, """{"ok":true}""", listOf("Set-Cookie" to "chisa_sid=dev1; Path=/"))
                    "revoked" -> LoopbackResponse(401, """{"revoked":true}""")
                    "no_cookie" -> LoopbackResponse(200, """{"ok":true}""")
                    "rate" -> LoopbackResponse(429)
                    else -> LoopbackResponse(404)
                }
                "/api/devices/agent/unenroll" -> LoopbackResponse(200, """{"ok":true}""")
                "/auth/logout" -> LoopbackResponse(200, """{"ok":true}""")
                else -> LoopbackResponse(404)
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
