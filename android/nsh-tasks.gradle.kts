import groovy.json.JsonSlurper
import org.gradle.api.GradleException
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.zip.ZipInputStream

data class NshCliArtifact(
    val version: String,
    val platformKey: String,
    val asset: String,
    val url: String,
    val sha256: String,
    val archiveType: String,
    val binaryPath: String,
)

data class NshAndroidAarArtifact(
    val version: String,
    val asset: String,
    val url: String,
    val sha256: String,
    val archiveType: String,
    val debugAarPath: String,
    val releaseAarPath: String,
)

fun detectNshPlatformKey(): String {
    val osName = System.getProperty("os.name").orEmpty().lowercase(Locale.ROOT)
    val osArch = System.getProperty("os.arch").orEmpty().lowercase(Locale.ROOT)

    val os = when {
        osName.contains("win") -> "windows"
        osName.contains("mac") || osName.contains("darwin") -> "macos"
        osName.contains("linux") -> "linux"
        else -> throw GradleException("Unsupported host OS for NSH CLI: $osName (set NSH_BIN to override).")
    }

    val arch = when (osArch) {
        "amd64", "x86_64", "x64" -> "x86_64"
        "aarch64", "arm64" -> "arm64"
        else -> throw GradleException("Unsupported host architecture for NSH CLI: $osArch (set NSH_BIN to override).")
    }

    return "$os-$arch"
}

@Suppress("UNCHECKED_CAST")
fun loadNshCliArtifact(toolchainFile: File): NshCliArtifact {
    if (!toolchainFile.isFile) {
        throw GradleException("Missing NSH toolchain manifest: ${toolchainFile.absolutePath}")
    }
    val parsed = JsonSlurper().parse(toolchainFile) as? Map<String, Any?>
        ?: throw GradleException("Invalid JSON object in ${toolchainFile.absolutePath}")

    val version = parsed["version"] as? String
        ?: throw GradleException("Missing 'version' in ${toolchainFile.absolutePath}")
    val cliMap = parsed["cli"] as? Map<String, Any?>
        ?: throw GradleException("Missing 'cli' map in ${toolchainFile.absolutePath}")

    val platformKey = detectNshPlatformKey()
    val entry = cliMap[platformKey] as? Map<String, Any?>
        ?: throw GradleException(
            "No NSH $version CLI artifact declared for platform '$platformKey' in ${toolchainFile.absolutePath} (set NSH_BIN to override).",
        )

    fun requiredString(field: String): String {
        val value = entry[field] as? String
        if (value.isNullOrBlank()) {
            throw GradleException("Missing '$field' for cli.$platformKey in ${toolchainFile.absolutePath}")
        }
        return value
    }

    return NshCliArtifact(
        version = version,
        platformKey = platformKey,
        asset = requiredString("asset"),
        url = requiredString("url"),
        sha256 = requiredString("sha256").lowercase(Locale.ROOT),
        archiveType = requiredString("archiveType"),
        binaryPath = requiredString("binaryPath"),
    )
}

@Suppress("UNCHECKED_CAST")
fun loadNshAndroidAarArtifact(toolchainFile: File): NshAndroidAarArtifact {
    if (!toolchainFile.isFile) {
        throw GradleException("Missing NSH toolchain manifest: ${toolchainFile.absolutePath}")
    }
    val parsed = JsonSlurper().parse(toolchainFile) as? Map<String, Any?>
        ?: throw GradleException("Invalid JSON object in ${toolchainFile.absolutePath}")

    val version = parsed["version"] as? String
        ?: throw GradleException("Missing 'version' in ${toolchainFile.absolutePath}")
    val embedMap = parsed["embedAndroid"] as? Map<String, Any?>
        ?: throw GradleException("Missing 'embedAndroid' map in ${toolchainFile.absolutePath}")

    fun requiredString(field: String): String {
        val value = embedMap[field] as? String
        if (value.isNullOrBlank()) {
            throw GradleException("Missing '$field' for embedAndroid in ${toolchainFile.absolutePath}")
        }
        return value
    }

    val archiveType = requiredString("archiveType")
    if (archiveType != "zip") {
        throw GradleException("Unsupported embedAndroid archiveType '$archiveType' in ${toolchainFile.absolutePath}")
    }

    return NshAndroidAarArtifact(
        version = version,
        asset = requiredString("asset"),
        url = requiredString("url"),
        sha256 = requiredString("sha256").lowercase(Locale.ROOT),
        archiveType = archiveType,
        debugAarPath = requiredString("debugAarPath"),
        releaseAarPath = requiredString("releaseAarPath"),
    )
}

