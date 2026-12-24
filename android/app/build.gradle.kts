import java.io.File
import org.gradle.api.DefaultTask
import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.provider.Property
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputFiles
import org.gradle.api.tasks.Internal
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction

abstract class GenerateNshAssetsTask : DefaultTask() {
    @get:Input
    abstract val releaseMode: Property<Boolean>

    @get:Input
    abstract val nshBinOverride: Property<String>

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val nshSources: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputAssetsDir: DirectoryProperty

    @get:Internal
    var builderAction: ((File, Boolean, (String) -> Unit) -> Unit)? = null

    @TaskAction
    fun generate() {
        val nshDir = File(outputAssetsDir.get().asFile, "nsh")
        val action = requireNotNull(builderAction) { "builderAction not configured" }
        action(nshDir, releaseMode.get()) { logger.lifecycle(it) }
    }
}

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.serialization")
    id("org.jetbrains.kotlin.plugin.compose")
}

apply(from = rootProject.file("nsh-tasks.gradle.kts"))

// 签名只从环境变量读（CI 用仓库 Secrets 解出 keystore）；没有就产出未签名的 release APK。
val ksFile = System.getenv("ANDROID_KEYSTORE_FILE")?.takeIf { it.isNotBlank() && file(it).exists() }

// 默认主线构建启用 NSH 原生聊天层（minSdk=26 / src/nsh/java / nsh*.aar / nsh/bundle.nshc）；
// 显式传 -Pchisabot.enableNsh=false 可回退至 Web-only 模式（minSdk=24 / WebScreen / 零 nsh*.aar）。
val enableNshNative = !providers.gradleProperty("chisabot.enableNsh").orNull.equals("false", ignoreCase = true)

// 仅在启用 NSH 且执行 Release 任务（或显式 -Pchisabot.abiSplits=true；传 false 强制单包）时按 ABI 拆包，
// 避免将三套 ~24–26 MB 的 libnsh.so 同时打进单个 fat APK；Debug 默认保持单包便于真机与模拟器直接 adb install。
val abiSplitsOverride = providers.gradleProperty("chisabot.abiSplits").orNull
val hasBundleTask = gradle.startParameter.taskNames.any { it.contains("Bundle", ignoreCase = true) }
val enableAbiSplits = enableNshNative && !hasBundleTask && (
    abiSplitsOverride.equals("true", ignoreCase = true) ||
        (!abiSplitsOverride.equals("false", ignoreCase = true) &&
            gradle.startParameter.taskNames.any {
                it.contains("SideloadRelease", ignoreCase = true) || it.equals("assembleRelease", ignoreCase = true)
            })
    )

// 构建期默认值（CI 从仓库变量写入；都为空 = 通用版：首次运行让用户填自己的服务器地址）。
fun env(name: String) = System.getenv(name)?.trim().orEmpty()
val defaultServer = env("CHISABOT_SERVER_URL")
val githubRepo = env("CHISABOT_GITHUB_REPO").ifEmpty { env("GITHUB_REPOSITORY") }
val updateFeed = env("CHISABOT_ANDROID_UPDATE_FEED").ifEmpty {
    if (githubRepo.isNotEmpty()) "https://github.com/$githubRepo/releases/latest/download/chisabot-android.json" else ""
}
fun quoted(s: String) = "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