fun sha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    FileInputStream(file).use { input ->
        while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            digest.update(buffer, 0, read)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}

fun resolveProxyForUri(uri: URI): Proxy {
    val host = uri.host.orEmpty().lowercase(Locale.ROOT)
    val noProxy = System.getenv("NO_PROXY") ?: System.getenv("no_proxy") ?: ""
    val bypassed = noProxy.split(",").map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }.any { rule ->
        rule == "*" || host == rule || (rule.startsWith(".") && host.endsWith(rule)) || host.endsWith(".$rule")
    }
    if (bypassed) return Proxy.NO_PROXY

    val rawProxy = when (uri.scheme?.lowercase(Locale.ROOT)) {
        "https" -> System.getenv("HTTPS_PROXY") ?: System.getenv("https_proxy")
        "http" -> System.getenv("HTTP_PROXY") ?: System.getenv("http_proxy")
        else -> null
    }?.trim().orEmpty()
    if (rawProxy.isEmpty()) return Proxy.NO_PROXY

    val normalized = if (rawProxy.contains("://")) rawProxy else "http://$rawProxy"
    val proxyUri = URI(normalized)
    val proxyHost = proxyUri.host ?: return Proxy.NO_PROXY
    val proxyPort = when {
        proxyUri.port > 0 -> proxyUri.port
        proxyUri.scheme.equals("socks5", ignoreCase = true) || proxyUri.scheme.equals("socks", ignoreCase = true) -> 1080
        else -> 8080
    }
    val type = if (proxyUri.scheme?.lowercase(Locale.ROOT)?.startsWith("socks") == true) {
        Proxy.Type.SOCKS
    } else {
        Proxy.Type.HTTP
    }
    return Proxy(type, InetSocketAddress(proxyHost, proxyPort))
}

fun downloadFileWithRedirects(sourceUrl: String, destination: File) {
    var currentUrl = sourceUrl
    var redirects = 0
    while (redirects <= 10) {
        val uri = URI(currentUrl)
        if (!uri.scheme.equals("https", ignoreCase = true)) {
            throw GradleException("Refusing non-HTTPS download URL for NSH toolchain: $currentUrl")
        }
        val proxy = resolveProxyForUri(uri)
        val connection = (URL(currentUrl).openConnection(proxy) as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 30_000
            readTimeout = 120_000
            requestMethod = "GET"
            setRequestProperty("User-Agent", "ChisaBot-Gradle-NshToolchain/1.0")
        }
        try {
            val code = connection.responseCode
            if (code in setOf(301, 302, 303, 307, 308)) {
                val location = connection.getHeaderField("Location")
                    ?: throw GradleException("HTTP $code redirect without Location header while downloading $currentUrl")
                currentUrl = uri.resolve(location).toString()
                redirects += 1
                continue
            }
            if (code !in 200..299) {
                throw GradleException("Failed to download $currentUrl (HTTP $code)")
            }
            BufferedInputStream(connection.inputStream).use { input ->
                FileOutputStream(destination).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                    }
                }
            }
            return
        } finally {
            connection.disconnect()
        }
    }
    throw GradleException("Too many HTTP redirects while downloading $sourceUrl")
}

fun extractZipSafely(zipFile: File, targetDir: File) {
    val targetCanonical = targetDir.canonicalPath
    ZipInputStream(BufferedInputStream(FileInputStream(zipFile))).use { zis ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val entry = zis.nextEntry ?: break
            val outFile = File(targetDir, entry.name)
            val outCanonical = outFile.canonicalPath
            if (outCanonical != targetCanonical && !outCanonical.startsWith(targetCanonical + File.separator)) {
                throw GradleException("Blocked unsafe zip entry path: ${entry.name}")
            }
            if (entry.isDirectory) {
                outFile.mkdirs()
            } else {
                outFile.parentFile?.mkdirs()
                FileOutputStream(outFile).use { fos ->
                    while (true) {
                        val read = zis.read(buffer)
                        if (read <= 0) break
                        fos.write(buffer, 0, read)
                    }
                }
            }
            zis.closeEntry()
        }
    }
}

fun extractTarGz(tarGzFile: File, targetDir: File) {
    val process = ProcessBuilder("tar", "-xzf", tarGzFile.absolutePath, "-C", targetDir.absolutePath)
        .redirectErrorStream(true)
        .start()
    val output = process.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
    val exitCode = process.waitFor()
    if (exitCode != 0) {
        throw GradleException("Failed to extract ${tarGzFile.name} with tar (exit $exitCode):\n$output")
    }
}

fun matchesPinnedNshVersion(candidate: File, expectedVersion: String): Boolean {
    if (!candidate.isFile) return false
    return try {
        val process = ProcessBuilder(candidate.absolutePath, "--version")
            .redirectErrorStream(true)
            .start()
        val outputFuture = CompletableFuture.supplyAsync {
            process.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        }
        val finished = process.waitFor(10, TimeUnit.SECONDS)
        if (!finished) {
            process.destroyForcibly()
            outputFuture.cancel(true)
            return false
        }
        if (process.exitValue() != 0) return false
        val output = outputFuture.get(2, TimeUnit.SECONDS).trim()
        Regex("""\bnsh\s+${Regex.escape(expectedVersion)}\b""").containsMatchIn(output)
    } catch (_: Exception) {
        false
    }
}

fun probeLocalNshInstall(expectedVersion: String, isWindows: Boolean): File? {
    val exeName = if (isWindows) "nsh.exe" else "nsh"
    val candidates = linkedSetOf<File>()

    if (isWindows) {
        System.getenv("LOCALAPPDATA")?.takeIf { it.isNotBlank() }?.let { localAppData ->
            candidates.add(File(localAppData, "nsh/bin/$exeName"))
        }
    } else {
        val userHome = System.getProperty("user.home").orEmpty()
        if (userHome.isNotBlank()) {
            candidates.add(File(userHome, ".nsh/bin/$exeName"))
            candidates.add(File(userHome, ".local/bin/$exeName"))
        }
    }

    val pathEnv = System.getenv("PATH").orEmpty()
    pathEnv.split(File.pathSeparatorChar)
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .forEach { dir -> candidates.add(File(dir, exeName)) }

    return candidates.firstOrNull { matchesPinnedNshVersion(it, expectedVersion) }
}

fun isValidCachedNsh(cacheDir: File, artifact: NshCliArtifact): Boolean {
    val bin = File(cacheDir, artifact.binaryPath)
    val sentinel = File(cacheDir, ".verified-sha256")
    return bin.isFile &&
        sentinel.isFile &&
        sentinel.readText(Charsets.UTF_8).trim().equals(artifact.sha256, ignoreCase = true)
}