android {
    namespace = "cn.ayase.chisabot"
    compileSdk = 36

    defaultConfig {
        applicationId = "cn.ayase.chisabot"
        minSdk = if (enableNshNative) 26 else 24
        targetSdk = 36
        versionCode = 406        // 只增不减（已安装的 Android 按它判断更新）；2026-10-12 版本号重置为 0.1.0 时从 206 接着往上
        versionName = "0.1.226"
        buildConfigField("String", "DEFAULT_SERVER", quoted(defaultServer))
        buildConfigField("String", "UPDATE_FEED", quoted(updateFeed))
        buildConfigField("boolean", "NSH_ENABLED", enableNshNative.toString())
        resourceConfigurations += setOf("zh", "en")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    // 分发渠道：sideload 走 GitHub Releases / 自托管 APK（保留应用内自更新）；
    // play 走 Google Play（移除 REQUEST_INSTALL_PACKAGES 与明文流量，由 Play 负责更新）。
    flavorDimensions += "distribution"
    productFlavors {
        create("sideload") {
            dimension = "distribution"
            buildConfigField("boolean", "PLAY_DISTRIBUTION", "false")
        }
        create("play") {
            dimension = "distribution"
            buildConfigField("boolean", "PLAY_DISTRIBUTION", "true")
        }
    }

    sourceSets {
        getByName("main") {
            if (enableNshNative) {
                java.srcDir("src/nsh/java")
            } else {
                java.srcDir("src/webOnly/java")
            }
        }
    }

    signingConfigs {
        if (ksFile != null) {
            create("release") {
                storeFile = file(ksFile)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                // JKS 之外（如 openssl 生成的 PKCS12）由环境变量声明；不设 = AGP 默认 JKS
                System.getenv("ANDROID_KEYSTORE_TYPE")?.takeIf { it.isNotBlank() }?.let { storeType = it }
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (ksFile != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
        compose = true
    }
    if (enableAbiSplits) {
        splits {
            abi {
                isEnable = true
                reset()
                include("arm64-v8a", "armeabi-v7a", "x86_64")
                isUniversalApk = false
            }
        }
    }
    packaging { resources { excludes += setOf("/META-INF/{AL2.0,LGPL2.1}", "/META-INF/*.version", "DebugProbesKt.bin", "kotlin-tooling-metadata.json") } }
    testOptions { unitTests.isReturnDefaultValues = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    // 原生界面（Kotlin + Jetpack Compose，Material3）。
    val composeBom = platform("androidx.compose:compose-bom:2024.06.00")
    implementation(composeBom)
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-compose:1.9.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.2")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.2")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    // 网络与序列化（NSH 桥策略 / 更新清单 / 协程）。
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    // 扫码绑定（DESIGN.md §33）：内嵌 ZXing 扫码界面，不依赖 Google Play 服务（国产手机也能用）。
    implementation("com.journeyapps:zxing-android-embedded:4.3.0") { isTransitive = false }
    implementation("com.google.zxing:core:3.5.3")
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3")
    testImplementation("org.json:json:20240303")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.8.1")

    if (enableNshNative) {
        @Suppress("UNCHECKED_CAST")
        val resolveNshAndroidAar = project.extra["resolveNshAndroidAar"] as (File, File, Boolean, (String) -> Unit) -> File
        val nshToolchainFile = rootProject.file("nsh/toolchain.json")
        val debugNshAar by lazy {
            resolveNshAndroidAar(gradle.gradleUserHomeDir, nshToolchainFile, false) { logger.lifecycle(it) }
        }
        val releaseNshAar by lazy {
            resolveNshAndroidAar(gradle.gradleUserHomeDir, nshToolchainFile, true) { logger.lifecycle(it) }
        }
        debugImplementation(files(providers.provider { debugNshAar }))
        releaseImplementation(files(providers.provider { releaseNshAar }))
    }
}

if (enableNshNative) {
    @Suppress("UNCHECKED_CAST")
    val buildNshBundleInto = project.extra["buildNshBundleInto"] as (File, Boolean, (String) -> Unit) -> Unit
    val nshBundleInputTree = project.extra["nshBundleInputTree"]

    androidComponents {
        onVariants { variant ->
            val capName = variant.name.replaceFirstChar { it.uppercaseChar() }
            val isReleaseVariant = variant.buildType == "release"
            val taskProvider = tasks.register("generate${capName}NshAssets", GenerateNshAssetsTask::class.java) {
                group = "build"
                description = "Generate variant-isolated NSH bundle assets for ${variant.name}."
                releaseMode.set(isReleaseVariant)
                nshBinOverride.set(providers.environmentVariable("NSH_BIN").orElse(""))
                nshSources.from(nshBundleInputTree)
                builderAction = buildNshBundleInto
            }
            variant.sources.assets?.addGeneratedSourceDirectory(
                taskProvider,
                GenerateNshAssetsTask::outputAssetsDir,
            )
        }
    }
}