fun resolveNshBinary(gradleUserHomeDir: File, toolchainFile: File, log: (String) -> Unit): File {
    val explicit = System.getenv("NSH_BIN")?.trim().orEmpty()
    if (explicit.isNotEmpty()) {
        val explicitFile = File(explicit)
        if (!explicitFile.isFile) {
            throw GradleException("NSH_BIN is set but does not point to an existing file: ${explicitFile.absolutePath}")
        }
        log("Using NSH CLI from NSH_BIN: ${explicitFile.absolutePath}")
        return explicitFile
    }

    val artifact = loadNshCliArtifact(toolchainFile)
    val isWindows = artifact.platformKey.startsWith("windows-")
    val cacheRoot = File(gradleUserHomeDir, "caches/chisabot-nsh/v${artifact.version}")
    val cacheDir = File(cacheRoot, artifact.platformKey)

    if (isValidCachedNsh(cacheDir, artifact)) {
        val cachedBin = File(cacheDir, artifact.binaryPath)
        log("Using cached NSH ${artifact.version} CLI: ${cachedBin.absolutePath}")
        return cachedBin
    }

    probeLocalNshInstall(artifact.version, isWindows)?.let { localBin ->
        log("Reusing local NSH ${artifact.version} CLI: ${localBin.absolutePath}")
        return localBin
    }

    cacheRoot.mkdirs()
    val token = UUID.randomUUID().toString()
    val partFile = File(cacheRoot, ".download-$token-${artifact.asset}.part")
    val stagingDir = File(cacheRoot, ".extract-$token")

    try {
        log("Downloading NSH ${artifact.version} (${artifact.platformKey}) from ${artifact.url}")
        downloadFileWithRedirects(artifact.url, partFile)

        val actualSha = sha256Hex(partFile)
        if (!actualSha.equals(artifact.sha256, ignoreCase = true)) {
            throw GradleException(
                "SHA-256 mismatch for ${artifact.asset}: expected ${artifact.sha256}, got $actualSha",
            )
        }

        stagingDir.mkdirs()
        when (artifact.archiveType) {
            "zip" -> extractZipSafely(partFile, stagingDir)
            "tar.gz" -> extractTarGz(partFile, stagingDir)
            else -> throw GradleException("Unsupported NSH archiveType '${artifact.archiveType}' for ${artifact.asset}")
        }

        val stagedBin = File(stagingDir, artifact.binaryPath)
        if (!stagedBin.isFile) {
            throw GradleException("Extracted ${artifact.asset} does not contain expected binary '${artifact.binaryPath}'")
        }
        if (!isWindows) {
            stagedBin.setExecutable(true, false)
        }
        File(stagingDir, ".verified-sha256").writeText("${artifact.sha256}\n", Charsets.UTF_8)

        if (isValidCachedNsh(cacheDir, artifact)) {
            return File(cacheDir, artifact.binaryPath)
        }
        if (cacheDir.exists()) {
            cacheDir.deleteRecursively()
        }
        try {
            Files.move(stagingDir.toPath(), cacheDir.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } catch (_: Exception) {
            Files.move(stagingDir.toPath(), cacheDir.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }

        val installedBin = File(cacheDir, artifact.binaryPath)
        if (!isWindows) {
            installedBin.setExecutable(true, false)
        }
        log("Installed verified NSH ${artifact.version} CLI into ${installedBin.absolutePath}")
        return installedBin
    } finally {
        partFile.delete()
        if (stagingDir.exists()) {
            stagingDir.deleteRecursively()
        }
    }
}

fun isValidCachedNshAndroidAar(cacheDir: File, artifact: NshAndroidAarArtifact): Boolean {
    val debugAar = File(cacheDir, artifact.debugAarPath)
    val releaseAar = File(cacheDir, artifact.releaseAarPath)
    val sentinel = File(cacheDir, ".verified-sha256")
    return debugAar.isFile &&
        debugAar.length() > 0L &&
        releaseAar.isFile &&
        releaseAar.length() > 0L &&
        sentinel.isFile &&
        sentinel.readText(Charsets.UTF_8).trim().equals(artifact.sha256, ignoreCase = true)
}

fun resolveNshAndroidAar(
    gradleUserHomeDir: File,
    toolchainFile: File,
    releaseMode: Boolean,
    log: (String) -> Unit,
): File {
    val envName = if (releaseMode) "NSH_ANDROID_AAR_RELEASE" else "NSH_ANDROID_AAR_DEBUG"
    val explicit = System.getenv(envName)?.trim().orEmpty()
    if (explicit.isNotEmpty()) {
        val explicitFile = File(explicit)
        if (!explicitFile.isFile) {
            throw GradleException("$envName is set but does not point to an existing file: ${explicitFile.absolutePath}")
        }
        log("Using NSH Android AAR from $envName: ${explicitFile.absolutePath}")
        return explicitFile
    }

    val artifact = loadNshAndroidAarArtifact(toolchainFile)
    val targetPath = if (releaseMode) artifact.releaseAarPath else artifact.debugAarPath
    val cacheRoot = File(gradleUserHomeDir, "caches/chisabot-nsh/v${artifact.version}")
    val cacheDir = File(cacheRoot, "embed-android")

    if (isValidCachedNshAndroidAar(cacheDir, artifact)) {
        val cachedAar = File(cacheDir, targetPath)
        log("Using cached NSH ${artifact.version} Android AAR: ${cachedAar.absolutePath}")
        return cachedAar
    }

    cacheRoot.mkdirs()
    val token = UUID.randomUUID().toString()
    val partFile = File(cacheRoot, ".download-$token-${artifact.asset}.part")
    val stagingDir = File(cacheRoot, ".extract-$token")

    try {
        log("Downloading NSH ${artifact.version} Android AAR bundle (${artifact.asset}) from ${artifact.url}")
        downloadFileWithRedirects(artifact.url, partFile)

        val actualSha = sha256Hex(partFile)
        if (!actualSha.equals(artifact.sha256, ignoreCase = true)) {
            throw GradleException(
                "SHA-256 mismatch for ${artifact.asset}: expected ${artifact.sha256}, got $actualSha",
            )
        }

        stagingDir.mkdirs()
        extractZipSafely(partFile, stagingDir)

        val stagedDebugAar = File(stagingDir, artifact.debugAarPath)
        val stagedReleaseAar = File(stagingDir, artifact.releaseAarPath)
        if (!stagedDebugAar.isFile || stagedDebugAar.length() == 0L || !stagedReleaseAar.isFile || stagedReleaseAar.length() == 0L) {
            throw GradleException(
                "Extracted ${artifact.asset} is missing expected AAR files ('${artifact.debugAarPath}' / '${artifact.releaseAarPath}')",
            )
        }
        File(stagingDir, ".verified-sha256").writeText("${artifact.sha256}\n", Charsets.UTF_8)

        if (isValidCachedNshAndroidAar(cacheDir, artifact)) {
            return File(cacheDir, targetPath)
        }
        if (cacheDir.exists()) {
            cacheDir.deleteRecursively()
        }
        try {
            Files.move(stagingDir.toPath(), cacheDir.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } catch (_: Exception) {
            Files.move(stagingDir.toPath(), cacheDir.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }

        val installedAar = File(cacheDir, targetPath)
        log("Installed verified NSH ${artifact.version} Android AAR into ${installedAar.absolutePath}")
        return installedAar
    } finally {
        partFile.delete()
        if (stagingDir.exists()) {
            stagingDir.deleteRecursively()
        }
    }
}

val resolveNshAndroidAarFn: (File, File, Boolean, (String) -> Unit) -> File = { gradleUserHomeDir, toolchainFile, releaseMode, log ->
    resolveNshAndroidAar(gradleUserHomeDir, toolchainFile, releaseMode, log)
}
extra["resolveNshAndroidAar"] = resolveNshAndroidAarFn

fun runNshCommand(nshBin: File, workingDir: File, args: List<String>) {
    val command = listOf(nshBin.absolutePath) + args
    val process = ProcessBuilder(command)
        .directory(workingDir)
        .redirectErrorStream(true)
        .start()
    val output = process.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
    val exitCode = process.waitFor()
    if (output.isNotBlank()) {
        println(output.trimEnd())
    }
    if (exitCode != 0) {
        throw GradleException("Command failed (exit $exitCode): ${command.joinToString(" ")}")
    }
}

fun buildNshBundleInto(outDir: File, releaseMode: Boolean, nshProjectDir: File, nshToolchainFile: File, gradleUserHomeDir: File, log: (String) -> Unit) {
    if (outDir.exists()) {
        outDir.deleteRecursively()
    }
    outDir.mkdirs()

    val nshBin = resolveNshBinary(gradleUserHomeDir, nshToolchainFile, log)
    val args = buildList {
        add("build")
        if (releaseMode) {
            add("--release")
        }
        add("-o")
        add(outDir.absolutePath)
    }
    runNshCommand(nshBin, nshProjectDir, args)

    if (releaseMode) {
        outDir.walkTopDown()
            .filter { it.isFile && it.name.lowercase(Locale.ROOT).endsWith(".map") }
            .forEach { mapFile ->
                if (!mapFile.delete()) {
                    throw GradleException("Failed to strip sourcemap from release NSH bundle: ${mapFile.absolutePath}")
                }
            }
        val leftoverMaps = outDir.walkTopDown()
            .filter { it.isFile && it.name.lowercase(Locale.ROOT).endsWith(".map") }
            .map { it.relativeTo(outDir).path }
            .toList()
        if (leftoverMaps.isNotEmpty()) {
            throw GradleException("Release NSH bundle must not contain .map files, found: $leftoverMaps")
        }
    }

    val requiredOutputs = listOf("app.json", "capabilities.json", "bundle.js", "bundle.nshc")
    val missing = requiredOutputs.filter { name ->
        val file = File(outDir, name)
        !file.isFile || file.length() == 0L
    }
    if (missing.isNotEmpty()) {
        throw GradleException("NSH bundle build in ${outDir.absolutePath} is missing required files: $missing")
    }
}

val nshProjectDir = rootProject.file("nsh")
val nshToolchainFile = File(nshProjectDir, "toolchain.json")
val nshGeneratedAssetsDir = layout.buildDirectory.dir("generated/assets/nsh")

val nshSourceTree = fileTree(nshProjectDir) {
    include("nsh.json", "tsconfig.json", "toolchain.json", "**/*.ts", "**/*.tsx", "**/*.json")
    exclude(".nsh/**", "target/**")
}

val nshBundleInputTree = fileTree(nshProjectDir) {
    include("nsh.json", "tsconfig.json", "toolchain.json", "**/*.ts", "**/*.tsx", "**/*.json")
    exclude("**/*.test.ts", "**/*.test.tsx", ".nsh/**", "target/**")
}

val nshTestFileTree = fileTree(nshProjectDir) {
    include("**/*.test.ts", "**/*.test.tsx")
    exclude(".nsh/**", "target/**")
}

val buildNshBundleIntoFn: (File, Boolean, (String) -> Unit) -> Unit = { outDir, releaseMode, log ->
    buildNshBundleInto(outDir, releaseMode, nshProjectDir, nshToolchainFile, gradle.gradleUserHomeDir, log)
}
extra["buildNshBundleInto"] = buildNshBundleIntoFn
extra["nshBundleInputTree"] = nshBundleInputTree

tasks.register("nshCheck") {
    group = "verification"
    description = "Type-check android/nsh TSX sources using the pinned NSH CLI."
    inputs.files(nshSourceTree)
    doLast {
        val nshBin = resolveNshBinary(gradle.gradleUserHomeDir, nshToolchainFile) { logger.lifecycle(it) }
        runNshCommand(nshBin, nshProjectDir, listOf("check"))
    }
}

tasks.register("nshTest") {
    group = "verification"
    description = "Run android/nsh headless tests using the pinned NSH CLI."
    inputs.files(nshSourceTree)
    onlyIf {
        if (nshTestFileTree.isEmpty) {
            logger.lifecycle("Skipping :app:nshTest (no *.test.ts or *.test.tsx files found under android/nsh).")
            false
        } else {
            true
        }
    }
    doLast {
        val nshBin = resolveNshBinary(gradle.gradleUserHomeDir, nshToolchainFile) { logger.lifecycle(it) }
        runNshCommand(nshBin, nshProjectDir, listOf("test"))
    }
}

tasks.register("buildNshBundle") {
    group = "build"
    description = "Build the android/nsh bundle into app/build/generated/assets/nsh (release mode forces --release and strips .map)."
    val releaseMode = providers.gradleProperty("nshRelease").orNull?.equals("true", ignoreCase = true) == true ||
        gradle.startParameter.taskNames.any { it.contains("Release", ignoreCase = true) }

    inputs.property("releaseMode", releaseMode)
    inputs.property("nshBinOverride", providers.environmentVariable("NSH_BIN").orElse(""))
    inputs.files(nshBundleInputTree)
    outputs.dir(nshGeneratedAssetsDir)

    doLast {
        buildNshBundleInto(
            nshGeneratedAssetsDir.get().asFile,
            releaseMode,
            nshProjectDir,
            nshToolchainFile,
            gradle.gradleUserHomeDir,
        ) { logger.lifecycle(it) }
    }
}
